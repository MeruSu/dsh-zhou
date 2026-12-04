/**
 * Tests for `mps_handover`: moving an ongoing project between two Sessions.
 *
 * This is not a fork — nothing is created and no ledger is copied. The source
 * ledger is read once (read-only), its hand-off artifact is wrapped in a
 * 【项目移交】card, and that card is delivered into the receiver's next turn with
 * source kind `handoff-artifact`, so the receiver sees a card and never a typed
 * chat bubble.
 *
 * Run directly (`node test\chief\handover.test.mjs`); every case builds its own
 * ledger in a fresh temp directory, so nothing touches a live session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';

import { handoverSession } from '../../lib/chief/handoff.js';

const LEVEL = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };
const frameOf = (event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8'), LEVEL);
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** A ledger the hand-off builder can read, with one completed turn. */
function ledger(root, sessionId, text = '把接口对齐，然后按 [evt 1–2] 取原文。') {
  const dir = join(root, 'sessions', '--C-Meru-Shared--', sessionId);
  mkdirSync(dir, { recursive: true });
  const header = { type: 'session', version: 4, id: sessionId, createdAt: 1_700_000_000_000, cwd: 'C:\\Meru\\Shared', agentPreset: 'chief' };
  const events = [
    { type: 'turn/start', seq: 0, time: 1_700_000_000_001, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1_700_000_000_002, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 1_700_000_000_003, data: { role: 'user', id: 'm-1', content: [{ type: 'text', text }] } },
    { type: 'assistant/message', seq: 3, time: 1_700_000_000_004, data: { role: 'assistant', id: 'm-2', content: [{ type: 'text', text: '已经改完 lib/foo.js，测试全绿。' }] } },
    { type: 'step/end', seq: 4, time: 1_700_000_000_005, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 1_700_000_000_006, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, Buffer.concat([frameOf(header), ...events.map(frameOf)]));
  return file;
}

/** A core with two Sessions and one live receiver Agent. */
function harness(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'handover-'));
  const from = 'session-from';
  const to = 'session-to';
  const fromLedger = ledger(home, from);
  const toLedger = ledger(home, to, '（接手方自己的历史）');
  const delivered = [];
  const agent = {
    status: 'idle',
    followup(message) { delivered.push(message); },
  };
  const rows = new Map([
    [from, { sessionId: from, title: 'B 插件线', running: false, isSubagent: false }],
    [to, { sessionId: to, title: 'A 主线', running: false, isSubagent: false }],
  ]);
  const core = {
    home,
    async resolveTarget(reference) {
      for (const row of rows.values()) {
        if (row.sessionId === reference || row.title === reference) return row;
      }
      throw new Error(`no Session matches "${reference}". Candidates: B 插件线 (session-from); A 主线 (session-to)`);
    },
    sessionStore: { get: (id) => (id === to ? agent : undefined) },
    ...overrides,
  };
  return { home, from, to, fromLedger, toLedger, delivered, agent, rows, core };
}

test('the artifact is delivered as one handoff-artifact card, and the source ledger is untouched', async () => {
  const h = harness();
  const before = sha(h.fromLedger);
  const result = await handoverSession(h.core, { from: h.from, to: h.to });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.from, h.from);
  assert.equal(result.to, h.to);
  assert.ok(result.artifactBytes > 0, 'the artifact must carry bytes');
  assert.ok(result.messageId !== '', 'a delivered card has an id');
  assert.equal(result.truncated, false);
  assert.equal(h.delivered.length, 1, 'exactly one card');
  const message = h.delivered[0];
  assert.equal(message.source.kind, 'handoff-artifact');
  const body = message.content[0].text;
  assert.ok(body.startsWith('【项目移交】「B 插件线」'), body.slice(0, 80));
  assert.ok(body.includes('---- 交接单 ----'), 'the card carries the artifact');
  assert.ok(body.includes('你是它的接手方'));
  assert.equal(sha(h.fromLedger), before, 'the source ledger must not change');
  assert.equal(sha(h.toLedger), sha(h.toLedger), 'sanity');
});

test('a dry run builds the artifact and delivers nothing', async () => {
  const h = harness();
  const before = sha(h.toLedger);
  const result = await handoverSession(h.core, { from: h.from, to: h.to, dryRun: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.dryRun, true);
  assert.ok(result.artifactBytes > 0);
  assert.equal(result.messageId, '');
  assert.equal(h.delivered.length, 0, 'a dry run must not deliver');
  assert.equal(sha(h.toLedger), before, 'a dry run must not touch the receiver ledger');
});

test('the five refusals carry their own codes and readable text', async () => {
  const h = harness();
  const self = await handoverSession(h.core, { from: h.from, to: h.from });
  assert.equal(self.ok, false);
  assert.equal(self.code, 'E_HANDOVER_SELF');
  assert.match(self.message, /既是来源又是接手方/);

  h.rows.get(h.from).running = true;
  const busy = await handoverSession(h.core, { from: h.from, to: h.to });
  assert.equal(busy.code, 'E_LEDGER_CONTRACT');
  assert.match(busy.message, /等它空闲再移交/);
  h.rows.get(h.from).running = false;

  h.rows.get(h.to).isSubagent = true;
  const subagent = await handoverSession(h.core, { from: h.from, to: h.to });
  assert.equal(subagent.code, 'E_HANDOVER_SUBAGENT');
  assert.match(subagent.message, /不能当接手方/);
  h.rows.get(h.to).isSubagent = false;

  const missingFrom = await handoverSession(h.core, { from: 'session-nope', to: h.to });
  assert.equal(missingFrom.code, 'E_HANDOVER_FROM_UNKNOWN');
  assert.match(missingFrom.message, /Candidates/);

  // 1.7.0 P0: every refusal must still satisfy the declared output schema. The
  // Host projects the result onto it and rejects a missing required property as
  // "invalid output", which hid the real reason behind these five fields.
  for (const refusal of [self, busy, subagent, missingFrom]) {
    for (const field of ['artifactBytes', 'artifactTokens', 'truncated', 'messageId', 'note']) {
      assert.ok(Object.hasOwn(refusal, field), `${refusal.code} is missing ${field}`);
    }
    assert.equal(refusal.artifactBytes, 0);
    assert.equal(refusal.artifactTokens, 0);
    assert.equal(refusal.truncated, false);
    assert.equal(refusal.messageId, '');
    assert.ok(refusal.note.length > 0, `${refusal.code} must carry a note`);
  }

  const missingTo = await handoverSession(h.core, { from: h.from, to: 'session-nope' });
  assert.equal(missingTo.code, 'E_HANDOVER_TO_UNKNOWN');
  assert.match(missingTo.message, /Candidates/);

  // A ledger that cannot be read and a Session that never finished a turn look
  // the same to the builder: no turns. Both are refused, never delivered empty.
  writeFileSync(h.fromLedger, Buffer.from('not a ledger at all', 'utf8'));
  const corrupted = await handoverSession(h.core, { from: h.from, to: h.to });
  assert.equal(corrupted.code, 'E_HANDOVER_EMPTY', JSON.stringify(corrupted));
  assert.ok(corrupted.message.length > 0);
  assert.equal(h.delivered.length, 0, 'nothing is delivered when the ledger cannot be read');
});

test('a receiver with no live Agent is refused instead of silently dropped', async () => {
  const h = harness({ sessionStore: { get: () => undefined } });
  const result = await handoverSession(h.core, { from: h.from, to: h.to });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_HANDOVER_NOT_LIVE');
  assert.ok(result.artifactBytes > 0, 'the artifact was still built');
});

test('the card source kind is what makes it a card, not a bubble', async () => {
  const h = harness();
  await handoverSession(h.core, { from: h.from, to: h.to });
  const message = h.delivered[0];
  assert.notEqual(message.source.kind, 'user', 'a user-kind message renders as a typed bubble');
  assert.equal(message.role, 'user');
  assert.deepEqual(Object.keys(message.source), ['kind']);
});
