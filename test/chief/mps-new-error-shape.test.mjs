import test from 'node:test';
import assert from 'node:assert/strict';

import { openSession, shapeOpenResult } from '../../lib/chief/handoff.js';

/**
 * `mps_new` declares four required keys in its output schema — `ok`,
 * `sessionId`, `path`, `note` (lib/chief/tools.js, the `output.schema.required`
 * list right under the tool). The branches of `openSession` that fail *before* a
 * Session exists used to answer only `{ok:false, code, message}`.
 *
 * Consequence, seen on the real Host (2026-12-01, task t-db60c0793fb4): the Host
 * validated the reply against the schema, the validation failed, and what
 * reached the model was the meaningless `INVALID_TOOL_OUTPUT` — the original
 * `code` and `message` were swallowed. The model could not tell "no
 * sessionController" from "create was refused".
 *
 * The fix lives at the boundary: `openSession` now wraps every reply in
 * `shapeOpenResult`. These cases pin the shape on every failure branch, and pin
 * that shaping does not damage a success reply.
 */

const REQUIRED = ['ok', 'sessionId', 'path', 'note'];

/** Every reply must satisfy the declared schema, whatever the branch. */
function assertSchema(value, label) {
  for (const key of REQUIRED) {
    assert.ok(Object.hasOwn(value, key), `${label}: 缺少 required 键 "${key}"`);
  }
  assert.equal(typeof value.ok, 'boolean', `${label}: ok 必须是 boolean`);
  assert.equal(typeof value.sessionId, 'string', `${label}: sessionId 必须是 string`);
  assert.equal(typeof value.path, 'string', `${label}: path 必须是 string`);
  assert.equal(typeof value.note, 'string', `${label}: note 必须是 string`);
  assert.notEqual(value.note, '', `${label}: note 不能是空串`);
}

/** A core whose `sessionsApi` is whatever a given case needs. */
function coreWith(sessionsApi) {
  return { home: '/tmp/meru-shape-test', sessionsApi };
}

test('E_NO_CONTROLLER：没有 sessionsApi 时也带齐四个必需键', async () => {
  const result = await openSession(coreWith(undefined), { message: 'hi' });
  assertSchema(result, 'no-controller');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_NO_CONTROLLER');
  assert.equal(result.sessionId, '');
  assert.equal(result.path, '');
  // 原始错误原因必须原样保留下来（这正是被 INVALID_TOOL_OUTPUT 吞掉的东西）
  assert.equal(result.message, 'this Host mounts no sessionController');
});

test('E_NO_CONTROLLER.create：空白路径缺 create 时形状完整', async () => {
  const result = await openSession(coreWith({}), { message: 'hi' });
  assertSchema(result, 'no-create');
  assert.equal(result.code, 'E_NO_CONTROLLER');
  assert.match(result.message, /sessionController\.create/);
});

test('E_NO_CONTROLLER.fork：fork 路径缺 fork 时形状完整', async () => {
  const result = await openSession(coreWith({ create: async () => ({}) }), { message: 'hi', from: 'session-source' });
  assertSchema(result, 'no-fork');
  assert.equal(result.code, 'E_NO_CONTROLLER');
  assert.match(result.message, /sessionController\.fork/);
});

test('E_CREATE：create 抛错时保留原始错误文本', async () => {
  const api = { create: async () => { throw new Error('E_ALREADY_EXISTS: session-clash'); } };
  const result = await openSession(coreWith(api), { message: 'hi' });
  assertSchema(result, 'create-threw');
  assert.equal(result.code, 'E_CREATE');
  assert.match(result.message, /E_ALREADY_EXISTS: session-clash/);
});

test('E_CREATE_NO_ID：create 没返回 id 时形状完整', async () => {
  const result = await openSession(coreWith({ create: async () => ({}) }), { message: 'hi' });
  assertSchema(result, 'create-no-id');
  assert.equal(result.code, 'E_CREATE_NO_ID');
  assert.equal(result.message, 'the controller returned no Session id');
});

test('E_MESSAGE：缺首条消息时形状完整', async () => {
  const result = await openSession(coreWith({}), { message: '   ' });
  assertSchema(result, 'empty-message');
  assert.equal(result.code, 'E_MESSAGE');
});

test('成功路径不被 shapeOpenResult 改坏', async () => {
  const calls = { created: [] };
  const session = { append() {} };
  const agent = { status: 'idle', session, followup() {} };
  const api = {
    async create(request) {
      calls.created.push(request);
      return { sessionId: 'session-new' };
    },
    async resolveAgent() { return agent; },
  };
  const core = {
    home: '/tmp/meru-shape-test',
    rosterTouch: async () => {},
    sessionStore: { get: (id) => (id === 'session-new' ? session : undefined), flush: () => {} },
    sessionsApi: api,
  };
  const result = await openSession(core, { message: 'hello', callerCwd: 'C:/Meru/Shared', callerId: 'session-caller' });
  assertSchema(result, 'success');
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'session-new');
  assert.equal(result.path, 'blank');
  assert.equal(result.messageInjected, true);
});

test('shapeOpenResult 是幂等的：再套一层不改变值', async () => {
  const once = shapeOpenResult({ ok: false, code: 'E_X', message: 'boom' });
  const twice = shapeOpenResult(once);
  assert.deepEqual(twice, once);
});
