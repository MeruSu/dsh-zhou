/**
 * 3.20.14 — the interrupt path must never leave a message with only a splice
 * record: either it is carried in the batch, or it is still in the inbox.
 *
 * The incident: two messages arrived ~20 ms apart while the target was at a
 * turn boundary. The first was spliced into the inbox, removed by the interrupt
 * path, folded into a followup — and the followup was dropped by the teardown
 * that had already started. Net: the entry left the inbox and never became a
 * `user/message`.
 *
 * The double below reproduces exactly that shape: `whenIdle()` resolves while
 * the turn is still tearing down, and a `followup()` issued during teardown is
 * discarded instead of being queued.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };
const NOTICE = 'agent-message';

function makeHost(config = {}, options = {}) {
  const state = {
    messages: [],
    dropped: [],
    cancels: [],
    removes: [],
    removeSawFollowup: undefined,
    handlers: new Map(),
    live: new Map(),
    events: options.events ?? [],
    teardown: false,
    removeReturns: options.removeReturns ?? true,
    followupThrows: options.followupThrows ?? false,
  };
  const inbox = {
    nextTurn: [],
    nextStep: [],
    append(target, message) { this[bucket(target)].push(message); },
    prepend(target, message) { this[bucket(target)].unshift(message); },
    remove(id) {
      if (state.removeSawFollowup === undefined) state.removeSawFollowup = state.messages.length > 0;
      state.removes.push(id);
      if (state.removeReturns !== true) return false;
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
    status: 'running',
    session: { id: 's-target', snapshotEvents: () => state.events },
    inbox,
    followup(message) {
      if (state.followupThrows === true) throw new Error('the Host refused the followup');
      // A followup issued while the turn tears down is thrown away, which is the
      // Host behaviour the ordering fix exists to survive.
      if (state.teardown === true) { state.dropped.push(message); return; }
      state.messages.push({ mode: 'followup', message });
      this.status = 'running';
    },
    cancel(cause, options) {
      state.cancels.push({ cause, options });
      if (options?.keepInbox !== true) inbox.clear();
      this.status = 'idle';
    },
    async whenIdle() {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      this.status = 'idle';
      state.teardown = options.teardownOnIdle === true;
    },
  };
  const ctx = {
    sessionController: {
      async list() { return { items: [{ sessionId: 's-target', cwd: 'C:/work', origin: 'user', running: agent.status === 'running' }] }; },
      async resolveAgent(id) { return id === 's-target' ? { agent } : null; },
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
    // 3.7.0: the default wait window is 30 s; the interrupt path is what these
    // tests are about, so the window is switched off rather than waited out.
    config: { persistState: false, audit: false, sendWaitSeconds: 0, ...config },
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

function pendingNotice(busMessageId, text, claimed = false) {
  return {
    id: `inbox-${busMessageId}`,
    busMessageId,
    claimed,
    source: { kind: NOTICE, form: 'relay', senderSessionId: CALLER.id, busMessageId },
    message: { id: busMessageId, content: [{ type: 'text', text }], source: { kind: NOTICE, senderSessionId: CALLER.id } },
  };
}

function bodyOf(state) {
  const last = state.messages.at(-1);
  return String(last?.message?.content?.[0]?.text ?? '');
}

test('3.20.14: the batch is handed over before any source is dropped', async () => {
  const { core, state, inbox } = makeHost({}, { events: [{ type: 'turn/start' }, { type: 'step/end' }] });
  inbox.nextTurn.push(pendingNotice('b-old', '先做 A'));
  const receipt = await core.send({ to: 's-target', message: '停手，改 B', sender: CALLER });
  assert.equal(receipt.interrupted, true);
  assert.deepEqual(state.removes, ['inbox-b-old']);
  assert.equal(state.removeSawFollowup, true, 'remove() must run after followup(), not before');
  assert.equal(inbox.nextTurn.length, 0);
});

test('3.20.14: a followup that throws leaves every source in the inbox', async () => {
  const { core, state, inbox } = makeHost({}, { followupThrows: true, events: [{ type: 'turn/start' }, { type: 'step/end' }] });
  const old = pendingNotice('b-old', '先做 A');
  inbox.nextTurn.push(old);
  const receipt = await core.send({ to: 's-target', message: '改 B', sender: CALLER });
  assert.equal(receipt.degraded, 'followup-failed-queued');
  assert.match(receipt.reason, /refused the followup/);
  assert.deepEqual(state.removes, [], 'nothing may be removed when the batch never landed');
  assert.equal(inbox.nextTurn.includes(old), true, 'the unread notice is where the target will read it');
  assert.equal(inbox.nextTurn.length, 2, 'the new message was queued behind it');
});

test('3.20.14: a source the Host already took is reported as a duplicate, not swallowed', async () => {
  const { core, inbox } = makeHost({}, { removeReturns: false, events: [{ type: 'turn/start' }, { type: 'step/end' }] });
  inbox.nextTurn.push(pendingNotice('b-old', '先做 A'));
  const receipt = await core.send({ to: 's-target', message: '改 B', sender: CALLER });
  assert.equal(receipt.duplicate, true);
  assert.deepEqual(receipt.duplicated, ['b-old']);
  assert.deepEqual(receipt.merged, ['b-old']);
});

test('3.20.14: a turn that has started but finished no step is not interrupted', async () => {
  const { core, state } = makeHost({}, { events: [{ type: 'turn/start' }], teardownOnIdle: true });
  const receipt = await core.send({ to: 's-target', message: '边界消息', sender: CALLER });
  assert.equal(state.cancels.length, 0, 'nothing to abort, so nothing is aborted');
  assert.equal(receipt.deliveredAtHeadReason, 'turn-boundary');
  assert.equal(receipt.interrupted, false);
  assert.equal(core.interruptStats.boundarySkipped, 1);
  assert.equal(core.interruptStats.turns, 0, 'a boundary skip is not an interrupt');
  assert.equal(state.dropped.length, 0, 'the message went in without a teardown to race');
  assert.equal(state.messages.length, 1);
});

test('3.20.14: a boundary race keeps the earlier message reachable', async () => {
  const { core, state, inbox } = makeHost({}, { events: [{ type: 'turn/start' }], teardownOnIdle: true });
  inbox.nextTurn.push(pendingNotice('b-first', '第一条'));
  const first = await core.send({ to: 's-target', message: '第二条', sender: CALLER });
  const second = await core.send({ to: 's-target', message: '第三条', sender: CALLER });
  assert.equal(state.cancels.length, 0);
  assert.deepEqual(state.dropped, [], 'no followup was thrown away by a teardown');
  assert.equal(first.deliveredAtHeadReason, 'turn-boundary');
  assert.equal(second.deliveredAtHeadReason, 'turn-boundary');
  assert.equal(state.messages.length, 2);
  assert.equal(inbox.nextTurn.length, 1, 'the unread notice never left the inbox');
});

test('3.20.14: a turn that finished a step is interrupted as before', async () => {
  const { core, state } = makeHost({}, { events: [{ type: 'turn/start' }, { type: 'step/end' }] });
  const receipt = await core.send({ to: 's-target', message: '正常打断', sender: CALLER });
  assert.equal(state.cancels.length, 1);
  assert.equal(receipt.interrupted, true);
  assert.equal(core.interruptStats.turns, 1);
  assert.equal(core.interruptStats.boundarySkipped, 0);
});

test('3.20.14: a claimed entry keeps the interrupt even at a boundary', async () => {
  const { core, state, inbox } = makeHost({}, { events: [{ type: 'turn/start' }] });
  // The kernel says "the target is reading this one now"; that is what the claim
  // bookkeeping records, and it is why the entry's text has to ride along.
  for (const handler of state.handlers.get('agent/inbox/claimed') ?? []) {
    handler({ message: { source: { busMessageId: 'b-claimed' } } });
  }
  inbox.nextStep.push(pendingNotice('b-claimed', '半读的指令', true));
  const receipt = await core.send({ to: 's-target', message: '补全新的', sender: CALLER });
  assert.equal(state.cancels.length, 1, 'a batch has to make a half-read entry whole');
  assert.equal(receipt.interrupted, true);
  assert.deepEqual(receipt.merged, ['b-claimed']);
});

test('3.20.14: the same id never appears twice in one batch', async () => {
  const { core, state, inbox } = makeHost({}, { removeReturns: false, events: [{ type: 'turn/start' }, { type: 'step/end' }] });
  inbox.nextTurn.push(pendingNotice('b-same', '同一段话'));
  inbox.nextTurn.push(pendingNotice('b-same', '同一段话'));
  const receipt = await core.send({ to: 's-target', message: '新的', sender: CALLER });
  assert.equal(receipt.duplicate, true);
  assert.equal(bodyOf(state).split('[b-same]').length - 1, 1, 'one entry, one section');
});
