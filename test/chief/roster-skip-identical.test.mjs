/**
 * 3.20.9 — a roster save whose content would not change does not touch the disk.
 *
 * Why this exists: every delivered message stamps `lastInvokedAt` on one row,
 * and every task/lease/ledger change rides the same 500 ms tick in
 * `#scheduleSave`. The table was therefore rewritten — and rotated — several
 * times per conversation burst for bytes that were already there. Measured on a
 * real burst (2026-12-04 20:36–20:38): 5 writes, 3 of them byte-identical.
 *
 * The rules held by these cases:
 *   1. identical content → no write, no rotation, no mtime change, `skipped++`;
 *   2. the dirty markers are cleared anyway — a skip must not leave the table
 *      permanently dirty, which would turn every future tick into a write again;
 *   3. content that really changed still writes and still rotates;
 *   4. an unreadable file is still refused (3.6.3 rule 1 is untouched: the
 *      short-circuit only ever accepts "valid AND identical").
 *
 * Every case runs against a throwaway DSH_HOME.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { rosterPath } from '../../lib/chief/roster.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-skip-'));
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  return home;
}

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

function makeCore(home, clock = () => 1_800_000_000_000) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const ctx = makeCtx();
    return createChiefCore({ ctx, config: {}, logger: ctx.logger, persist: true, clock });
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

const backups = (home) => fs.readdirSync(path.join(home, 'storages')).filter((n) => n.endsWith('.bak')).length;
const stamp = (home) => fs.statSync(rosterPath(home)).mtimeMs;

test('3.20.9: saving the same table twice writes once and skips the second', async () => {
  const home = makeHome();
  const core = makeCore(home);
  await core.rosterTouch({ sessionId: 'session-a', title: 'a', invoked: true, addedBy: 'lead' });
  assert.equal(await core.persistNow(), true);

  const file = rosterPath(home);
  const bytes = fs.readFileSync(file, 'utf8');
  const before = { backups: backups(home), mtime: stamp(home), skipped: core.rosterSaveSkipped };

  // Nothing about the row changed, so nothing about the file should change.
  const again = await core.persistNow();
  assert.equal(again, true, 'a skip still counts as saved: the content is on disk');
  assert.equal(core.rosterSaveSkipped, before.skipped + 1, 'the skip is counted');
  assert.equal(backups(home), before.backups, 'a skip must not rotate a backup');
  assert.equal(fs.readFileSync(file, 'utf8'), bytes, 'the file body is untouched');
  assert.equal(stamp(home), before.mtime, 'a skip must not change mtime');
  fs.rmSync(home, { recursive: true, force: true });
});

test('3.20.9: a skip clears the dirty markers, so the table does not stay dirty forever', async () => {
  const home = makeHome();
  const core = makeCore(home);
  await core.rosterTouch({ sessionId: 'session-a', title: 'a', invoked: true, addedBy: 'lead' });
  await core.persistNow();
  assert.equal(core.rosterDirty.size, 0, 'the successful save cleared its own dirty fields');

  await core.rosterTouch({ sessionId: 'session-a', title: 'a', invoked: true, addedBy: 'lead' });
  assert.ok(core.rosterDirty.size > 0, 'the touch marked the row dirty again');
  const skippedBefore = core.rosterSaveSkipped;
  await core.persistNow();
  assert.equal(core.rosterSaveSkipped, skippedBefore + 1, 'the content matched, so the save was skipped');
  assert.equal(core.rosterDirty.size, 0, 'the skip cleared the markers it had already put on disk');
  fs.rmSync(home, { recursive: true, force: true });
});

test('3.20.9: content that really changed still writes and still rotates', async () => {
  const home = makeHome();
  let now = 1_800_000_000_000;
  const core = makeCore(home, () => now);
  await core.rosterTouch({ sessionId: 'session-a', title: 'a', invoked: true, addedBy: 'lead' });
  await core.persistNow();
  const before = { backups: backups(home), mtime: stamp(home), skipped: core.rosterSaveSkipped };

  now += 5_000;
  await core.rosterTouch({ sessionId: 'session-a', title: 'a', invoked: true, addedBy: 'lead' });
  assert.equal(await core.persistNow(), true);

  assert.equal(core.rosterSaveSkipped, before.skipped, 'a real change is not a skip');
  assert.equal(backups(home), before.backups + 1, 'a real write still keeps the previous file');
  assert.ok(stamp(home) >= before.mtime, 'the write touched the file');
  const saved = JSON.parse(fs.readFileSync(rosterPath(home), 'utf8'));
  assert.equal(saved.entries[0].lastInvokedAt, now, 'the new value reached the disk');
  fs.rmSync(home, { recursive: true, force: true });
});

test('3.20.9: an unreadable roster is still refused, and that is not a skip', async () => {
  const home = makeHome();
  const core = makeCore(home);
  await core.rosterTouch({ sessionId: 'session-a', title: 'a', invoked: true, addedBy: 'lead' });
  await core.persistNow();

  const file = rosterPath(home);
  const garbage = '{"entries": [ this is not json';
  fs.writeFileSync(file, garbage, 'utf8');
  const before = { backups: backups(home), skipped: core.rosterSaveSkipped };

  assert.equal(await core.persistNow(), false, 'a file we cannot read is never overwritten');
  assert.equal(core.rosterSaveSkipped, before.skipped, 'a refusal is not a skip');
  assert.equal(fs.readFileSync(file, 'utf8'), garbage, 'the unreadable body is left exactly as it was');
  assert.equal(backups(home), before.backups, 'a refusal rotates nothing');
  fs.rmSync(home, { recursive: true, force: true });
});
