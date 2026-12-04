import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../lib/chief/core.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

/**
 * A Host stub just complete enough for the ask/branch paths.
 *
 * `sessionsApi` covers the four calls those paths make — list, create, fork,
 * resolveAgent — and the registry records archives so a test can assert *which*
 * Session was archived, which is the whole safety property of `archiveOnClose`.
 */
function makeHost({ sessions = [], forks = ['session-core-child'], now = 1_700_000_000_000, config = {} } = {}) {
  const state = { clock: now, forks: [...forks], created: [], archived: [], followups: [], injected: [], titles: [], forkRequests: [], live: new Map() };
  const agents = new Map();
  const agentFor = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        inbox: { nextTurn: [], nextStep: [] },
        session: { id: sessionId },
        followup(message) { state.followups.push({ sessionId, text: message.content[0].text, source: message.source, deliveryText: message.source.deliveryText ?? '' }); },
        inject(message) { state.injected.push({ sessionId, text: message.content[0].text, source: message.source }); },
      });
    }
    return agents.get(sessionId);
  };
  const store = { get: (id) => state.live.get(id), list: () => [...state.live.values()] };
  const registry = {
    list: () => [],
    async archiveSession(sessionId, options) {
      state.archived.push({ sessionId, options });
    },
  };
  const titles = { rename(session, title) { state.titles.push({ sessionId: session.id, title }); return { title }; } };
  const ctx = {
    sessionController: {
      async list() {
        return { items: sessions };
      },
      async create(request) {
        state.created.push(request);
        const sessionId = request.sessionId ?? 'session-core-side';
        agentFor(sessionId);
        return { sessionId };
      },
      async fork(request) {
        state.forkRequests.push(request);
        const sessionId = state.forks.shift();
        if (sessionId === undefined) throw new Error('no more forks');
        agentFor(sessionId);
        return { sessionId };
      },
      async resolveAgent(sessionId) {
        return { agent: agentFor(sessionId) };
      },
      async prompt() {
        return { accepted: true };
      },
    },
    get(name) {
      if (name === 'sessions') return store;
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionTitle') return titles;
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({ ctx, config: { persistState: false, ...config }, logger: ctx.logger, clock: () => state.clock, persist: false });
  /** Receipts go through `send`; stubbing it keeps these tests about the ledger. */
  const sent = [];
  core.send = async (input) => {
    sent.push(input);
    return { delivered: true };
  };
  return { core, ctx, state, sent, agentFor };
}

/** One live target Session row, in the shape `sessionsApi.list` returns. */
const TARGET_ROW = {
  sessionId: 's-target',
  cwd: 'C:\\Meru\\WorkSpace',
  running: false,
  agentAvailable: true,
  origin: 'user',
  updatedAt: 1_700_000_000_000,
  projections: { values: { title: '目标会话' } },
};

const SENDER = { id: 's-caller', title: 'caller', cwd: 'C:\\Meru\\WorkSpace' };

test('mps_new is_temp creates a disposable side Session and returns at once', async () => {
  const { core, state, agentFor } = makeHost({ sessions: [TARGET_ROW] });
  const result = await core.ask({ to: 's-target', prompt: '把这个文件的前十行整理成表', sender: SENDER });

  assert.equal(result.status, 'open');
  assert.equal(result.target, 's-target');
  assert.equal(result.timeoutMinutes, 15);
  assert.equal(result.delivered, true);
  assert.equal(state.created.length, 1, 'exactly one Session is created');
  assert.notEqual(result.sessionId, 's-target', 'the side Session is never the target');

  const task = core.taskLedger.get(result.taskId);
  assert.equal(task.kind, 'ask');
  assert.equal(task.ephemeralSessionId, result.sessionId);
  assert.equal(task.archiveOnClose, true);
  assert.equal(task.question, '把这个文件的前十行整理成表');

  const message = state.followups.find((entry) => entry.sessionId === result.sessionId);
  assert.ok(message, 'the question is delivered into the side Session');
  const question = message.deliveryText === '' ? message.text : message.deliveryText;
  assert.match(question, /把这个文件的前十行整理成表/);
  assert.match(question, /s-target/, 'the side Session is told which Session it answers about');
  assert.ok(agentFor(result.sessionId), 'the side Session exists');
});

test('an ask turn that ends is captured as the answer and reported to the owner', async () => {
  const { core, sent } = makeHost({ sessions: [TARGET_ROW] });
  const result = await core.ask({ to: 's-target', prompt: '有多少行', sender: SENDER });

  const session = {
    id: result.sessionId,
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: '有多少行' }] },
      { role: 'assistant', content: [{ type: 'text', text: '一共 42 行。' }] },
    ],
  };
  core.attach({ on(event, handler) { if (event === 'session/event') core.__turnEnd = handler; } });
  core.__turnEnd(session, { type: 'turn/end' });

  const task = core.taskLedger.get(result.taskId);
  assert.equal(task.status, 'ready');
  assert.deepEqual(task.evidence, ['一共 42 行。']);
  assert.equal(sent.length, 1, 'one completion receipt is pushed');
  assert.equal(sent[0].to, SENDER.id);
  assert.match(sent[0].message, /\[completion\]/);
  assert.match(sent[0].message, /一共 42 行。/);
});

test('a timed-out ask is dropped and only its own side Session is archived', async () => {
  const { core, state } = makeHost({ sessions: [TARGET_ROW] });
  const result = await core.ask({ to: 's-target', prompt: '还在吗', timeoutMinutes: 1, sender: SENDER });

  state.clock += 61_000;
  const reported = await core.sweepTimeouts();
  assert.equal(reported, 1);

  const task = core.taskLedger.get(result.taskId);
  assert.equal(task.status, 'dropped');
  assert.deepEqual(state.archived.map((entry) => entry.sessionId), [result.sessionId]);
  assert.deepEqual(state.archived[0].options, { stopActivity: true }, 'a live side Session needs stopActivity');
  assert.ok(!state.archived.some((entry) => entry.sessionId === 's-target'), 'the real target is never archived');

  assert.equal(await core.sweepTimeouts(), 0, 'the same deadline is reported once');
});

test('closing an ask archives the side Session; closing a requirement archives nothing', async () => {
  const { core, state } = makeHost({ sessions: [TARGET_ROW] });
  const asked = await core.ask({ to: 's-target', prompt: '看一眼', sender: SENDER });
  await core.task({ action: 'update', taskId: asked.taskId, status: 'done', sender: SENDER });
  assert.deepEqual(state.archived.map((entry) => entry.sessionId), [asked.sessionId]);

  const work = await core.task({ action: 'create', title: '写文档', sender: SENDER });
  await core.task({ action: 'update', taskId: work.task.taskId, status: 'done', sender: SENDER });
  assert.equal(state.archived.length, 1, 'a work row never archives anything');
});

test('mps_new refuses a Session that is not live instead of reviving it', async () => {
  const { core, state } = makeHost({ sessions: [TARGET_ROW] });
  await assert.rejects(
    () => core.branch({ to: 's-target', sender: SENDER }),
    (error) => error.code === 'branch_not_live',
  );
  assert.equal(state.forkRequests.length, 0, 'nothing is forked');
});

test('mps_new refuses an unbounded fork of a huge Session', async () => {
  const { core, state } = makeHost({ sessions: [TARGET_ROW] });
  state.live.set('s-target', { id: 's-target', seq: 31_148, snapshotEvents: () => [] });
  await assert.rejects(
    () => core.branch({ to: 's-target', sender: SENDER }),
    (error) => error.code === 'branch_too_large',
  );
  assert.equal(state.forkRequests.length, 0);
});

test('mps_new forks, tells the branch where it came from, and names it', async () => {
  const { core, state } = makeHost({ sessions: [TARGET_ROW], forks: ['session-core-branch'] });
  state.live.set('s-target', { id: 's-target', seq: 120, snapshotEvents: () => [] });
  state.live.set('session-core-branch', { id: 'session-core-branch', seq: 61, snapshotEvents: () => [] });

  const result = await core.branch({ to: 's-target', boundary: 60, goal: '只改渲染层', sender: SENDER });

  assert.deepEqual(state.forkRequests, [{ sessionId: 's-target', atSeq: 60 }]);
  assert.equal(result.sessionId, 'session-core-branch');
  assert.equal(result.boundary, 60);
  assert.equal(result.headerWritten, true);
  assert.equal(result.started, true);

  const header = state.followups.find((entry) => entry.sessionId === 'session-core-branch');
  assert.ok(header, 'the branch header is delivered');
  assert.match(header.text, /s-target/, 'the header names the parent');
  assert.match(header.text, /seq 60/, 'the header names the cut');
  assert.match(header.text, /不要以为自己在续父会话/, 'the header forbids continuing the parent');
  assert.match(header.text, /只改渲染层/, 'the header carries the branch goal');

  assert.deepEqual(state.titles, [{ sessionId: 'session-core-branch', title: '↳ 目标会话 #60' }]);

  const task = core.taskLedger.get(result.taskId);
  assert.equal(task.kind, 'branch');
  assert.equal(task.parentSession, 's-target');
  assert.equal(task.boundary, 60);
  assert.notEqual(task.archiveOnClose, true, 'a branch is persistent unless asked otherwise');
});

test('receipts inside one merge window leave as a single message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { core, sent } = makeHost({ sessions: [TARGET_ROW], config: { receiptBatchMs: 30 } });
  const first = await core.ask({ to: 's-target', prompt: '问题一', sender: SENDER });
  const second = await core.ask({ to: 's-target', prompt: '问题二', sender: SENDER });

  core.attach({ on(event, handler) { if (event === 'session/event') core.__turnEnd = handler; } });
  const answer = (id, text) => core.__turnEnd({ id, deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text }] }] }, { type: 'turn/end' });
  answer(first.sessionId, '答案一');
  answer(second.sessionId, '答案二');
  assert.equal(sent.length, 0, 'nothing is sent before the window closes');

  t.mock.timers.tick(30);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sent.length, 1, 'two events become one message');
  assert.match(sent[0].message, /\[receipts\] 2 events/);
  assert.match(sent[0].message, /答案一/);
  assert.match(sent[0].message, /答案二/);
});
