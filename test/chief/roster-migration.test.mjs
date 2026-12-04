// 2.3.0 removed the temporary reporting proxy. A roster file written by 2.2.x
// may still carry a `leaderTemp` object on a row; loading must drop it, say so
// once, and derive the hierarchy from `createdBy` again — never throw on old
// data, and never keep the field around in memory or on disk.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { rosterPath } from '../../lib/chief/roster.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

const restoreHome = isolateDshHome();

const CHIEF = 's-chief';
const DEV = 's-dev';
const MAID = 's-maid';
const START = Date.UTC(2026, 11, 2, 5, 0, 0);

const row = (sessionId, preset, extra = {}) => ({
  sessionId,
  title: sessionId,
  preset,
  cwd: 'C:/w',
  running: false,
  projections: { values: { agentPreset: { ver: 1, seq: 1, val: preset } } },
  updatedAt: START,
  ...extra,
});

function makeHost({ sessions = [], log = [] } = {}) {
  const ctx = {
    sessionController: {
      async list() {
        return { items: sessions };
      },
      async resolveAgent(id) {
        return { agent: { id, followup() {}, get isRunning() { return false; } } };
      },
    },
    logger: { info: (line) => log.push(line), warn: (line) => log.push(line) },
  };
  ctx.get = (name) => {
    if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
    return undefined;
  };
  const core = createChiefCore({ ctx, config: { persistState: false }, logger: ctx.logger, persist: true, clock: () => START });
  core.attach(ctx);
  return { core, log };
}

test('a 2.2.x roster that still carries leaderTemp loads, drops the field, and reports by createdBy', async () => {
  const file = rosterPath(process.env.DSH_HOME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    entries: [
      { sessionId: CHIEF, preset: 'chief', state: 'active', createdAt: START },
      { sessionId: DEV, preset: 'dev', state: 'active', createdBy: CHIEF, createdAt: START },
      {
        sessionId: MAID,
        preset: 'maid',
        state: 'active',
        createdBy: CHIEF,
        createdAt: START,
        // The 2.2.x proxy: the maid was temporarily the target's reporting parent.
        leaderTemp: { sessionId: MAID, by: MAID, at: START, expireAt: START + 120 * 60_000 },
      },
    ],
  }));

  const log = [];
  const { core } = makeHost({
    sessions: [row(CHIEF, 'chief'), row(DEV, 'dev', { createdBy: CHIEF }), row(MAID, 'maid', { createdBy: CHIEF })],
    log,
  });

  assert.equal('leaderTemp' in core.roster.get(MAID), false, 'the field is gone from the live row');
  assert.ok(
    log.some((line) => /dropped legacy leaderTemp on 1 roster row/u.test(line)),
    `the migration says what it dropped: ${log.join(' | ')}`,
  );

  const listed = await core.listSessions({ includeSubagents: true, limit: 100, viewer: { preset: 'chief', sessionId: CHIEF } });
  const maid = listed.entries.find((entry) => entry.sessionId === MAID);
  assert.equal(maid.leader, CHIEF, 'reporting follows createdBy — the proxy no longer wins');
  assert.equal('leaderTemp' in maid, false, 'mps_list no longer prints a leaderTemp column');

  // The cleaned table is written back through the normal path.
  await core.persistNow();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const savedMaid = saved.entries.find((entry) => entry.sessionId === MAID);
  assert.equal(savedMaid.leaderTemp, undefined, 'the field is gone from disk too');
  assert.equal(savedMaid.createdBy, CHIEF, 'createdBy is untouched');
});

test('a leaderTemp-only row (no createdBy) still loads and stays addressable', async () => {
  const file = rosterPath(process.env.DSH_HOME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    entries: [
      { sessionId: CHIEF, preset: 'chief', state: 'active', createdAt: START },
      { sessionId: 's-orphan', preset: 'dev', state: 'active', leaderTemp: { sessionId: CHIEF, by: CHIEF, at: START, expireAt: START + 60_000 } },
    ],
  }));

  const { core } = makeHost({
    sessions: [row(CHIEF, 'chief'), row('s-orphan', 'dev')],
  });

  const orphan = core.roster.get('s-orphan');
  assert.equal('leaderTemp' in orphan, false, 'the dropped field does not resurrect');
  // `createdBy` comes from the load-time backfill (the main brain), never from
  // the proxy the row carried: the proxy's own sessionId must not appear as it.
  assert.notEqual(orphan.createdBy, CHIEF, 'the proxy target did not become the author');
  assert.notEqual(orphan.createdBy, 's-orphan', 'and a row never authors itself');
});

test.after(() => {
  if (typeof restoreHome === 'function') restoreHome();
});
