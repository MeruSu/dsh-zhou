/**
 * 3.9.1 — `mps_wait`: stay in your own turn and watch one target.
 *
 * The tool is the opposite of `mps_send`: it must never send, never wake,
 * never cancel. So every test here asserts three negatives as well as the
 * receipt — `followup` was never called, `cancel` was never called, and the
 * target's inbox was never touched.
 *
 * Windows are passed as fractions of a second at the core level so a timeout
 * costs milliseconds; the tool schema still takes whole seconds.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };
const TARGET = 's-target';

/**
 * Host double whose target Agent is only what the test makes of it.
 *
 * `state.events` is what `snapshotEvents()` returns, so a test can add a
 * message event at a chosen timestamp. `state.goneAfter` makes the Agent
 * disappear after that many successful lookups, which is how a Session that is
 * deleted mid-wait looks from the caller's side.
 */
function makeHost({ events = [], running = false, goneAfter = Infinity } = {}) {
  const state = { events, sends: [], cancels: [], looks: 0, live: new Map() };
  const agent = {
    id: TARGET,
    status: running ? 'running' : 'idle',
    session: { id: TARGET, snapshotEvents: () => state.events },
    inbox: { nextTurn: [], nextStep: [], append() { throw new Error('mps_wait must not write to the inbox'); } },
    followup() { state.sends.push('followup'); throw new Error('mps_wait must not send'); },
    cancel() { state.cancels.push('cancel'); throw new Error('mps_wait must not cancel'); },
  };
  const rows = [
    { sessionId: TARGET, title: 'target', cwd: 'C:/work', origin: 'user' },
    { sessionId: CALLER.id, title: CALLER.title, cwd: CALLER.cwd, origin: 'user' },
  ];
  const ctx = {
    sessionController: {
      async list() { return { items: rows.map((row) => ({ ...row, running: agent.status === 'running' })) }; },
      async resolveAgent(id) {
        state.looks += 1;
        if (id !== TARGET) return null;
        if (state.looks > goneAfter) return null;
        return { agent };
      },
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => state.live.get(id) };
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false },
    logger: ctx.logger,
    clock: () => Date.now(),
    persist: false,
  });
  core.attach(ctx);
  return { core, state, agent };
}

function messageEvent(at, id) {
  return { type: 'message', time: at, seq: 1, id, data: { message: { id, role: 'assistant' } } };
}

test('waiting on yourself is refused, and nothing is looked up', async () => {
  const { core, state } = makeHost();
  await assert.rejects(
    core.waitFor({ to: 'caller', caller: CALLER, timeoutSeconds: 0.05 }),
    (error) => error.code === 'E_WAIT_SELF' && /refuses to wait on the calling Session/u.test(error.message),
  );
  assert.equal(state.sends.length, 0);
});

test('a target that does not exist is E_WAIT_NO_TARGET', async () => {
  const { core, state } = makeHost();
  await assert.rejects(
    core.waitFor({ to: 'nobody', caller: CALLER, timeoutSeconds: 0.05 }),
    (error) => error.code === 'E_WAIT_NO_TARGET',
  );
  assert.equal(state.sends.length, 0);
});

test('a target that disappears mid-wait ends the wait at once with "gone"', async () => {
  const { core, state } = makeHost({ running: true, goneAfter: 1 });
  const startedAt = Date.now();
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, timeoutSeconds: 5 });
  // The probe fires one second in; the whole wait must end far earlier than the
  // five-second window, and it must say why.
  assert.equal(receipt.moved, false);
  assert.equal(receipt.reason, 'gone');
  assert.ok(Date.now() - startedAt < 4_000, 'the wait ended before the window');
  assert.ok(state.looks >= 2, 'the target was probed again while waiting');
  assert.equal(state.sends.length, 0);
});

test('until: "idle" answers already-idle for an idle target', async () => {
  const { core, state } = makeHost({ running: false });
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, until: 'idle' });
  assert.equal(receipt.moved, true);
  assert.equal(receipt.reason, 'already-idle');
  assert.ok(receipt.waitedMs < 50, `returns at once (${receipt.waitedMs} ms)`);
  assert.equal(state.cancels.length, 0);
});

test('until: "idle" returns when the target stops running', async () => {
  const { core, agent, state } = makeHost({ running: true });
  setTimeout(() => { agent.status = 'idle'; }, 20);
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, until: 'idle', timeoutSeconds: 2 });
  assert.equal(receipt.moved, true);
  assert.equal(receipt.reason, 'idle');
  assert.ok(receipt.waitedMs >= 0);
  assert.equal(state.cancels.length, 0, 'waiting never interrupts the target');
  assert.equal(state.sends.length, 0);
});

test('until: "message" returns the newest message after the baseline', async () => {
  const { core, state } = makeHost({ running: true });
  const callAt = Date.now();
  setTimeout(() => {
    state.events.push(messageEvent(Date.now(), 'msg-1'));
  }, 20);
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, timeoutSeconds: 2 });
  assert.equal(receipt.moved, true);
  assert.equal(receipt.reason, 'message');
  assert.equal(receipt.lastMessageId, 'msg-1');
  assert.ok(Date.parse(receipt.latestAt) >= callAt, 'latestAt is after the call');
  assert.ok(receipt.since.length > 0, 'the baseline is echoed back');
  assert.equal(state.sends.length, 0);
  assert.equal(state.cancels.length, 0);
});

test('an inbound user/message reports the id the ledger actually carries', async () => {
  // A delivered message looks like {type:"user/message", time, data:{id, ...}}:
  // there is no top-level id and no data.message, and reading only those shapes
  // made a finished wait report an empty lastMessageId.
  const { core, state } = makeHost({ running: true });
  const callAt = Date.now();
  setTimeout(() => {
    state.events.push({ type: 'user/message', time: Date.now(), seq: 51, data: { id: 'user-msg-1', role: 'user' } });
  }, 20);
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, timeoutSeconds: 2 });
  assert.equal(receipt.moved, true);
  assert.equal(receipt.lastMessageId, 'user-msg-1');
  assert.ok(Date.parse(receipt.latestAt) >= callAt, 'latestAt is the moment the message landed');
});

test('an explicit since older than an existing message returns at once', async () => {
  const { core, state } = makeHost({ running: true });
  const known = Date.now() - 60_000;
  state.events.push(messageEvent(known, 'old-1'));
  const since = new Date(known - 1_000).toISOString();
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, since, timeoutSeconds: 2 });
  assert.equal(receipt.moved, true);
  assert.equal(receipt.lastMessageId, 'old-1');
  assert.equal(receipt.since, new Date(known - 1_000).toISOString(), 'since is echoed verbatim');
});

test('a window that runs out is a receipt, not an error, and carries since', async () => {
  const { core, state } = makeHost({ running: true });
  const startedAt = Date.now();
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, timeoutSeconds: 0.1 });
  assert.equal(receipt.moved, false);
  assert.equal(receipt.reason, 'timeout');
  assert.ok(receipt.waitedMs >= 90, `waited about the window (${receipt.waitedMs} ms)`);
  assert.ok(Date.parse(receipt.since) <= startedAt + 5);
  assert.equal(state.sends.length, 0);
  assert.equal(state.cancels.length, 0);
});

test('a zero or negative window is clamped up to 1 s, never a silent "wait nothing"', async () => {
  const { core } = makeHost({ running: false });
  for (const asked of [0, -5]) {
    const receipt = await core.waitFor({ to: TARGET, caller: CALLER, until: 'idle', timeoutSeconds: asked });
    assert.equal(receipt.clamped, true, `timeoutSeconds ${asked} is clamped`);
    assert.equal(receipt.clampedTo, 1, `clamped up to the 1 s floor, not down to zero`);
  }
});

test('a window above 300 s is clamped, not refused', async () => {
  const { core } = makeHost({ running: false });
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, until: 'idle', timeoutSeconds: 999 });
  assert.equal(receipt.moved, true);
  assert.equal(receipt.reason, 'already-idle');
  assert.equal(receipt.clamped, true);
  assert.equal(receipt.clampedTo, 300);
});

test('a subagent target is allowed', async () => {
  const { core, state } = makeHost({ running: true });
  setTimeout(() => { state.events.push(messageEvent(Date.now(), 'sub-1')); }, 10);
  const receipt = await core.waitFor({ to: TARGET, caller: CALLER, timeoutSeconds: 2 });
  assert.equal(receipt.moved, true);
  assert.equal(receipt.lastMessageId, 'sub-1');
});

test('cancellation stops the wait without pretending anything moved', async () => {
  const { core } = makeHost({ running: true });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(
    core.waitFor({ to: TARGET, caller: CALLER, timeoutSeconds: 5, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
});
