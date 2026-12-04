/**
 * 3.12.0 — two Host processes, one DSH_HOME, both ledgers.
 *
 * The roster and the pending table are the two files two Hosts share. Before
 * the file lock each process read its own copy, merged nothing across the
 * process boundary, and wrote everything back: the second writer's rows
 * vanished. This test runs two real child processes through 20 rounds each and
 * then checks that all 40 rows from both sides are on disk in *both* files.
 *
 * Reverse verification actually performed: start both children with
 * `fileLock.enabled: false` (one line in `configureFileLock`, or the
 * `enabled:false` path) and rows go missing — see the CHANGELOG entry.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { rosterPath } from '../../lib/chief/roster.js';
import { pendingPath } from '../../lib/chief/temp-pending.js';
import { readStateSync } from '../../lib/chief/state-store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, '..', '_helpers', 'ledger-writer.mjs');

/** A DSH_HOME with an empty `storages/`. */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-cross-'));
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  return home;
}

/** Run one writer child; resolve with its exit code. */
function write(home, tag, rounds) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, home, tag, String(rounds)], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });
}

/** Roster rows on disk, keyed by sessionId. */
function rosterIds(home) {
  const disk = readStateSync(rosterPath(home));
  assert.equal(disk.ok, true, `the roster is readable (${disk.reason})`);
  const entries = disk.data?.entries ?? [];
  assert.equal(new Set(entries.map((row) => row.sessionId)).size, entries.length, 'no duplicate rows');
  return entries.map((row) => row.sessionId).sort();
}

/** Pending-table ids on disk. */
function pendingIds(home) {
  const file = pendingPath(home);
  const text = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(text);
  const entries = Array.isArray(parsed) ? parsed : parsed.entries ?? [];
  assert.equal(new Set(entries.map((row) => row.sessionId)).size, entries.length, 'no duplicate entries');
  return entries.map((row) => row.sessionId).sort();
}

test('two Hosts writing the same roster and pending table 20 rounds each lose nothing', async () => {
  const home = makeHome();
  const codes = await Promise.all([write(home, 'alpha', 20), write(home, 'beta', 20)]);
  assert.deepEqual(codes, [0, 0], 'both writers finished cleanly');

  const expected = Array.from({ length: 20 }, (_, i) => [`session-alpha-${i}`, `session-beta-${i}`]).flat().sort();
  assert.deepEqual(rosterIds(home), expected, 'every roster row from both processes is on disk');
  assert.deepEqual(pendingIds(home), expected, 'every pending entry from both processes is on disk');
  assert.equal(fs.existsSync(`${rosterPath(home)}.lock`), false, 'the roster lock is released');
  assert.equal(fs.existsSync(`${pendingPath(home)}.lock`), false, 'the table lock is released');
});

test('a lock left behind by a crashed writer does not block the next one', async () => {
  const home = makeHome();
  const roster = rosterPath(home);
  const lock = `${roster}.lock`;
  // A writer that died mid-write: pid long gone, lock file never removed.
  fs.writeFileSync(lock, JSON.stringify({
    pid: 999999, host: os.hostname(), createdAt: Date.now() - 1000, nonce: 'crashed',
  }));
  const code = await write(home, 'solo', 3);
  assert.equal(code, 0, 'the writer took the dead lock over and finished');
  assert.equal(rosterIds(home).length, 3);
  assert.equal(fs.existsSync(lock), false);
});
