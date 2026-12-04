// Does starting a Host rewrite the roster rows it just read?
//
// Why this exists: on 2026-12-03 a Session set three leaders through
// `mps_set_info`, read them back, and found them back to the old value minutes
// later. One candidate was `#loadRoster()`: it runs four one-time migrations and
// each of them can save the whole table. These tests hold the loader to its
// promise — a value that is already there must survive a load **on disk**, not
// only in memory, which is why every assertion re-reads the file.
//
// The suspicion is now falsified: no migration overwrites a non-empty
// `createdBy`/`parentSession`. The last test records the one place a load does
// destroy data — a file that is not valid JSON comes back as an empty table.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME.
isolateDshHome();

const MAIN = 'session-main';
const LEAD_A = 'session-lead-a';
const LEAD_B = 'session-lead-b';

/**
 * A roster shaped the way the live one is: the chief with an empty `createdBy`,
 * two seats that already know their leader, and one row still carrying the
 * identity fields retired in 1.4.0 (so three of the four migrations fire).
 */
const roster = () => ({
  version: 1,
  entries: [
    { sessionId: MAIN, title: 'main', preset: 'wisteria', createdBy: '', addedBy: 'session-core-01' },
    { sessionId: LEAD_A, title: 'lead-a', preset: 'prunus', createdBy: LEAD_A, parentSession: LEAD_A, addedBy: LEAD_A },
    { sessionId: LEAD_B, title: 'lead-b', preset: 'prunus', createdBy: LEAD_B, parentSession: LEAD_B, addedBy: MAIN },
    { sessionId: 's-legacy', name: 'legacy', title: 'legacy', preset: 'prunus', createdBy: LEAD_A, addedBy: LEAD_A },
  ],
});

function makeHome(text) {
  const home = mkdtempSync(join(tmpdir(), 'meru-roster-load-'));
  mkdirSync(join(home, 'storages'), { recursive: true });
  writeFileSync(join(home, 'storages', 'agent-roster.json'), text, 'utf8');
  return home;
}

/** Start a core against `home` and let every load-time save finish. */
async function load(home, mainBrainId = MAIN) {
  const warnings = [];
  const notes = [];
  const ctx = {
    sessionController: { async list() { return { items: [] }; } },
    get() { return undefined; },
    on() {},
    logger: {
      warn: (line) => warnings.push(String(line)),
      info: (line) => notes.push(String(line)),
    },
  };
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const core = createChiefCore({ ctx, config: { mainBrainId }, logger: ctx.logger, clock: () => 1_700_000_000_000 });
    core.attach(ctx);
    // The migrations save through the debounce chain; flush it and give the
    // rename a turn of the event loop to land.
    await core.persistNow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { core, warnings, notes };
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

const snapshot = (home) => JSON.parse(readFileSync(join(home, 'storages', 'agent-roster.json'), 'utf8'));
const rowOf = (home, id) => snapshot(home).entries.find((entry) => entry.sessionId === id);

test('a load keeps the leader every non-empty row already records, on disk', async () => {
  const home = makeHome(JSON.stringify(roster()));
  await load(home);

  assert.equal(rowOf(home, LEAD_A).createdBy, LEAD_A);
  assert.equal(rowOf(home, LEAD_A).parentSession, LEAD_A);
  assert.equal(rowOf(home, LEAD_B).createdBy, LEAD_B);
  assert.equal(rowOf(home, LEAD_B).parentSession, LEAD_B);
});

test('a load still retires the identity fields and backfills only the empty rows', async () => {
  const home = makeHome(JSON.stringify(roster()));
  const { notes } = await load(home);

  const legacy = rowOf(home, 's-legacy');
  assert.equal(Object.hasOwn(legacy, 'name'), false, 'the retired name field is gone from the file');
  assert.equal(legacy.createdBy, LEAD_A, 'retiring identity does not touch the leader');

  // The chief row is the root of every chain: backfill skips it by design, so
  // nothing but a real creator may claim it.
  assert.equal(rowOf(home, MAIN).createdBy, '');
  assert.equal(notes.some((line) => line.includes('backfilled createdBy')), false);
});

test('a different mainBrainId fills the empty rows, never the ones that have a leader', async () => {
  const home = makeHome(JSON.stringify(roster()));
  await load(home, 'session-someone-else');

  assert.equal(rowOf(home, MAIN).createdBy, 'session-someone-else', 'an empty creator is filled');
  assert.equal(rowOf(home, LEAD_A).createdBy, LEAD_A, 'a known leader is not replaced');
  assert.equal(rowOf(home, LEAD_B).createdBy, LEAD_B, 'a known leader is not replaced');
});

// Characterization, not approval: this is the one load path that destroys data.
// An unreadable roster is treated as "no roster", the table starts empty, and the
// next save writes that emptiness over the file. Pinned here so a future fix has
// to change this test on purpose.
test('an unparseable roster comes back as an empty table, and 3.6.3 leaves the file alone', async () => {
  const broken = '{ this is not json';
  const home = makeHome(broken);
  const { core, warnings } = await load(home);

  // In memory the table is empty: the load cannot invent rows it cannot read.
  assert.equal(core.roster.entries.size, 0);
  // 3.6.3: and the save refuses to write that emptiness over a file it could
  // not read, so the bytes on disk are exactly what the Host started with.
  assert.equal(readFileSync(join(home, 'storages', 'agent-roster.json'), 'utf8'), broken);
  assert.ok(
    warnings.some((line) => line.includes('could not be read')),
    `the refusal is logged (saw: ${warnings.join(' | ') || 'nothing'})`,
  );
});
