/**
 * Contract for `mps_new` and the handoff seam behind it (`lib/chief/handoff.js`).
 *
 * Task D, step 2. These assertions are the spec the other seats implement
 * against; a red here is a red for the whole task, not a test to relax:
 *
 *   1. `mps_new` takes exactly 8 parameters:
 *      message, from, sessionId, name, preset, cwd, taskId, is_temp.
 *   2. On a fork (`from` given) `openSession` injects TWICE, in order:
 *      handoff-branch-notice first, agent-message second.
 *   3. The branch notice carries 【分支会话】, mps_expand and 收到新任务再动手.
 *   4. No bubble: handoff.js never calls `.prompt(` (neither sessionsApi.prompt
 *      nor agent.prompt).
 *   5. Blank path (no `from`): exactly one injection, noticeInjected === false.
 *
 * Every Host here is a stub: no real Session, no profile, no state on disk.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerTools } from '../../lib/chief/tools.js';
import * as handoff from '../../lib/chief/handoff.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HANDOFF_FILE = path.join(HERE, '..', '..', 'lib', 'chief', 'handoff.js');
const TOOLS_FILE = path.join(HERE, '..', '..', 'lib', 'chief', 'tools.js');

const EXPECTED_PARAMETERS = ['message', 'from', 'sessionId', 'name', 'preset', 'cwd', 'taskId', 'is_temp'];

function toolRegistry() {
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, when: options?.when, definition });
        return () => {};
      },
    },
    get() { return undefined; },
    logger: { info() {}, warn() {} },
  };
  return { ctx, regs };
}

function busStub() {
  return {
    config: { deliveryTimeoutMs: 1000 },
    hasReplyWork() { return false; },
    sessionStore: { get() { return undefined; }, list() { return []; } },
  };
}

function toolNamed(regs, name) {
  const found = regs.find((entry) => entry.name === name);
  assert.ok(found, `${name} must be registered`);
  return found.definition;
}

/** An Agent stub that records every injection it receives, in order. */
function recordingAgent(id) {
  const calls = [];
  return {
    id,
    calls,
    inbox: { nextTurn: [], nextStep: [] },
    session: { id, snapshotEvents: () => [] },
    inject(message) { calls.push({ mode: 'inject', message }); },
    followup(message) { calls.push({ mode: 'followup', message }); },
    steer(message) { calls.push({ mode: 'steer', message }); },
  };
}

/** A core stub whose resolveAgent hands back the recording Agent. */
function coreStubFor(agent) {
  // Creating or forking a Session is a controller call, so the stub carries the
  // three controller methods openSession actually uses. Renaming is optional.
  return {
    config: {},
    sessionsApi: {
      async create(request) { return { sessionId: request?.sessionId ?? agent.id }; },
      async fork() { return { sessionId: agent.id }; },
      async rename() { return { ok: true }; },
      // findAgent probes the controller first: this is how a live Agent is found.
      async resolveAgent() { return { agent }; },
    },
    async resolveAgent() { return { agent }; },
  };
}

function textOf(call) {
  return (call.message?.content ?? []).map((part) => part?.text ?? '').join('\n');
}

test('mps_new declares exactly the 8 parameters', () => {
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, busStub());
  const definition = toolNamed(regs, 'mps_new');
  const properties = definition.parameters?.properties ?? {};
  assert.deepEqual(
    Object.keys(properties).sort(),
    EXPECTED_PARAMETERS.slice().sort(),
    `mps_new parameters must be exactly ${EXPECTED_PARAMETERS.join(', ')}; got ${Object.keys(properties).join(', ')}`,
  );
  assert.equal(Object.keys(properties).length, 8, 'a 9th parameter is a red, not a convenience');
  assert.ok(properties.is_temp, 'mps_new must keep the is_temp parameter (the old chief_ask role)');
});

test('mps_new exports openSession / expandEvents / installForkTakeover', () => {
  for (const name of ['openSession', 'expandEvents', 'installForkTakeover']) {
    assert.equal(typeof handoff[name], 'function', `lib/chief/handoff.js must export ${name}()`);
  }
});

test('openSession on a from path injects branch notice first, then the message', async () => {
  const agent = recordingAgent('session-fork');
  const core = coreStubFor(agent);
  const result = await handoff.openSession(core, {
    message: '把热表的座位改成九个',
    from: 's-parent',
    sessionId: 'session-fork',
    name: '热表',
    preset: 'dev',
    cwd: 'C:\\Meru\\WorkSpace',
    taskId: 't-1',
  });

  assert.ok(agent.calls.length >= 2, `expected 2 injections, got ${agent.calls.length}`);
  assert.equal(agent.calls[0].message?.source?.kind, 'handoff-branch-notice');
  assert.equal(agent.calls[1].message?.source?.kind, 'agent-message');
  assert.equal(agent.calls.length, 2, 'the from path injects exactly twice: notice + message');
  assert.equal(result.noticeInjected, true);
});

test('the branch notice names the branch and points at mps_expand', async () => {
  const agent = recordingAgent('session-fork');
  await handoff.openSession(coreStubFor(agent), { message: '继续做', from: 's-parent', sessionId: 'session-fork' });
  const notice = textOf(agent.calls[0]);
  assert.match(notice, /【分支会话】/u);
  assert.match(notice, /mps_expand/u);
  assert.match(notice, /收到新任务再动手/u);
});

test('the message itself is injected verbatim after the notice', async () => {
  const agent = recordingAgent('session-fork');
  await handoff.openSession(coreStubFor(agent), { message: '把热表的座位改成九个', from: 's-parent', sessionId: 'session-fork' });
  assert.match(textOf(agent.calls[1]), /把热表的座位改成九个/u);
});

test('no bubble: handoff.js never calls .prompt(', () => {
  const source = fs.readFileSync(HANDOFF_FILE, 'utf8');
  const hits = source.match(/\.prompt\s*\(/gu) ?? [];
  assert.deepEqual(hits, [], 'handoff.js must inject through the Agent inbox, never prompt a bubble');
});

test('blank path injects the message once and reports noticeInjected false', async () => {
  const agent = recordingAgent('session-new');
  const result = await handoff.openSession(coreStubFor(agent), {
    message: '把热表的座位改成九个',
    sessionId: 'session-new',
    name: '热表',
    preset: 'dev',
    cwd: 'C:\\Meru\\WorkSpace',
  });
  assert.equal(agent.calls.length, 1, 'blank path injects exactly once');
  assert.match(textOf(agent.calls[0]), /把热表的座位改成九个/u);
  assert.equal(result.noticeInjected, false);
});

test('the registered mps_new tool body goes through openSession', () => {
  const source = fs.readFileSync(TOOLS_FILE, 'utf8');
  const start = source.indexOf("name: 'mps_new'");
  assert.ok(start > 0, "tools.js must declare a tool named 'mps_new'");
  const end = source.indexOf("name: '", start + 10);
  const body = source.slice(start, end > 0 ? end : undefined);
  assert.match(body, /openSession/u, 'mps_new must delegate to handoff.openSession');
});
