/**
 * 3.7.0 — an optional wait window in front of a send.
 *
 * Three things are easy to get wrong here, so every test drives the real
 * `send()` path against an Agent double:
 *
 *   1. `sendWaitSeconds: 0` must stay 3.6.2 exactly — no lookup, no timer;
 *   2. the wait may call `resolveAgent` only once, because the admission path
 *      reuses the Agent the wait already resolved;
 *   3. a refused send must leave nothing behind — no hop, no spool, no
 *      delivery, no cancel.
 *
 * The window is passed as a fraction of a second in the core-level tests so a
 * timeout costs milliseconds instead of a real second; the tool schema still
 * takes whole seconds.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };
const NOTICE = 'agent-message';

/**
 * Host double whose Agent idles only when the test says so.
 *
 * `whenIdle()` parks its resolver in `state.idleWaiters`; `settle()` releases
 * them, which is exactly what the kernel does when a turn ends.
 */
function makeHost(config = {}, options = {}) {
  const state = { messages: [], cancels: [], resolveCalls: 0, idleWaiters: [], holdAllIdle: false, holdFirstIdle: false, handlers: new Map(), live: new Map() };
  const inbox = {
    nextTurn: [],
    nextStep: [],
    append(target, message) { this[bucket(target)].push(message); },
    prepend(target, message) { this[bucket(target)].unshift(message); },
    remove(id) {
      for (const name of ['nextTurn', 'nextStep']) {
        const at = this[name].findIndex((entry) => entry.id === id);
        if (at >= 0) { this[name].splice(at, 1); return true; }
      }
      return false;
    },
    clear() { this.nextTurn = []; this.nextStep = []; },
    splice(target, count) { return this[bucket(target)].splice(0, count); },
  };
  const agent = {
    id: 's-target',
    status: 'idle',
    session: { id: 's-target' },
    inbox,
    followup(message) { state.messages.push({ mode: 'followup', message }); this.status = 'running'; },
    cancel(cause, options) {
      state.cancels.push({ cause, options });
      if (options?.keepInbox !== true) inbox.clear();
      this.status = 'idle';
    },
    whenIdle() {
      // The interrupt path waits on this too, so the default settles on the next
      // tick; a test that needs a stuck turn parks the resolver instead.
      state.idleCalls = (state.idleCalls ?? 0) + 1;
      const parked = state.holdAllIdle === true || (state.holdFirstIdle === true && state.idleCalls === 1);
      if (parked) return new Promise((resolve) => { state.idleWaiters.push(resolve); });
      return new Promise((resolve) => { setTimeout(() => { this.status = 'idle'; resolve(); }, 0); });
    },
    settle() {
      this.status = 'idle';
      const waiters = state.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    },
  };
  const ctx = {
    sessionController: {
      // 3.20.2: `claimRunning` makes the roster row lie about `running`, which is
      // exactly the stale-snapshot case the receipt must not repeat.
      async list() { return { items: [{ sessionId: 's-target', cwd: 'C:/work', origin: 'user', running: options.claimRunning === true ? true : agent.status === 'running' }] }; },
      async resolveAgent(id) {
        state.resolveCalls += 1;
        return id === 's-target' ? { agent } : null;
      },
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => state.live.get(id) };
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
    on(type, handler) {
      if (!state.handlers.has(type)) state.handlers.set(type, []);
      state.handlers.get(type).push(handler);
    },
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false, ...config },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, state, agent, inbox };
}

function bucket(target) {
  return target === 'next-step' || target === 'nextStep' ? 'nextStep' : 'nextTurn';
}

function pendingNotice(busMessageId, text) {
  return {
    id: `inbox-${busMessageId}`,
    content: [{ type: 'text', text }],
    source: { kind: NOTICE, form: 'relay', senderSessionId: CALLER.id, busMessageId },
  };
}

test('with the window off, a busy target is interrupted exactly as in 3.6.2', async () => {
  // 3.10.0 made 30 seconds the default, so "off" now has to be asked for.
  const { core, state, agent } = makeHost({ sendWaitSeconds: 0 });
  agent.status = 'running';
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.interrupted, true);
  assert.equal(receipt.waitedMs, 0);
  assert.equal(receipt.waitSkipped, undefined);
});

test('an idle target is delivered at once: no wait, no skipped verdict, one resolveAgent', async () => {
  const { core, state } = makeHost({ sendWaitSeconds: 5 });
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.deliveredAtHead, true);
  assert.equal(receipt.waitedMs, 0);
  assert.equal(receipt.waitSkipped, undefined);
  assert.equal(state.cancels.length, 0);
  assert.equal(state.resolveCalls, 1, 'the wait and the admission must share one resolveAgent');
});

test('a target that goes idle inside the window is delivered, not interrupted', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 5 });
  agent.status = 'running';
  state.holdAllIdle = true;
  const timer = setTimeout(() => agent.settle(), 30);
  try {
    const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER });
    assert.equal(receipt.delivered, true);
    assert.equal(receipt.interrupted, false);
    assert.equal(receipt.deliveredAtHead, true);
    assert.ok(receipt.waitedMs > 0, 'the receipt must say the send actually waited');
    assert.equal(state.cancels.length, 0, 'a target that finished on its own is never cancelled');
    assert.equal(state.resolveCalls, 1);
  } finally {
    clearTimeout(timer);
  }
});

test('a window that expires refuses the send with E_TARGET_BUSY and writes nothing', async () => {
  const { core, state, agent, inbox } = makeHost({ sendWaitSeconds: 5 });
  agent.status = 'running';
  state.holdAllIdle = true;
  inbox.nextTurn.push(pendingNotice('b-keep', '先把 A 做完'));
  await assert.rejects(
    () => core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0.05 }),
    (error) => {
      assert.equal(error.code, 'E_TARGET_BUSY');
      assert.equal(error.details.target, 's-target');
      assert.ok(error.details.waitedMs >= 40, `waitedMs should report the window, got ${error.details.waitedMs}`);
      assert.match(error.message, /nothing was sent/u);
      assert.match(error.message, /retrying is safe/iu);
      assert.match(error.message, /on_timeout/u);
      assert.match(error.message, /wait_seconds/u);
      return true;
    },
  );
  assert.equal(state.messages.length, 0, 'no delivery');
  assert.equal(state.cancels.length, 0, 'no cancel');
  assert.equal(inbox.nextTurn.length, 1, 'the inbox must be untouched');
  assert.equal(state.resolveCalls, 1);
});

test('a target with a backlog skips the wait and the interrupt carries the batch', async () => {
  const { core, state, agent, inbox } = makeHost({ sendWaitSeconds: 5, sendWaitBypassCount: 3 });
  agent.status = 'running';
  inbox.nextTurn.push(pendingNotice('b-1', 'one'), pendingNotice('b-2', 'two'), pendingNotice('b-3', 'three'));
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.waitSkipped, 'backlog');
  assert.equal(receipt.waitedMs, 0);
  assert.equal(receipt.interrupted, true);
  assert.deepEqual(receipt.merged, ['b-1', 'b-2', 'b-3']);
});

test('wait_seconds: 0 forces an immediate send even when the deployment waits', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 5 });
  agent.status = 'running';
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0 });
  assert.equal(receipt.interrupted, true);
  assert.equal(receipt.waitedMs, 0);
});

test('wait_seconds overrides the deployment value in both directions', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 0 });
  agent.status = 'running';
  state.holdAllIdle = true;
  const timer = setTimeout(() => agent.settle(), 20);
  try {
    const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0.05 });
    assert.equal(receipt.interrupted, false);
    assert.ok(receipt.waitedMs > 0);
    assert.equal(state.cancels.length, 0);
  } finally {
    clearTimeout(timer);
  }
});

test('sendAfterWait: "interrupt" falls through to the interrupt path after the window', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 5, sendAfterWait: 'interrupt' });
  agent.status = 'running';
  state.holdFirstIdle = true;
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0.05 });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.interrupted, true);
  assert.ok(receipt.waitedMs > 0);
  assert.equal(state.cancels.length, 1);
  assert.equal(state.messages.length, 1);
});

test('cancelling the caller ends the wait at once, and nothing is delivered', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 30 });
  agent.status = 'running';
  state.holdAllIdle = true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20);
  try {
    await assert.rejects(
      () => core.send({ to: 's-target', message: 'hello', sender: CALLER, signal: controller.signal }),
      (error) => error.name === 'AbortError' && /cancelled after waiting/u.test(error.message),
      'an aborted caller must not be reported as a busy target',
    );
  } finally {
    clearTimeout(timer);
  }
  assert.equal(state.messages.length, 0, 'nothing is delivered on the abort path');
  assert.equal(state.cancels.length, 0, 'the abort path never cuts the target turn');
});

// 3.20.0: the caller decides what an expired wait means, because a caller can see
// its own deadline and a deployment's config cannot. Config stays the fallback.
test('on_timeout: "interrupt" beats a deployment that refuses', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 5, sendAfterWait: 'refuse' });
  agent.status = 'running';
  state.holdFirstIdle = true;
  const receipt = await core.send({
    to: 's-target',
    message: 'hello',
    sender: CALLER,
    waitSeconds: 0.05,
    onTimeout: 'interrupt',
  });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.interrupted, true);
  assert.ok(receipt.waitedMs >= 40, `the send really waited, got ${receipt.waitedMs}`);
  assert.equal(state.cancels.length, 1, 'the interrupt path is what carried the message');
  assert.equal(state.messages.length, 1);
});

test('on_timeout: "refuse" beats a deployment that interrupts, and writes nothing', async () => {
  const { core, state, agent, inbox } = makeHost({ sendWaitSeconds: 5, sendAfterWait: 'interrupt' });
  agent.status = 'running';
  state.holdAllIdle = true;
  inbox.nextTurn.push(pendingNotice('b-keep', 'keep me'));
  await assert.rejects(
    () => core.send({
      to: 's-target',
      message: 'hello',
      sender: CALLER,
      waitSeconds: 0.05,
      onTimeout: 'refuse',
    }),
    (error) => error.code === 'E_TARGET_BUSY',
  );
  assert.equal(state.messages.length, 0, 'no delivery');
  assert.equal(state.cancels.length, 0, 'the deployment interrupt setting must not win over the caller');
  assert.equal(inbox.nextTurn.length, 1, 'the inbox is untouched');
  assert.equal(inbox.nextStep.length, 0);
});

test('the refusal names both routes with call snippets a caller can copy', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 5 });
  agent.status = 'running';
  state.holdAllIdle = true;
  await assert.rejects(
    () => core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0.05 }),
    (error) => {
      const lines = error.message.split('\n');
      assert.ok(lines.length <= 4, `the prompt must stay short, got ${lines.length} lines`);
      assert.match(lines[0], /was still running after \d+s, so nothing was sent/u);
      assert.match(lines[0], /no hop, no inbox change/u);
      assert.match(lines[0], /retrying is safe/iu);
      assert.match(lines[1], /call mps_send again/u);
      assert.match(lines[2], /on_timeout: "interrupt"/u);
      assert.match(lines[3], /wait_seconds: <1-60>/u);
      assert.doesNotMatch(error.message, /sendAfterWait/u, 'a config key is not a route the caller can take');
      return true;
    },
  );
});

test('the refusal payload says retryable, so "not sent" is never read as "permanently failed"', async () => {
  const { core, state, agent } = makeHost({ sendWaitSeconds: 5 });
  agent.status = 'running';
  state.holdAllIdle = true;
  await assert.rejects(
    () => core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0.05 }),
    (error) => {
      assert.equal(error.code, 'E_TARGET_BUSY');
      assert.equal(error.details.retryable, true);
      assert.equal(error.details.target, 's-target');
      assert.ok(error.details.waitedMs >= 40);
      return true;
    },
  );
});

test('a Host that never answers refuses the send and never cancels the target', async () => {
  // 3.20.1, the "unknown" rule applied to the delivery path: when the Host cannot
  // say whether the target is running, the send is refused with zero writes. It
  // must not fall through to the interrupt path — `cancel()` on a guess is how a
  // busy send eats somebody else's turn — and it must not deliver blind either.
  const { core, state, inbox } = makeHost({ sendWaitSeconds: 5, hostCallTimeoutMs: 25 });
  inbox.nextTurn.push(pendingNotice('b-keep', '先把 A 做完'));
  state.resolveCalls = 0;
  core.sessionsApi.resolveAgent = () => { state.resolveCalls += 1; return new Promise(() => {}); };
  await assert.rejects(
    () => core.send({ to: 's-target', message: 'hello', sender: CALLER }),
    (error) => {
      assert.equal(error.code, 'E_TARGET_UNREACHABLE');
      assert.match(error.message, /did not answer/u);
      assert.match(error.message, /retrying is safe/u);
      assert.equal(error.details.target, 's-target');
      return true;
    },
  );
  assert.equal(state.cancels.length, 0, '"unknown" must never become a cancel');
  assert.equal(state.resolveCalls, 1, 'the wait path asks once; falling through to delivery would ask again');
  assert.equal(state.messages.length, 0, 'nothing may be delivered on a guess');
  assert.deepEqual(inbox.nextTurn.map((entry) => entry.id), ['inbox-b-keep'], 'the inbox is untouched');
  assert.equal(inbox.nextStep.length, 0);
});

test('the receipt reports the live answer, not a stale roster snapshot (3.20.2)', async () => {
  // A finished turn leaves `running: true` on the row until something refreshes
  // it, so a caller reading only the row would be told a sleeping target is busy.
  const { core, state } = makeHost({ sendWaitSeconds: 0 }, { claimRunning: true });
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.targetRunning, false, 'the Agent said idle; the row said running');
  assert.equal(receipt.targetRunningStale, undefined, 'no fallback was needed');
  assert.equal(state.messages.length, 1);
});
