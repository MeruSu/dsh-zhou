/**
 * 2.6.0 — a send into a running Session interrupts its turn and inserts the
 * message at the head of the next one.
 *
 * These tests drive the real core `send()` path against an Agent double, because
 * the two traps this feature has are invisible in any smaller unit:
 *
 *   1. `cancel()` clears the whole inbox unless `{keepInbox: true}` is passed —
 *      and it does that even for an idle Agent, so the status check is the guard;
 *   2. `cancel()` does not restart the driver, so an interrupt that stops at the
 *      cancel silently drops the turn.
 *
 * Every assertion is about what the target would actually see.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };
const NOTICE = 'agent-message';

/**
 * Host double with a real-ish inbox: buckets, the four methods the core uses,
 * and a `cancel` that behaves like the kernel's (clears unless keepInbox).
 */
function makeHost(config = {}) {
  const state = { messages: [], cancels: [], removes: [], clearCalls: 0, handlers: new Map(), live: new Map() };
  const inbox = {
    nextTurn: [],
    nextStep: [],
    append(target, message) { this[bucket(target)].push(message); },
    prepend(target, message) { this[bucket(target)].unshift(message); },
    remove(id) {
      state.removes.push(id);
      for (const name of ['nextTurn', 'nextStep']) {
        const at = this[name].findIndex((entry) => entry.id === id);
        if (at >= 0) { this[name].splice(at, 1); return true; }
      }
      return false;
    },
    clear() { state.clearCalls += 1; this.nextTurn = []; this.nextStep = []; },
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
    async whenIdle() { await new Promise((resolve) => { setTimeout(resolve, 0); }); this.status = 'idle'; },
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
    // 3.10.0: the default wait window would swallow the interrupt these tests pin.
    config: { persistState: false, audit: false, sendWaitSeconds: 0, ...config },
    logger: ctx.logger,
    clock: typeof config.clock === 'function' ? config.clock : () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, state, agent, inbox };
}

function bucket(target) {
  return target === 'next-step' || target === 'nextStep' ? 'nextStep' : 'nextTurn';
}

function bodyOf(message) {
  return message?.content?.map((part) => part?.text ?? '').join('') ?? '';
}

function pendingNotice(busMessageId, text) {
  return {
    id: `inbox-${busMessageId}`,
    content: [{ type: 'text', text }],
    source: { kind: NOTICE, form: 'relay', senderSessionId: CALLER.id, busMessageId },
  };
}

test('an idle target is never cancelled: the message just starts its next turn', async () => {
  const { core, state } = makeHost();
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.interrupted, false);
  assert.equal(state.cancels.length, 0, 'an idle Agent must not be touched');
  assert.equal(state.messages.length, 1);
});

test('a running target is interrupted with keepInbox, and its replaced notice is folded in', async () => {
  const { core, state, agent, inbox } = makeHost();
  agent.status = 'running';
  const old = pendingNotice('b-old', '先做 A');
  inbox.nextTurn.push(old);
  const receipt = await core.send({ to: 's-target', message: '停手，改 B', sender: CALLER });
  assert.equal(receipt.interrupted, true);
  assert.deepEqual(receipt.merged, ['b-old']);
  assert.equal(state.cancels.length, 1);
  assert.equal(state.cancels[0].cause.kind, 'hook', 'the only honest cause: not user, not disposed');
  assert.equal(state.cancels[0].options.keepInbox, true, 'without this the whole inbox is cleared');
  assert.equal(state.clearCalls, 0, 'the inbox was never cleared');
  assert.deepEqual(state.removes, ['inbox-b-old'], 'only the superseded notice was removed');
  assert.equal(state.messages.length, 1, 'one followup, not one per message');
  const body = bodyOf(state.messages[0].message);
  assert.match(body, /停手，改 B/u);
  assert.match(body, /先做 A/u, 'the replaced instruction must not disappear');
});

test('another Session\'s notice is not this delivery\'s to drop', async () => {
  const { core, state, agent, inbox } = makeHost();
  agent.status = 'running';
  inbox.nextTurn.push({
    id: 'inbox-other',
    content: [{ type: 'text', text: '别人的消息' }],
    source: { kind: NOTICE, form: 'relay', senderSessionId: 's-other', busMessageId: 'b-other' },
  });
  const receipt = await core.send({ to: 's-target', message: '我的消息', sender: CALLER });
  assert.equal(receipt.interrupted, true);
  assert.equal(receipt.merged, undefined, 'nothing was merged');
  assert.equal(state.removes.length, 0, 'the other sender\'s entry stays');
  assert.equal(inbox.nextTurn.length, 1);
});

test('sendInterrupt:false restores plain queueing in one flag', async () => {
  const { core, state, agent, inbox } = makeHost({ sendInterrupt: false });
  agent.status = 'running';
  inbox.nextTurn.push(pendingNotice('b-old', '先做 A'));
  const receipt = await core.send({ to: 's-target', message: '排队', sender: CALLER });
  assert.equal(receipt.interrupted, false);
  assert.equal(state.cancels.length, 0);
  assert.equal(inbox.nextTurn.length, 1, 'the older notice keeps its place');
});

test('a claimed notice is kept in the inbox but its text still travels in the batch', async () => {
  const { core, state, agent, inbox } = makeHost();
  agent.status = 'running';
  const old = pendingNotice('b-claimed', '已经被读到一半的指令');
  inbox.nextPen = undefined;
  inbox.nextTurn.push(old);
  // The kernel reports the claim; the core records it instead of polling.
  for (const handler of state.handlers.get('agent/inbox/claimed') ?? []) handler({ message: old });
  const receipt = await core.send({ to: 's-target', message: '新指令', sender: CALLER });
  assert.equal(receipt.interrupted, true);
  assert.equal(state.removes.length, 0, 'a half-read entry must not vanish');
  assert.match(bodyOf(state.messages[0].message), /已经被读到一半的指令/u);
});

test('the cooldown breaker queues instead of interrupting a second time', async () => {
  const { core, state, agent } = makeHost({ sendCooldownSeconds: 10 });
  agent.status = 'running';
  const first = await core.send({ to: 's-target', message: '一', sender: CALLER });
  assert.equal(first.interrupted, true);
  agent.status = 'running';
  const second = await core.send({ to: 's-target', message: '二', sender: CALLER });
  assert.equal(second.interrupted, false);
  assert.equal(second.degraded, 'cooldown');
  assert.equal(state.cancels.length, 1, 'the second send did not cancel anything');
});



/**
 * 2.6.1 — `interrupted` says what was done to the target; `deliveredAtHead`
 * says where the message actually landed. A caller that asked for the head of
 * the next turn must be able to tell a clean insert from a message that merely
 * queued, and a `false` without a reason is useless.
 */
test('deliveredAtHead is true only when the message really leads the next turn', async () => {
  const idle = makeHost();
  const queued = await idle.core.send({ to: 's-target', message: 'idle', sender: CALLER });
  assert.equal(queued.deliveredAtHead, true, 'an idle target reads this first');
  assert.equal(queued.deliveredAtHeadReason, undefined, 'no reason when it is at the head');

  const fresh = makeHost();
  fresh.agent.status = 'running';
  const inserted = await fresh.core.send({ to: 's-target', message: 'inserted', sender: CALLER });
  assert.equal(inserted.deliveredAtHead, true, 'the cancel-then-append path lands at the head');
  assert.equal(inserted.interrupted, true);

  const off = makeHost({ sendInterrupt: false });
  off.agent.status = 'running';
  const plain = await off.core.send({ to: 's-target', message: 'queued', sender: CALLER });
  assert.equal(plain.deliveredAtHead, false, 'running with interrupts off queues behind the turn');
  assert.equal(plain.deliveredAtHeadReason, 'interrupts-off');
  assert.equal(plain.delivered, true, 'still delivered — the reason is not a failure');

  const breaker = makeHost({ sendCooldownSeconds: 10 });
  breaker.agent.status = 'running';
  await breaker.core.send({ to: 's-target', message: '一', sender: CALLER });
  breaker.agent.status = 'running';
  const cooled = await breaker.core.send({ to: 's-target', message: '二', sender: CALLER });
  assert.equal(cooled.deliveredAtHead, false, 'the breaker refused the interrupt');
  assert.equal(cooled.deliveredAtHeadReason, 'cooldown');
});

/**
 * 2.8.1 — `inbox.remove()` is not guaranteed to succeed, and "it did not remove"
 * must never mean "the text is gone". A batch that silently drops an older
 * instruction is worse than one that repeats it: the target cannot notice a
 * sentence that never arrives.
 */
test('a notice the inbox refused to remove still travels in the batch', async () => {
  const { core, state, agent, inbox } = makeHost();
  agent.status = 'running';
  const old = pendingNotice('b-stuck', '先做 A');
  inbox.nextTurn.push(old);
  // The kernel may refuse to remove an entry it considers claimed; the double
  // reports exactly that.
  inbox.remove = () => false;
  const receipt = await core.send({ to: 's-target', message: '停手，改 B', sender: CALLER });
  assert.equal(receipt.interrupted, true);
  assert.deepEqual(receipt.merged, ['b-stuck'], 'the receipt names what rode along in the batch');
  const body = bodyOf(state.messages[0].message);
  assert.match(body, /停手，改 B/u);
  assert.match(body, /先做 A/u, 'an entry that stayed in the inbox must still be in the batch');
  assert.equal(inbox.nextTurn.length, 1, 'it stays where it was — a duplicate, not a loss');
});
/**
 * 2.8.2 — the other half of that trade. An entry the inbox keeps is still there
 * on the NEXT interrupt, so folding it in again would put the same paragraph in
 * the conversation once per interruption. The text rides along once; the receipt
 * says how many were held back, so the duplicate that remains in the inbox is
 * visible instead of invisible.
 */
test('a notice already carried in an earlier batch is not carried again', async () => {
  const { core, state, agent, inbox } = makeHost({ sendCooldownSeconds: 0, sendInterruptsPerMinute: 100, sendPingPongPerMinute: 100 });
  agent.status = 'running';
  inbox.nextTurn.push(pendingNotice('b-stuck', '先做 A'));
  inbox.remove = () => false;

  const first = await core.send({ to: 's-target', message: '停手，改 B', sender: CALLER });
  assert.deepEqual(first.merged, ['b-stuck']);
  assert.equal(first.repeats, undefined, 'nothing was held back the first time');

  agent.status = 'running';
  const second = await core.send({ to: 's-target', message: '改 C', sender: CALLER });
  assert.equal(second.interrupted, true);
  assert.equal(second.repeats, 1, 'the receipt says one entry was held back');
  assert.deepEqual(second.repeatedIds, ['inbox-b-stuck']);
  assert.equal(second.merged, undefined, 'nothing new rode along');
  const body = bodyOf(state.messages[1].message);
  assert.match(body, /改 C/u);
  assert.doesNotMatch(body, /先做 A/u, 'the same text must not be repeated by the second interrupt');
  assert.equal(inbox.nextTurn.length, 1, 'the entry itself is where it was; the inbox is not the batch');

  agent.status = 'running';
  const third = await core.send({ to: 's-target', message: '改 D', sender: CALLER });
  assert.equal(third.repeats, 1);
  assert.equal(core.carriedNotices.get('s-target').get('inbox-b-stuck'), 3, 'each interrupt that tried to carry it is counted');
});

test('the carried-notice memory is bounded, oldest evicted first', async () => {
  // The rate limiter is real, so the clock walks forward: one interrupt per minute
  // is the slowest cadence that never trips the window breaker.
  let now = 1_700_000_000_000;
  const { core, agent, inbox } = makeHost({
    sendCooldownSeconds: 0,
    sendInterruptsPerMinute: 100,
    sendPingPongPerMinute: 100,
    clock: () => { now += 61_000; return now; },
  });
  // Fill the per-target map past its cap through the public path: one entry per
  // interrupt, each removed from the inbox by the batch (so nothing is re-added
  // and the map only ever sees first carries).
  for (let index = 0; index < 300; index += 1) {
    agent.status = 'running';
    inbox.nextTurn.push(pendingNotice(`b-${index}`, `note ${index}`));
    await core.send({ to: 's-target', message: `m${index}`, sender: CALLER });
  }
  const seen = core.carriedNotices.get('s-target');
  assert.equal(seen.size, 256, 'the memory stops at 256 entries');
  assert.equal(seen.has('inbox-b-0'), false, 'the oldest id was forgotten');
  assert.equal(seen.has('inbox-b-299'), true, 'the newest id is remembered');
});

// 2.9.3: an interrupt cancels a TURN, so everything queued rides along in one
// followup. Past `sendBatchLimit` the rest must be left in the inbox — not
// removed and dropped, which would be a lost message dressed as a tidy batch.
test('a full batch sends what it took and leaves the rest queued, saying so', async () => {
  const { core, state, agent, inbox } = makeHost({ sendBatchLimit: 3 });
  agent.status = 'running';
  for (let index = 0; index < 6; index += 1) inbox.nextTurn.push(pendingNotice(`b-${index}`, `第 ${index} 条`));
  const receipt = await core.send({ to: 's-target', message: '统一指令', sender: CALLER });
  assert.equal(receipt.interrupted, true);
  assert.equal(receipt.merged.length, 3, 'exactly the limit rides along');
  assert.equal(receipt.deferred, 3, 'the receipt says how many were left behind');
  // Only removed entries may ride along: a removed entry is gone from the inbox,
  // so carrying it and then dropping it would lose the text outright.
  assert.deepEqual(state.removes, ['inbox-b-0', 'inbox-b-1', 'inbox-b-2']);
  assert.equal(inbox.nextTurn.length, 3, 'the rest are still queued for a normal delivery');
  const body = bodyOf(state.messages[0].message);
  assert.match(body, /第 0 条/u);
  assert.doesNotMatch(body, /第 3 条/u, 'the batch stops at the limit');
});

test('the default batch limit is 8 and a small queue is carried whole', async () => {
  const { core, state, agent, inbox } = makeHost();
  assert.equal(core.config.sendBatchLimit, 8);
  agent.status = 'running';
  for (let index = 0; index < 3; index += 1) inbox.nextTurn.push(pendingNotice(`c-${index}`, `小批 ${index}`));
  const receipt = await core.send({ to: 's-target', message: '指令', sender: CALLER });
  assert.equal(receipt.merged.length, 3);
  assert.equal(receipt.deferred, undefined, 'nothing held back means nothing to report');
  assert.equal(inbox.nextTurn.length, 0);
});
