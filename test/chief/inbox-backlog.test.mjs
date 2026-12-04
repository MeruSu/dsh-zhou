/**
 * 3.14.2 — the backlog bypass counts people, not lines.
 *
 * On 2026-12-04 at 10:28:59 and 10:31:53 the bypass fired on a single real
 * message: `#inboxBacklog()` summed `nextTurn` and `nextStep` without looking
 * at who wrote each entry, so the clock line, the task card and the entries
 * already spliced into the running turn made the threshold of three.
 *
 * These tests drive the real `send()` path with an Agent double whose inbox
 * entries carry the same `source.kind` values the Host writes, and check the
 * two directions that matter: a manufactured backlog must NOT cut the turn, a
 * real one MUST — once, carrying the whole batch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };

/**
 * Print an inbox the way the incident report needs it: one line per bucket,
 * every entry with its source kind and the first characters of its text.
 * Test-only on purpose — the production path logs a single census line.
 */
function describeInbox(inbox) {
  const describeOne = (entry) => {
    const kind = entry?.source?.kind ?? '(no kind)';
    const text = (entry?.content ?? []).map((block) => block?.text ?? '').join(' ').replace(/\s+/gu, ' ');
    return `${kind}: "${text.slice(0, 30)}"`;
  };
  return [
    `nextTurn(${inbox.nextTurn.length}): ${inbox.nextTurn.map(describeOne).join(' | ') || '-'}`,
    `nextStep(${inbox.nextStep.length}): ${inbox.nextStep.map(describeOne).join(' | ') || '-'}`,
  ].join('\n');
}

function entry(id, kind, text, sender = 's-peer') {
  return { id, content: [{ type: 'text', text }], source: { kind, form: 'relay', senderSessionId: sender, busMessageId: id } };
}

function bucket(target) {
  return target === 'next-step' || target === 'nextStep' ? 'nextStep' : 'nextTurn';
}

function makeHost(config = {}) {
  const state = { messages: [], cancels: [], resolveCalls: 0, idleWaiters: [], holdAllIdle: true, live: new Map() };
  const inbox = {
    nextTurn: [],
    nextStep: [],
    append(target, message) { this[bucket(target)].push(message); },
    prepend(target, message) { this[bucket(target)].unshift(message); },
    remove(id) {
      for (const name of ['nextTurn', 'nextStep']) {
        const at = this[name].findIndex((item) => item.id === id);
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
    session: { id: 's-target' },
    inbox,
    followup(message) { state.messages.push({ mode: 'followup', message }); this.status = 'running'; },
    cancel(cause, options) {
      state.cancels.push({ cause, options });
      if (options?.keepInbox !== true) inbox.clear();
      this.status = 'idle';
    },
    whenIdle() {
      if (state.holdAllIdle === true) return new Promise((resolve) => { state.idleWaiters.push(resolve); });
      return new Promise((resolve) => { setTimeout(() => { this.status = 'idle'; resolve(); }, 0); });
    },
  };
  const loggerLines = [];
  const logger = { warn() {}, info(line) { loggerLines.push(String(line)); } };
  const ctx = {
    sessionController: {
      async list() { return { items: [{ sessionId: 's-target', cwd: 'C:/work', origin: 'user', running: agent.status === 'running' }] }; },
      async resolveAgent(id) { state.resolveCalls += 1; return id === 's-target' ? { agent } : null; },
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => state.live.get(id) };
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
    on() {},
    logger,
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false, ...config },
    logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, state, agent, inbox, loggerLines };
}

/** A send that must fall through to the wait and be refused, not interrupt. */
async function expectNoBypass(host) {
  await assert.rejects(
    () => host.core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0.05 }),
    (error) => {
      assert.equal(error.code, 'E_TARGET_BUSY', `the wait should have expired; inbox was:\n${describeInbox(host.inbox)}`);
      return true;
    },
  );
  assert.equal(host.state.cancels.length, 0, `no turn may be cut; inbox was:\n${describeInbox(host.inbox)}`);
  assert.equal(host.state.messages.length, 0, 'nothing may be delivered on the refused path');
}

test('3.14.2: lines the host writes about itself are never a backlog', async () => {
  const host = makeHost({ sendWaitSeconds: 5 });
  host.inbox.nextTurn.push(
    entry('m-1', 'session-core-task-card', '[session-core task card] You are working on t-1'),
    entry('m-2', 'session-core-clock', '现在 2026-12-04 10:28（周五）'),
    entry('m-3', 'tool-jobs', 'job pwsh settled'),
    entry('m-4', 'subagent-settled', 'subagent finished'),
    entry('m-5', 'user-approval', 'approved'),
  );
  await expectNoBypass(host);
});

test('3.14.2: an entry already spliced into the running turn is not unread', async () => {
  const host = makeHost({ sendWaitSeconds: 5 });
  host.inbox.nextStep.push(
    entry('s-1', 'user', '先把 A 做完'),
    entry('s-2', 'user', 'B 也看一下'),
    entry('s-3', 'agent-message', 'C 那条呢'),
  );
  await expectNoBypass(host);
});

test('3.14.2: an unknown source kind is not counted', async () => {
  const host = makeHost({ sendWaitSeconds: 5 });
  host.inbox.nextTurn.push(
    entry('u-1', 'mystery', 'one'),
    entry('u-2', 'mystery', 'two'),
    entry('u-3', 'mystery', 'three'),
  );
  await expectNoBypass(host);
});

test('3.14.2: two messages sent and one answered is not three unread', async () => {
  const host = makeHost({ sendWaitSeconds: 5 });
  // The answer took the first message out of the inbox; two are still waiting.
  host.inbox.nextTurn.push(
    entry('r-1', 'agent-message', '一'),
    entry('r-2', 'agent-message', '二'),
  );
  await expectNoBypass(host);
});

test('3.14.2: three unread human messages cut the turn once and carry the batch', async () => {
  const host = makeHost({ sendWaitSeconds: 5 });
  host.inbox.nextTurn.push(
    entry('h-1', 'agent-message', '一', CALLER.id),
    entry('h-2', 'agent-message', '二', CALLER.id),
    entry('h-3', 'agent-message', '三', CALLER.id),
    entry('h-x', 'session-core-clock', '现在 2026-12-04 10:28（周五）'),
  );
  const receipt = await host.core.send({ to: 's-target', message: 'hello', sender: CALLER, waitSeconds: 0.05 });
  assert.equal(receipt.waitSkipped, 'backlog', `expected the bypass; inbox was:\n${describeInbox(host.inbox)}`);
  assert.equal(receipt.interrupted, true);
  assert.equal(receipt.waitedMs, 0);
  assert.equal(host.state.cancels.length, 1, 'exactly one interrupt');
  assert.deepEqual(receipt.merged, ['h-1', 'h-2', 'h-3'], 'the batch carries the three human messages, not the clock line');
  // The census line fires on this path only, and names the number it compared.
  assert.equal(host.loggerLines.length, 1, 'one line, only on the bypass path');
  assert.match(host.loggerLines[0], /backlog bypass for s-target/u);
  assert.match(host.loggerLines[0], /human=3/u);
  assert.match(host.loggerLines[0], /counted 3 of 3/u);
});

test('3.14.2: two unread human messages wait instead of interrupting', async () => {
  const host = makeHost({ sendWaitSeconds: 5 });
  host.inbox.nextTurn.push(entry('p-1', 'agent-message', '一'), entry('p-2', 'agent-message', '二'));
  await expectNoBypass(host);
});
