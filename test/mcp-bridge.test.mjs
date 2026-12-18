import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isolateDshHome } from './_helpers/temp-home.mjs';

isolateDshHome();

import { createChiefCore } from '../lib/chief/core.js';
import { SAFE_SESSION_ID_RE, readMcpConfig, redactSecrets } from '../lib/mcp-bridge/config.js';
import { startMcpHttpServer } from '../lib/mcp-bridge/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(HERE, '..');

const ROOT_SESSION = 's-root';
const WORKER_SESSION = 's-worker';

function makeStubCore() {
  const state = {
    clock: 1_700_000_000_000,
    delivered: [],
    runningMap: new Map([[ROOT_SESSION, false], [WORKER_SESSION, false]]),
  };
  const rows = [
    { sessionId: ROOT_SESSION, title: 'MainBrain', cwd: 'C:\\root', projections: { values: { agentPreset: 'standard' } } },
    { sessionId: WORKER_SESSION, title: 'WorkerOne', cwd: 'C:\\worker', projections: { values: { agentPreset: 'standard' } } },
  ];
  const agentFor = (id) => ({
    id,
    inbox: { nextTurn: [], nextStep: [] },
    session: { id, snapshotEvents: () => [] },
    followup(message) {
      state.delivered.push({ id, mode: 'followup', message });
    },
    steer() {},
    inject() {},
  });
  const ctx = {
    tools: {
      register() { return () => {}; },
      getAll() { return []; },
    },
    sessionController: {
      async list() { return { items: rows }; },
      async resolveAgent(sessionId) { return { agent: agentFor(sessionId) }; },
      async events(req) {
        return {
          items: [
            {
              id: 'evt-1',
              type: 'assistant/message',
              at: state.clock,
              data: { text: `hello from ${req.sessionId}` },
            },
          ],
        };
      },
    },
    get(serviceName) {
      if (serviceName === 'sessions') return { get: () => undefined, list: () => [] };
      if (serviceName === 'workspaceRegistry') return { archivedSessionIds: [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };

  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: ROOT_SESSION },
    logger: ctx.logger,
    clock: () => state.clock,
    persist: false,
  });
  core.attach(ctx);
  core.isRunning = async (sessionId) => state.runningMap.get(sessionId) ?? false;

  core.roster.upsert({ sessionId: ROOT_SESSION, title: 'MainBrain', preset: 'standard', state: 'active', createdBy: '' });
  core.roster.upsert({ sessionId: WORKER_SESSION, title: 'WorkerOne', preset: 'standard', state: 'active', createdBy: ROOT_SESSION });

  return { core, ctx, state };
}

function writeMcpJson(home, data) {
  const dir = join(home, 'dsh-zhou');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify(data, null, 2), 'utf8');
}

async function rpcPost(baseUrl, body, { token, queryToken, headers = {} } = {}) {
  const url = queryToken ? `${baseUrl}?token=${encodeURIComponent(queryToken)}` : baseUrl;
  const reqHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...headers,
  };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
    text,
  };
}

test('config: unsafe non-ASCII caller sessionIds fall back to safe ASCII session-* ids and secrets redact cleanly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-mcp-cfg-'));
  writeMcpJson(home, {
    enabled: true,
    localToken: 'tok-local-secret-123',
    remoteToken: 'tok-remote-secret-456',
    localCaller: { sessionId: '猫猫:非法id', title: 'Cat Chief' },
  });

  const cfg = await readMcpConfig({ home, env: {} });
  assert.equal(cfg.enabled, true);
  assert.match(cfg.localCaller.sessionId, SAFE_SESSION_ID_RE);
  assert.equal(cfg.localCaller.sessionId, 'session-antigravity-chief');
  assert.equal(cfg.localCaller.title, 'Cat Chief');

  const scrubbed = redactSecrets('failed with tok-local-secret-123 and tok-remote-secret-456', cfg);
  assert.equal(scrubbed.includes('tok-local-secret-123'), false);
  assert.equal(scrubbed.includes('tok-remote-secret-456'), false);
  assert.match(scrubbed, /<token>/);
});

test('server: disabled or tokenless config fails closed with 503, invalid token returns 401', async () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-mcp-closed-'));
  const { core, ctx } = makeStubCore();
  const handle = await startMcpHttpServer({
    getCore: () => core,
    getSettings: () => readMcpConfig({ home, env: {} }),
    host: '127.0.0.1',
    port: 0,
    hostCtx: ctx,
  });

  try {
    const baseUrl = `http://127.0.0.1:${handle.port}/mcp`;
    const unconfigured = await rpcPost(baseUrl, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.json.code, 'E_MCP_NOT_CONFIGURED');

    writeMcpJson(home, { enabled: true, localToken: 'local-alpha-key' });

    const missing = await rpcPost(baseUrl, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(missing.status, 401);
    assert.equal(missing.json.code, 'E_MCP_UNAUTHORIZED');

    const wrong = await rpcPost(baseUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'wrong-key' });
    assert.equal(wrong.status, 401);

    const viaQuery = await rpcPost(baseUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { queryToken: 'local-alpha-key' });
    assert.equal(viaQuery.status, 200);
    assert.deepEqual(viaQuery.json, { jsonrpc: '2.0', id: 1, result: {} });
  } finally {
    await handle.close();
  }
});

test('server: Streamable HTTP lifecycle, tier tool isolation, target guard, mps_send and mps_wait_idle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-mcp-live-'));
  writeMcpJson(home, {
    enabled: true,
    localToken: 'local-secret-999',
    remoteToken: 'remote-secret-888',
    remoteAllowedTargets: [ROOT_SESSION],
  });

  const { core, ctx, state } = makeStubCore();
  const handle = await startMcpHttpServer({
    getCore: () => core,
    getSettings: () => readMcpConfig({ home, env: {} }),
    host: '127.0.0.1',
    port: 0,
    hostCtx: ctx,
  });

  try {
    const baseUrl = `http://127.0.0.1:${handle.port}/mcp`;

    // 1. Health probe
    const healthRes = await fetch(`${baseUrl}/health`, {
      headers: { authorization: 'Bearer local-secret-999' },
    });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.tier, 'local');
    assert.ok(health.toolsCount >= 15);

    // 2. GET /mcp returns 405 per Streamable HTTP stateless spec
    const getRes = await fetch(baseUrl, {
      headers: { authorization: 'Bearer local-secret-999' },
    });
    assert.equal(getRes.status, 405);

    // 3. initialize + notifications/initialized (202 Accepted)
    const init = await rpcPost(
      baseUrl,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'antigravity-test', version: '1.0.0' },
        },
      },
      { token: 'local-secret-999' },
    );
    assert.equal(init.status, 200);
    assert.equal(init.json.result.protocolVersion, '2025-03-26');
    assert.ok(init.headers.get('mcp-session-id'));

    const notif = await rpcPost(
      baseUrl,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { token: 'local-secret-999' },
    );
    assert.equal(notif.status, 202);
    assert.equal(notif.text, '');

    // 4. Local tools/list vs Remote tools/list + zero top-level/property oneOf traps
    const localList = await rpcPost(
      baseUrl,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { token: 'local-secret-999' },
    );
    const localNames = localList.json.result.tools.map((t) => t.name);
    assert.ok(localNames.includes('mps_list'));
    assert.ok(localNames.includes('mps_send'));
    assert.ok(localNames.includes('mps_remove'));
    assert.ok(localNames.includes('mps_wait_idle'));
    for (const tool of localList.json.result.tools) {
      assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema.type must be object`);
      const serialized = JSON.stringify(tool.inputSchema);
      assert.equal(serialized.includes('"oneOf"'), false, `${tool.name} inputSchema must flatten oneOf`);
    }

    const remoteList = await rpcPost(
      baseUrl,
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { token: 'remote-secret-888' },
    );
    const remoteNames = remoteList.json.result.tools.map((t) => t.name);
    assert.ok(remoteNames.includes('mps_list'));
    assert.ok(remoteNames.includes('mps_send'));
    assert.ok(remoteNames.includes('mps_wait_idle'));
    assert.equal(remoteNames.includes('mps_remove'), false, 'remote tier must not see mps_remove');

    // 5. Remote tier blocked from calling mps_remove and blocked from non-whitelisted mps_send target
    const remoteRemove = await rpcPost(
      baseUrl,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mps_remove', arguments: { sessionId: WORKER_SESSION } } },
      { token: 'remote-secret-888' },
    );
    assert.equal(remoteRemove.json.result.isError, true);

    const remoteForbiddenTarget = await rpcPost(
      baseUrl,
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mps_send', arguments: { to: WORKER_SESSION, message: 'hi' } } },
      { token: 'remote-secret-888' },
    );
    assert.equal(remoteForbiddenTarget.json.result.isError, true);
    assert.match(remoteForbiddenTarget.json.result.content[0].text, /E_MCP_TARGET_FORBIDDEN/);

    // Remote tier allowed to message whitelisted ROOT_SESSION
    const remoteAllowedSend = await rpcPost(
      baseUrl,
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'mps_send', arguments: { to: ROOT_SESSION, message: 'mobile ping' } } },
      { token: 'remote-secret-888' },
    );
    assert.equal(remoteAllowedSend.json.result.isError, false);
    assert.equal(state.delivered.length, 1);
    assert.equal(state.delivered[0].id, ROOT_SESSION);

    // 6. Local tier mps_send + mps_wait_idle waiting for worker turn completion
    state.runningMap.set(WORKER_SESSION, true);
    setTimeout(() => {
      state.runningMap.set(WORKER_SESSION, false);
    }, 350);

    const waited = await rpcPost(
      baseUrl,
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'mps_wait_idle',
          arguments: { to: WORKER_SESSION, wait_seconds: 5, include_read: false },
        },
      },
      { token: 'local-secret-999' },
    );
    assert.equal(waited.json.result.isError, false);
    assert.match(waited.json.result.content[0].text, /idle after \d+ ms/);
  } finally {
    await handle.close();
  }
});

test('wiring: package.json and cordis.patch.yml expose dsh-zhou/mcp-host', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./mcp-host'], './mcp-host.js');
  assert.equal(pkg.files.includes('mcp-host.js'), true);

  const patch = readFileSync(join(ROOT_DIR, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /name:\s*dsh-zhou\/mcp-host/);
});
