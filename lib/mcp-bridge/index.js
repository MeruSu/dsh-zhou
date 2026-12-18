/**
 * `dsh-zhou/mcp-host` — external MCP Streamable HTTP bridge for `mps_*` tools.
 *
 * Exposes the live `ChiefCore` (`mps_list`, `mps_send`, `mps_read`, `mps_new`,
 * `mps_task`, `mps_wait_idle`, …) over a pure `node:http` Streamable HTTP
 * server bound to a fixed loopback port (`127.0.0.1:18970` by default) when
 * `<DSH_HOME>/dsh-zhou/mcp.json` sets `"enabled": true` and configures at least
 * one token (`localToken` and/or `remoteToken`).
 *
 * Why a dedicated `node:http` port alongside the Host `webServer` route?
 * DSH Desktop assigns an ephemeral port to its internal `webServer` on every
 * restart and guards it with desktop session middleware. A stable loopback port
 * lets local MCP clients (Antigravity's `mcp_config.json`) and local tunnels
 * (`cloudflared` -> Cloudflare OAuth Worker -> mobile Gemini / ChatGPT) survive
 * DSH restarts without touching a single URL.
 *
 * @module dsh-zhou/mcp-bridge
 */

import { createServer } from 'node:http';

import { activeCore } from '../chief/index.js';
import { MCP_DEFAULTS, mcpConfigured, readMcpConfig } from './config.js';
import { createMcpHttpHandler } from './server.js';

export const name = 'dsh-zhou/mcp-host';

/** `tools` is always present on the Host; `webServer` is optional. */
export const inject = ['tools'];

export { MCP_DEFAULTS as DEFAULT_CONFIG };

function logInfo(ctx, message) {
  try {
    ctx?.logger?.info?.(message);
  } catch {
    /* ignore faulty logger */
  }
}

function logWarn(ctx, message) {
  try {
    ctx?.logger?.warn?.(message);
  } catch {
    /* ignore faulty logger */
  }
}

/**
 * Start a dedicated `node:http` server for MCP Streamable HTTP requests.
 * Exported separately so unit tests can spin up an ephemeral port (`port: 0`)
 * against a stub `ChiefCore` without booting the full DSH Host.
 *
 * @param {object} options
 * @param {() => object | undefined} options.getCore
 * @param {() => Promise<object>} options.getSettings
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {object} [options.hostCtx]
 * @param {string} [options.serverVersion]
 * @returns {Promise<{server: import('node:http').Server, host: string, port: number, close: () => Promise<void>}>}
 */
export function startMcpHttpServer({
  getCore,
  getSettings,
  host = '127.0.0.1',
  port = 18970,
  hostCtx,
  serverVersion,
}) {
  const handler = createMcpHttpHandler({ getCore, getSettings, hostCtx, serverVersion });
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ ok: false, code: 'E_MCP_UNHANDLED', message: String(error?.message ?? error) }));
      }
    });
  });

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr !== null ? addr.port : port;
      resolve({
        server,
        host,
        port: boundPort,
        close: () => new Promise((done) => server.close(() => done())),
      });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * Mount the MCP bridge inside a Cordis Host context.
 */
export function apply(ctx, config = {}) {
  let disposed = false;
  let serverHandle = null;

  const getCore = () => (typeof config?.core === 'object' && config.core !== null ? config.core : activeCore());
  const getSettings = () => readMcpConfig({
    home: getCore()?.home,
    config,
  });

  // Also register `/mps-mcp` on the Host `webServer` if one is present.
  try {
    const webServer = typeof ctx?.get === 'function' ? ctx.get('webServer', false) : ctx?.webServer;
    if (webServer && typeof webServer.register === 'function') {
      const handler = createMcpHttpHandler({ getCore, getSettings, hostCtx: ctx });
      ctx.effect(() => webServer.register({ kind: 'exact', path: '/mps-mcp', handler }));
      ctx.effect(() => webServer.register({ kind: 'exact', path: '/mps-mcp/health', handler }));
    }
  } catch (error) {
    logWarn(ctx, `mcp-host: optional webServer route not installed (${error instanceof Error ? error.message : String(error)})`);
  }

  // Boot the dedicated fixed-port loopback listener if `mcp.json` enables it.
  getSettings()
    .then(async (initial) => {
      if (disposed || !mcpConfigured(initial)) {
        return;
      }
      try {
        serverHandle = await startMcpHttpServer({
          getCore,
          getSettings,
          host: initial.host,
          port: initial.port,
          hostCtx: ctx,
        });
        if (disposed) {
          await serverHandle.close();
          serverHandle = null;
          return;
        }
        logInfo(ctx, `mcp-host listening on http://${serverHandle.host}:${serverHandle.port}${initial.path}`);
      } catch (error) {
        logWarn(
          ctx,
          `mcp-host could not bind ${initial.host}:${initial.port} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    })
    .catch((error) => {
      logWarn(ctx, `mcp-host config read failed (${error instanceof Error ? error.message : String(error)})`);
    });

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true;
      if (serverHandle) {
        serverHandle.close().catch(() => {});
        serverHandle = null;
      }
    });
  }
}
