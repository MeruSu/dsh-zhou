/**
 * Tests for the card-first fork takeover.
 *
 * The takeover must not seed the child with a `user/message` (that is what the
 * Web UI draws as a chat bubble) — it creates a blank child and injects the
 * branch notice plus the artifact as agent-sourced cards, the same path
 * `mps_new` uses. A failure never kills the fork button: it falls back.
 *
 * Run directly (`node test\chief\fork-cards.test.mjs`); every case builds its own
 * ledger in a fresh temp directory, so nothing touches a live session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, zstdCompressSync } from 'node:zlib';

import { createCardFork } from '../../lib/chief/fork-cards.js';

const LEVEL = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };
const frameOf = (event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8'), LEVEL);

/** A parent ledger the hand-off planner can read. */
function parentLedger(root, sessionId) {
  const dir = join(root, 'sessions', '--C-Meru-Shared--', sessionId);
  mkdirSync(dir, { recursive: true });
  const header = { type: 'session', version: 4, id: sessionId, createdAt: 1_700_000_000_000, cwd: 'C:\\Meru\\Shared', agentPreset: 'chief' };
  const events = [
    { type: 'turn/start', seq: 0, time: 1_700_000_000_001, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1_700_000_000_002, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1_700_000_000_003,
      data: { role: 'user', id: 'm-1', content: [{ type: 'text', text: '把交接单整理出来，按 [evt 1–2] 取原文。' }] },
    },
    { type: 'step/end', seq: 3, time: 1_700_000_000_004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 4, time: 1_700_000_000_005, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const bytes = Buffer.concat([frameOf(header), ...events.map(frameOf)]);
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, bytes);
  return { file, header };
}

/** A takeover wired to fakes, recording everything it does. */
function harness(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fork-cards-'));
  const sessionId = 'session-1111';
  parentLedger(root, sessionId);
  const seen = {
    create: undefined,
    injected: [],
    fallbacks: 0,
    history: [],
    forkWorkspace: [],
    attached: [],
    appended: [],
    flushed: [],
    traces: [],
  };
  const service = {
    native: true,
    async create(request) {
      seen.create = request;
      return { sessionId: 'session-child' };
    },
    async fork() {
      seen.fallbacks += 1;
      return { sessionId: 'session-native' };
    },
    async forkWorkspace(header) {
      seen.forkWorkspace.push(header);
      return { attachSession: async (id) => seen.attached.push(id) };
    },
  };
  const childSession = {
    append: (type, data) => seen.appended.push({ type, data }),
  };
  const takeover = createCardFork({
    sessionsDir: join(root, 'sessions'),
    artifactsDir: join(root, 'artifacts'),
    history: { add: (row) => seen.history.push(row) },
    config: { budget: 85_000, tailBudget: 50_000, lang: 'zh' },
    inject: async (childId, messages) => {
      seen.injected.push({ childId, messages });
    },
    noticeOf: async () => '【分支会话】测试用说明',
    sessionOf: (id) => (id === 'session-child' ? childSession : undefined),
    flush: (session) => seen.flushed.push(session),
    trace: (line) => seen.traces.push(line),
    ...overrides,
  });
  return { root, sessionId, seen, service, takeover, childSession };
}

test('the child is a blank create — no seed event is sent', async () => {
  const h = harness();
  h.takeover.install(h.service);
  const out = await h.service.fork({ sessionId: h.sessionId });
  assert.equal(out.sessionId, 'session-child');
  assert.deepEqual(h.seen.create, { cwd: 'C:\\Meru\\Shared', agentPreset: 'chief' });
  assert.equal('seed' in h.seen.create, false, 'the create request must not carry a seed');
  assert.equal(h.seen.fallbacks, 0);
});

test('two cards are injected, notice first, then the artifact', async () => {
  const h = harness();
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  assert.equal(h.seen.injected.length, 1);
  const [call] = h.seen.injected;
  assert.equal(call.childId, 'session-child');
  assert.deepEqual(call.messages.map((m) => m.kind), ['handoff-branch-notice', 'handoff-artifact']);
  assert.equal(call.messages[0].text, '【分支会话】测试用说明');
  assert.match(call.messages[1].text, /artifact/u, 'the artifact card carries the hand-off body');
  assert.equal(h.seen.history.length, 1);
  assert.equal(h.seen.history[0].mode, 'cards');
  assert.equal(h.seen.history[0].parent, h.sessionId);
});

test('the artifact file is still written for the pointer', async () => {
  const h = harness();
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  const files = readdirSync(join(h.root, 'artifacts'));
  assert.equal(files.length, 1);
  // The library names the file after `src.sessionId`, which a hand-built ledger
  // fixture does not carry; what matters here is that the bytes were written.
  assert.match(files[0], /\.md$/u);
  assert.ok(existsSync(join(h.root, 'artifacts', files[0])));
});

test('a failed injection falls back to the native fork', async () => {
  const h = harness({
    inject: async () => {
      throw new Error('no live Agent for session-child');
    },
  });
  h.takeover.install(h.service);
  const out = await h.service.fork({ sessionId: h.sessionId });
  assert.equal(out.sessionId, 'session-native');
  assert.equal(h.seen.fallbacks, 1);
  assert.match(h.takeover.stats.lastReason, /no live Agent/u);
});

test('budget 0 disables the takeover without touching the ledger', async () => {
  const h = harness({ config: { budget: 0, tailBudget: 0, lang: 'zh' } });
  h.takeover.install(h.service);
  const out = await h.service.fork({ sessionId: h.sessionId });
  assert.equal(out.sessionId, 'session-native');
  assert.equal(h.seen.create, undefined);
  assert.match(h.takeover.disabledReason(), /budget is 0/u);
});

test('an unknown parent id falls back instead of throwing', async () => {
  const h = harness();
  h.takeover.install(h.service);
  const out = await h.service.fork({ sessionId: 'session-nope' });
  assert.equal(out.sessionId, 'session-native');
  assert.equal(h.seen.fallbacks, 1);
});

test('the seeded library takeover is no longer wired in', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const handoff = readFileSync(join(here, '..', '..', 'lib', 'chief', 'handoff.js'), 'utf8');
  const cards = readFileSync(join(here, '..', '..', 'lib', 'chief', 'fork-cards.js'), 'utf8');
  assert.equal(/lib\/takeover\.js/u.test(handoff), false, 'handoff.js must not import the seeded takeover');
  assert.match(handoff, /createCardFork/u);
  assert.equal(/seed:/u.test(cards), false, 'fork-cards must never send a seed to create()');
});

test('forkWorkspace is asked about the PARENT id, never the child id', async () => {
  const h = harness();
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  assert.equal(h.seen.forkWorkspace.length, 1, 'forkWorkspace must be consulted once');
  assert.equal(h.seen.forkWorkspace[0].id, h.sessionId, 'the id handed to forkWorkspace must be the parent id');
  assert.notEqual(h.seen.forkWorkspace[0].id, 'session-child');
});

test('the child is attached exactly once, with the child id', async () => {
  const h = harness();
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  assert.deepEqual(h.seen.attached, ['session-child']);
});

test('2.0.1: the child is never pinned to a permission preset by this plugin', async () => {
  const h = harness();
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  assert.deepEqual(h.seen.appended, [], 'the plugin no longer writes permission/preset');
  assert.deepEqual(h.seen.flushed, [], 'and therefore flushes nothing for it');
});

test('a cwd fallback attaches when forkWorkspace returns nothing', async () => {
  const attached = [];
  const h = harness({
    workspaces: async () => [
      { rootPath: 'C:\\Meru\\Other', attachSession: async (id) => attached.push(['other', id]) },
      { rootPath: 'C:\\Meru\\Shared\\', attachSession: async (id) => attached.push(['shared', id]) },
    ],
  });
  h.service.forkWorkspace = async () => undefined;
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  assert.deepEqual(attached, [['shared', 'session-child']], 'the workspace owning cwd must take the child');
});

test('when no workspace owns the cwd, the skip is recorded, not silent', async () => {
  const h = harness({ workspaces: async () => [{ rootPath: 'D:\\nowhere', attachSession: async () => {} }] });
  h.service.forkWorkspace = async () => undefined;
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  assert.ok(
    h.seen.traces.some((line) => line.startsWith('attach skipped: no workspace owns cwd=')),
    `expected a skip trace, saw: ${JSON.stringify(h.seen.traces)}`,
  );
});

test('no card is ever sourced as a plain user message', async () => {
  const h = harness();
  h.takeover.install(h.service);
  await h.service.fork({ sessionId: h.sessionId });
  const kinds = h.seen.injected[0].messages.map((m) => m.kind);
  assert.deepEqual(kinds, ['handoff-branch-notice', 'handoff-artifact']);
  assert.equal(kinds.includes('user'), false, 'a "user" kind is exactly what draws a chat bubble');
});
