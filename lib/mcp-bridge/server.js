/**
 * Pure `node:http` MCP Streamable HTTP handler (`2025-03-26` / `2025-06-18` /
 * `2024-11-05` compatible).
 *
 * Implements stateless JSON-RPC 2.0 over HTTP POST (`Content-Type: application/json`),
 * `202 Accepted` for notifications, `405 Method Not Allowed` on `GET /mcp` (as
 * mandated by the MCP Streamable HTTP specification when no standalone server-push
 * SSE stream is offered), `204 No Content` on `DELETE /mcp`, and an authenticated
 * `GET /mcp/health` probe for operators and edge gateways.
 *
 * @module dsh-zhou/mcp-bridge/server
 */

import { randomUUID } from 'node:crypto';

import {
  authenticateToken,
  extractRequestToken,
  mcpConfigured,
  redactSecrets,
} from './config.js';
import { createMcpToolCatalog } from './tools.js';

/** Maximum JSON-RPC request payload (1 MiB). */
export const BODY_LIMIT_BYTES = 1024 * 1024;

const SUPPORTED_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const CORS_HEADERS = Object.freeze({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version, x-mcp-token',
  'access-control-expose-headers': 'mcp-session-id',
});

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendEmpty(res, status, extraHeaders = {}) {
  res.writeHead(status, {
    'cache-control': 'no-store',
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end();
}

function readRawBody(req, limit = BODY_LIMIT_BYTES) {
  return new Promise((resolve) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        req.destroy();
        resolve({ ok: false, code: 'TOO_LARGE' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', () => {
      if (!tooLarge) resolve({ ok: false, code: 'IO_ERROR' });
    });
  });
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function negotiateVersion(clientVersion) {
  if (typeof clientVersion === 'string' && SUPPORTED_VERSIONS.has(clientVersion)) {
    return clientVersion;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function pathnameOf(req) {
  try {
    const raw = new URL(req?.url ?? '/', 'http://localhost').pathname;
    return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  } catch {
    return '/';
  }
}

/**
 * Create a reusable HTTP request handler for `/mcp` (and `/mps-mcp`).
 *
 * @param {object} options
 * @param {() => object | undefined} options.getCore - resolves the active `ChiefCore`.
 * @param {() => Promise<object>} options.getSettings - resolves live `mcp.json` settings.
 * @param {object} [options.hostCtx] - Host Cordis context.
 * @param {string} [options.serverVersion] - reported in `initialize.serverInfo`.
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createMcpHttpHandler({ getCore, getSettings, hostCtx, serverVersion = '3.39.0' }) {
  let cachedCore = null;
  let cachedCatalog = null;

  const catalogFor = (core) => {
    if (cachedCore !== core || cachedCatalog === null) {
      cachedCore = core;
      cachedCatalog = createMcpToolCatalog({ core, hostCtx });
    }
    return cachedCatalog;
  };

  return async (req, res) => {
    const method = (req?.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      sendEmpty(res, 204);
      return;
    }

    const settings = await getSettings();
    const basePath = settings.path || '/mcp';
    const pathname = pathnameOf(req);
    const validPaths = new Set([basePath, '/mcp', '/mps-mcp']);
    const healthPaths = new Set([`${basePath}/health`, '/mcp/health', '/mps-mcp/health']);

    if (!validPaths.has(pathname) && !healthPaths.has(pathname)) {
      sendJson(res, 404, { ok: false, code: 'E_MCP_NOT_FOUND', message: 'Unknown MCP path.' });
      return;
    }

    if (!mcpConfigured(settings)) {
      sendJson(res, 503, {
        ok: false,
        code: 'E_MCP_NOT_CONFIGURED',
        message: 'MCP bridge is disabled or has no token configured in <DSH_HOME>/dsh-zhou/mcp.json.',
      });
      return;
    }

    const token = extractRequestToken(req);
    const tier = authenticateToken(token, settings);
    if (tier === null) {
      sendJson(
        res,
        401,
        { ok: false, code: 'E_MCP_UNAUTHORIZED', message: 'Missing or invalid MCP bearer token.' },
        { 'www-authenticate': 'Bearer realm="dsh-zhou-mcp"' },
      );
      return;
    }

    const core = getCore();
    if (!core) {
      sendJson(res, 503, {
        ok: false,
        code: 'E_MCP_CORE_UNAVAILABLE',
        message: 'ChiefCore is not mounted in this DSH Host yet.',
      });
      return;
    }

    if (healthPaths.has(pathname)) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, code: 'E_MCP_METHOD', message: 'Health probe answers GET only.' });
        return;
      }
      const tools = catalogFor(core).list(tier, settings);
      sendJson(res, 200, {
        ok: true,
        server: 'dsh-zhou-mcp',
        version: serverVersion,
        tier,
        caller: tier === 'local' ? settings.localCaller : settings.remoteCaller,
        toolsCount: tools.length,
      });
      return;
    }

    if (method === 'DELETE') {
      sendEmpty(res, 204);
      return;
    }

    if (method === 'GET') {
      // MCP Streamable HTTP 2025-03-26 §2.2: returning 405 tells the client this
      // server operates in direct stateless POST response mode without a separate
      // server-push SSE channel.
      sendJson(
        res,
        405,
        { ok: false, code: 'E_MCP_SSE_NOT_OFFERED', message: 'Use HTTP POST for MCP JSON-RPC requests.' },
        { allow: 'POST, DELETE, OPTIONS' },
      );
      return;
    }

    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'E_MCP_METHOD', message: 'Only POST, DELETE and OPTIONS are supported.' });
      return;
    }

    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.on('close', onClose);

    const bodyRead = await readRawBody(req);
    if (!bodyRead.ok) {
      const status = bodyRead.code === 'TOO_LARGE' ? 413 : 400;
      sendJson(res, status, jsonRpcError(null, -32700, `Failed to read request body (${bodyRead.code}).`));
      return;
    }

    let payload;
    try {
      payload = JSON.parse(bodyRead.text);
    } catch {
      sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error: request body is not valid JSON.'));
      return;
    }

    const isBatch = Array.isArray(payload);
    const messages = isBatch ? payload : [payload];
    if (messages.length === 0 || messages.some((m) => m === null || typeof m !== 'object' || Array.isArray(m))) {
      sendJson(res, 400, jsonRpcError(null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object or non-empty batch.'));
      return;
    }

    const catalog = catalogFor(core);
    const extraHeaders = {};
    const incomingSessionId = req?.headers?.['mcp-session-id'];
    if (typeof incomingSessionId === 'string' && incomingSessionId.trim() !== '') {
      extraHeaders['mcp-session-id'] = incomingSessionId.trim();
    }

    const handleSingle = async (msg) => {
      const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
      const rpcMethod = typeof msg.method === 'string' ? msg.method : '';

      // Notifications or client responses carry no `id` (or no `method`):
      if (!hasId) {
        return null;
      }
      if (msg.jsonrpc !== '2.0' || rpcMethod === '') {
        return jsonRpcError(msg.id, -32600, 'Invalid Request: missing jsonrpc "2.0" or method.');
      }

      try {
        switch (rpcMethod) {
          case 'initialize': {
            if (!extraHeaders['mcp-session-id']) {
              extraHeaders['mcp-session-id'] = randomUUID();
            }
            const protocolVersion = negotiateVersion(msg.params?.protocolVersion);
            return jsonRpcResult(msg.id, {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: {
                name: 'dsh-zhou-mps',
                version: serverVersion,
              },
              instructions:
                'DSH mps_* cross-agent collaboration bridge. Use mps_list to inspect live sessions and mainBrain, '
                + 'mps_task to manage verifiable requirements, mps_send to dispatch or steer turns, '
                + 'mps_wait_idle to wait for a session to finish its turn without polling, and mps_read to inspect transcripts.',
            });
          }

          case 'ping':
            return jsonRpcResult(msg.id, {});

          case 'tools/list':
            return jsonRpcResult(msg.id, {
              tools: catalog.list(tier, settings),
            });

          case 'tools/call': {
            const toolName = msg.params?.name;
            if (typeof toolName !== 'string' || toolName.trim() === '') {
              return jsonRpcError(msg.id, -32602, 'Invalid params: tools/call requires a string `name`.');
            }
            const toolArgs = msg.params?.arguments ?? {};
            if (toolArgs !== null && (typeof toolArgs !== 'object' || Array.isArray(toolArgs))) {
              return jsonRpcError(msg.id, -32602, 'Invalid params: `arguments` must be an object.');
            }
            const outcome = await catalog.call({
              name: toolName.trim(),
              args: toolArgs ?? {},
              tier,
              settings,
              signal: abort.signal,
            });
            return jsonRpcResult(msg.id, {
              content: outcome.content.map((b) => ({
                ...b,
                text: redactSecrets(b.text, settings),
              })),
              isError: outcome.isError === true,
            });
          }

          case 'resources/list':
            return jsonRpcResult(msg.id, { resources: [] });

          case 'resources/templates/list':
            return jsonRpcResult(msg.id, { resourceTemplates: [] });

          case 'prompts/list':
            return jsonRpcResult(msg.id, { prompts: [] });

          default:
            return jsonRpcError(msg.id, -32601, `Method not found: ${rpcMethod}`);
        }
      } catch (error) {
        const reason = redactSecrets(error instanceof Error ? error.message : String(error), settings);
        return jsonRpcError(msg.id, -32603, `Internal error: ${reason}`);
      }
    };

    const responses = [];
    for (const msg of messages) {
      const reply = await handleSingle(msg);
      if (reply !== null) responses.push(reply);
    }

    if (responses.length === 0) {
      // Pure notification(s) / response(s): MCP Streamable HTTP mandates 202 Accepted.
      sendEmpty(res, 202, extraHeaders);
      return;
    }

    sendJson(res, 200, isBatch ? responses : responses[0], extraHeaders);
  };
}
