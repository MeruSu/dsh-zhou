/**
 * Fork must inherit the parent's *current* preset, not its first frame.
 *
 * The chief's Session on this machine opens with `agentPreset: 'standard'` and
 * runs as `chief`, because a switch appends `agent-preset/selected` and never
 * rewrites the header. A branch of a manager must stay a manager, so the reader
 * walks the ledger backwards (or asks the live Session) instead of trusting
 * frame 0.
 *
 * Run directly: `node test\chief\fork-preset.test.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';

import { createCardFork, resolvePreset } from '../../lib/chief/fork-cards.js';
import { lastSelectedPresetInLedger } from '../../lib/chief/preset-write.js';
import { lastSelectedPreset, presetFromSession } from '../../lib/chief/preset-read.js';

const LEVEL = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };
const frameOf = (event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8'), LEVEL);

/**
 * A parent ledger: `headerPreset` in frame 0, optional switch events in a
 * second frame (mirrors the real chief: standard header, chief switch later).
 */
function parentLedger(root, sessionId, { headerPreset = 'chief', selected = [] } = {}) {
  const dir = join(root, 'sessions', '--C-Meru-Shared--', sessionId);
  mkdirSync(dir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt: 1_700_000_000_000,
    cwd: 'C:\\Meru\\Shared',
    ...(headerPreset === null ? {} : { agentPreset: headerPreset }),
  };
  const first = [
    header,
    { type: 'turn/start', seq: 0, time: 1_700_000_000_001, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1_700_000_000_002, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1_700_000_000_003,
      data: { role: 'user', id: 'm-1', content: [{ type: 'text', text: '把交接单整理出来。' }] },
    },
    { type: 'step/end', seq: 3, time: 1_700_000_000_004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 4, time: 1_700_000_000_005, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const frames = [Buffer.concat(first.map(frameOf))];
  if (selected.length > 0) {
    frames.push(
      Buffer.concat(
        selected.map((preset, at) => frameOf({ type: 'agent-preset/selected', seq: 5 + at, time: 1_700_000_000_010 + at, data: { agentPreset: preset } })),
      ),
    );
  }
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, Buffer.concat(frames));
  return { file, header };
}

/** A takeover wired to fakes, recording what it decided. */
function harness({ headerPreset = 'chief', selected = [], config = {}, liveSession } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fork-preset-'));
  const sessionId = 'session-1111';
  const { file } = parentLedger(root, sessionId, { headerPreset, selected });
  const seen = { create: undefined, history: [], traces: [] };
  const service = {
    async create(request) {
      seen.create = request;
      return { sessionId: 'session-child' };
    },
    async fork() {
      return { sessionId: 'session-native' };
    },
    async forkWorkspace() {
      return { attachSession: async () => {} };
    },
  };
  const takeover = createCardFork({
    sessionsDir: join(root, 'sessions'),
    artifactsDir: join(root, 'artifacts'),
    history: { add: (row) => seen.history.push(row) },
    config: { budget: 20000, lang: 'zh', ...config },
    logger: { info() {}, warn() {} },
    trace: (line) => seen.traces.push(line),
    inject: async () => {},
    noticeOf: async () => '分支说明',
    sessionOf: () => liveSession,
    flush: () => {},
    workspaces: async () => [],
  });
  seen.takeover = takeover;
  seen.parentFile = file;
  seen.service = service;
  seen.fork = async () => {
    if (takeover.stats.state === 'idle') takeover.install(service);
    return service.fork({ sessionId });
  };
  return seen;
}

test('a parent switched to chief after a standard header gives a chief child', async () => {
  const h = harness({ headerPreset: 'standard', selected: ['chief'] });
  await h.fork();
  assert.equal(h.create.agentPreset, 'chief', 'the child must be created as chief, not as the header preset');
  assert.equal(h.create.agentPreset === 'standard', false, 'the first-frame preset must lose to the switch event');
  assert.equal(h.history[0].preset, 'chief');
  assert.equal(h.history[0].presetSource, 'ledger');
  assert.ok(
    h.traces.some((line) => line === 'inherited preset: chief (from ledger)'),
    `the decision must be visible in the trace, saw ${JSON.stringify(h.traces)}`,
  );
});

test('the live Session wins over the ledger', async () => {
  const liveSession = { header: { agentPreset: 'standard' }, snapshotEvents: () => [{ type: 'agent-preset/selected', data: { agentPreset: 'maid' } }] };
  const h = harness({ headerPreset: 'standard', selected: ['chief'], liveSession });
  await h.fork();
  assert.equal(h.create.agentPreset, 'maid');
  assert.equal(h.history[0].presetSource, 'live');
});

test('an explicit override beats both the live Session and the ledger', async () => {
  const liveSession = { header: { agentPreset: 'maid' }, snapshotEvents: () => [] };
  const h = harness({ headerPreset: 'chief', selected: ['chief'], liveSession, config: { preset: 'dev' } });
  await h.fork();
  assert.equal(h.create.agentPreset, 'dev');
  assert.equal(h.history[0].presetSource, 'explicit');
});

test('a parent with no preset anywhere falls to the Host default and says so', async () => {
  const h = harness({ headerPreset: null });
  await h.fork();
  assert.equal('agentPreset' in h.create, false, 'no preset means the Host picks its default');
  assert.equal(h.history[0].preset, '');
  assert.equal(h.history[0].presetSource, 'default');
  assert.ok(h.traces.includes('inherited preset: (Host default) (from default)'));
});

test('the backward ledger walk finds the last switch, not the first', () => {
  const root = mkdtempSync(join(tmpdir(), 'fork-preset-'));
  const { file } = parentLedger(root, 'session-2222', { headerPreset: 'standard', selected: ['maid', 'dev', 'chief'] });
  const read = lastSelectedPresetInLedger(file);
  assert.equal(read.ok, true);
  assert.equal(read.preset, 'chief');
  assert.equal(read.source, 'event');
});

test('a ledger with no switch reports its header', () => {
  const root = mkdtempSync(join(tmpdir(), 'fork-preset-'));
  const { file } = parentLedger(root, 'session-3333', { headerPreset: 'scholar' });
  const read = lastSelectedPresetInLedger(file);
  assert.equal(read.ok, true);
  assert.equal(read.preset, 'scholar');
  assert.equal(read.source, 'header');
});

test('the shared reader is the only rule: events beat the header', () => {
  const session = { header: { agentPreset: 'standard' }, snapshotEvents: () => [{ type: 'agent-preset/selected', data: { agentPreset: 'chief' } }] };
  assert.equal(presetFromSession(session), 'chief');
  assert.equal(lastSelectedPreset([{ type: 'agent-preset/selected', data: { agentPreset: '' } }]), '');
});

test('resolvePreset documents its fallback chain', () => {
  assert.deepEqual(resolvePreset({ explicit: 'dev', session: null, ledgerPath: '', headerPreset: 'chief' }), { preset: 'dev', source: 'explicit' });
  assert.deepEqual(resolvePreset({ ledgerPath: '', headerPreset: 'chief' }), { preset: 'chief', source: 'header' });
  assert.deepEqual(resolvePreset({}), { preset: '', source: 'default' });
});

test('the native fallback pins the current preset onto the seeded child', async () => {
  const h = harness({ headerPreset: 'standard', selected: ['chief'], config: { budget: 0 } });
  // The library's fork would seed a child ledger; emulate the file it leaves.
  const childId = 'session-native';
  const childDir = join(h.parentFile, '..', '..', childId);
  mkdirSync(childDir, { recursive: true });
  const childFile = join(childDir, 'session.v4.jsonl.zstd');
  writeFileSync(
    childFile,
    Buffer.concat([
      frameOf({ type: 'session', version: 4, id: childId, agentPreset: 'standard' }),
      frameOf({ type: 'turn/start', seq: 0, data: { turn: 1 } }),
    ]),
  );
  await h.fork();
  // `zstdDecompressSync` only decodes the first frame, so read the chain.
  const pinned = lastSelectedPresetInLedger(childFile);
  assert.equal(pinned.ok, true);
  assert.equal(pinned.preset, 'chief', 'the seeded child must receive the switch event');
  assert.equal(pinned.source, 'event');
  assert.equal(h.takeover.stats.lastPresetSource, 'ledger-pinned');
});
