/**
 * 3.9.2 — the roster save merges the file back in before writing.
 *
 * Until 3.9.3 a save wrote the in-memory table wholesale. Two Host processes
 * sharing a `DSH_HOME` each held their own copy, so whichever saved last
 * silently deleted the other's new rows and reverted the other's edits — the
 * "never shrink" guard only caught a *shorter* table, never a table with the
 * same row count and different content.
 *
 * Each case runs against a throwaway DSH_HOME; the real roster is never touched.
 *
 * Reverse verification actually performed:
 *   - merge disabled (`mergeRoster` replaced by a no-op) -> 7 of these cases go
 *     red, including "a field this process did not touch keeps the disk value".
 *   - the intra-process write chain removed -> **nothing goes red**. That is not
 *     a hole in the tests: `writeStateAtomic()` is built entirely from `*Sync`
 *     calls and never yields, so two saves inside one process cannot overlap.
 *     A probe of 8 concurrent saves over 5 rounds lost no row and logged no
 *     warning with the chain present *and* with it removed. The last case here
 *     therefore pins the ordering property for the day writes become async; it
 *     is not evidence that the chain is needed today.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { rosterPath } from '../../lib/chief/roster.js';
import { readStateSync } from '../../lib/chief/state-store.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

/** A fresh home per test. */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-roster-merge-'));
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  return home;
}

/** A Host stub: enough for the constructor and a roster touch. */
function makeCtx() {
  const rows = [{ sessionId: 'session-a', title: 'a', cwd: 'C:\\work', blank: false, updatedAt: 1 }];
  return {
    sessionController: {
      async list() { return { items: rows }; },
      async resolveAgent(id) { return { session: { id } }; },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
}

/** A core bound to `home` through DSH_HOME, the way the Host does it. */
function makeCore(home, config = {}) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const ctx = makeCtx();
    return createChiefCore({ ctx, config, logger: ctx.logger, persist: true });
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

/** Rows as the file holds them. */
const rowsFile = (entries) => JSON.stringify({ version: 1, entries }, null, 0);

/** Read the roster file back as rows keyed by sessionId. */
function readRows(home) {
  const disk = readStateSync(rosterPath(home));
  assert.equal(disk.ok, true, `the roster should be readable (${disk.reason})`);
  const rows = new Map();
  for (const entry of disk.data.entries) rows.set(entry.sessionId, entry);
  return rows;
}

/** Write the roster file directly, the way another process would. */
function writeRows(home, entries) {
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  fs.writeFileSync(rosterPath(home), rowsFile(entries), 'utf8');
}

/** One row with sensible defaults. */
function row(sessionId, overrides = {}) {
  return {
    sessionId,
    preset: 'prunus',
    domain: '',
    description: '',
    state: 'active',
    lastInvokedAt: 0,
    lastActivityAt: 0,
    addedAt: 1,
    addedBy: '',
    createdBy: '',
    parentSession: '',
    forkFor: undefined,
    ...overrides,
  };
}

test('a row only on disk is adopted, never dropped', async () => {
  const home = makeHome();
  const core = makeCore(home);
  // Another process enrolls a row while this one is running.
  writeRows(home, [row('session-theirs', { description: 'written elsewhere' })]);
  await core.rosterTouch({ sessionId: 'session-mine' });

  assert.equal(await core.persistNow(), true);
  const rows = readRows(home);
  assert.ok(rows.has('session-theirs'), 'the row another process added survives this save');
  assert.ok(rows.has('session-mine'), 'the row this process added is written');
  assert.equal(rows.get('session-theirs').description, 'written elsewhere');

  fs.rmSync(home, { recursive: true, force: true });
});

test('a field this process did not touch keeps the disk value', async () => {
  const home = makeHome();
  writeRows(home, [row('session-a', { description: 'stale copy in memory' })]);
  const core = makeCore(home);
  assert.equal(core.roster.get('session-a').description, 'stale copy in memory', 'loaded from disk');

  // Another process edits the row; this one only counts an invocation.
  writeRows(home, [row('session-a', { description: 'written by the other process' })]);
  await core.rosterTouch({ sessionId: 'session-a', invoked: true });
  assert.equal(await core.persistNow(), true);

  const rows = readRows(home);
  assert.equal(
    rows.get('session-a').description,
    'written by the other process',
    'the untouched field defers to the disk',
  );

  fs.rmSync(home, { recursive: true, force: true });
});

test('a field this process changed wins over the disk copy', async () => {
  const home = makeHome();
  writeRows(home, [row('session-a', { description: 'old' })]);
  const core = makeCore(home);

  // The other process still holds the old description; this one decides a new one.
  writeRows(home, [row('session-a', { description: 'old' })]);
  await core.rosterTouch({ sessionId: 'session-a', description: 'mine now' });
  assert.equal(await core.persistNow(), true);

  assert.equal(readRows(home).get('session-a').description, 'mine now');

  fs.rmSync(home, { recursive: true, force: true });
});

test('the same row count with different rows loses nothing', async () => {
  const home = makeHome();
  writeRows(home, [row('session-a')]);
  const core = makeCore(home);

  // Same number of rows, entirely different content: the old code overwrote it.
  writeRows(home, [row('session-b', { description: 'theirs' })]);
  assert.equal(await core.persistNow(), true);

  const rows = readRows(home);
  assert.ok(rows.has('session-a'), 'this process keeps its own row');
  assert.ok(rows.has('session-b'), 'and adopts the other process row');
  assert.equal(rows.get('session-b').description, 'theirs');

  fs.rmSync(home, { recursive: true, force: true });
});

test('two cores editing different rows keep both', async () => {
  const home = makeHome();
  writeRows(home, [row('session-a'), row('session-b')]);
  const left = makeCore(home);
  const right = makeCore(home);

  await left.rosterTouch({ sessionId: 'session-a', description: 'left wrote this' });
  await right.rosterTouch({ sessionId: 'session-b', description: 'right wrote this' });
  const results = await Promise.all([left.persistNow(), right.persistNow()]);
  assert.deepEqual(results, [true, true]);

  const rows = readRows(home);
  assert.equal(rows.get('session-a').description, 'left wrote this');
  assert.equal(rows.get('session-b').description, 'right wrote this');

  fs.rmSync(home, { recursive: true, force: true });
});

test('twenty alternating rounds keep every row and every field', async () => {
  const home = makeHome();
  writeRows(home, [row('session-a'), row('session-b')]);
  const left = makeCore(home);
  const right = makeCore(home);

  for (let round = 0; round < 20; round += 1) {
    await left.rosterTouch({ sessionId: 'session-a', description: `left round ${round}` });
    await left.persistNow();
    await right.rosterTouch({ sessionId: 'session-b', description: `right round ${round}` });
    await right.persistNow();
  }

  const rows = readRows(home);
  assert.ok(rows.has('session-a') && rows.has('session-b'), 'both rows are still there');
  assert.equal(rows.get('session-a').description, 'left round 19');
  assert.equal(rows.get('session-b').description, 'right round 19');

  fs.rmSync(home, { recursive: true, force: true });
});

test('an unreadable file is still refused and keeps its bytes', async () => {
  const home = makeHome();
  const broken = '{ nope, not json';
  writeRows(home, [row('session-a')]);
  const core = makeCore(home);
  fs.writeFileSync(rosterPath(home), broken, 'utf8');
  await core.rosterTouch({ sessionId: 'session-a', description: 'mine' });

  assert.equal(await core.persistNow(), false, 'a refused save never claims to have persisted');
  assert.equal(fs.readFileSync(rosterPath(home), 'utf8'), broken, 'the bytes are untouched');

  fs.rmSync(home, { recursive: true, force: true });
});

test('a failed save keeps the pending field for the next attempt', async () => {
  const home = makeHome();
  writeRows(home, [row('session-a', { description: 'old' })]);
  const core = makeCore(home);

  await core.rosterTouch({ sessionId: 'session-a', description: 'mine now' });
  fs.writeFileSync(rosterPath(home), '{ broken', 'utf8');
  assert.equal(await core.persistNow(), false, 'the first attempt is refused');

  // Another process fixes the file, still holding the old value.
  writeRows(home, [row('session-a', { description: 'old', lastInvokedAt: 5 })]);
  assert.equal(await core.persistNow(), true, 'the retry lands');

  const merged = readRows(home).get('session-a');
  assert.equal(merged.description, 'mine now', 'the field that was pending still wins');
  assert.equal(merged.lastInvokedAt, 5, 'the field this process never touched keeps the disk value');

  fs.rmSync(home, { recursive: true, force: true });
});

test('a load-time backfill is written without claiming other rows', async () => {  const home = makeHome();
  writeRows(home, [row('session-a'), row('session-b', { createdBy: 'session-owner' })]);
  const core = makeCore(home, { mainBrainId: 'session-brain' });
  assert.equal(core.roster.get('session-a').createdBy, 'session-brain', 'the backfill ran on load');

  // While this process was loading, another process edited the *other* row.
  writeRows(home, [
    row('session-a'),
    row('session-b', { createdBy: 'session-other-owner' }),
  ]);
  assert.equal(await core.persistNow(), true);

  const rows = readRows(home);
  assert.equal(rows.get('session-a').createdBy, 'session-brain', 'the backfilled field landed');
  assert.equal(
    rows.get('session-b').createdBy,
    'session-other-owner',
    'the row this process did not backfill keeps the disk value',
  );

  fs.rmSync(home, { recursive: true, force: true });
});

test('concurrent saves in one process are serialised, not interleaved', async () => {
  const home = makeHome();
  // Turn on the opt-in roster write trace: the sentinel lives next to the
  // roster, the destination comes from the environment.
  const trace = path.join(home, 'roster-trace.log');
  const sentinel = path.join(home, 'storages', 'roster-trace.on');
  const previousTrace = process.env.MPS_ROSTER_TRACE_PATH;
  fs.writeFileSync(sentinel, '', 'utf8');
  process.env.MPS_ROSTER_TRACE_PATH = trace;

  try {
    const core = makeCore(home);
    const ids = Array.from({ length: 6 }, (_value, index) => `session-concurrent-${index}`);
    // Every save starts in the same tick; the queue has to keep them apart.
    const results = await Promise.all(
      ids.map(async (id) => {
        await core.rosterTouch({ sessionId: id, description: `row ${id}` });
        return core.persistNow();
      }),
    );
    assert.deepEqual(results, [true, true, true, true, true, true], 'every save lands');

    const lines = fs.readFileSync(trace, 'utf8').split('\n').filter((line) => line !== '');
    // `op=save` starts a write, `op=save-done` closes it; `op=save-done` itself
    // does not match the trailing-space form, so the two never collide.
    const events = lines
      .map((line) => (line.includes(' op=save-done ') ? 'done' : line.includes(' op=save ') ? 'save' : ''))
      .filter((kind) => kind !== '');
    assert.ok(events.length >= 2, `the trace recorded the writes (saw ${lines.join(' | ')})`);
    let open = 0;
    for (const kind of events) {
      if (kind === 'save') {
        open += 1;
        assert.equal(open, 1, `a second save started while the previous one was still writing (trace: ${events.join(',')})`);
      } else {
        open -= 1;
        assert.equal(open, 0, `a save finished out of order (trace: ${events.join(',')})`);
      }
    }
    assert.equal(open, 0, 'every save was closed');
  } finally {
    if (previousTrace === undefined) delete process.env.MPS_ROSTER_TRACE_PATH;
    else process.env.MPS_ROSTER_TRACE_PATH = previousTrace;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
