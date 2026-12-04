import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Day files, 3.3.0: one file per day, whole files deleted once they age out.
 *
 * The rule this file exists to protect is the one a reviewer will question
 * first: **only `YYYY-MM-DD.<ext>` is ever deleted.** Everything else in the
 * directory — a stray backup, a person's README, an editor's swap file — must
 * survive no matter how old it is, because "delete whatever is old" is one
 * typo away from "delete someone's data".
 *
 * Age comes from the NAME, never from `mtime`: copying a file for a backup
 * rewrites `mtime` but not the day it names, so an `mtime` rule would delete a
 * fresh backup and keep a stale original.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const { DAY, appendDayLine, dayOf, dayPath, dayStem, pruneDays } = await import(
  `file://${join(root, 'lib', 'chief', 'day-files.js')}`
);

/** A sandbox directory, cleaned up after each test. */
function withDir() {
  const dir = mkdtempSync(join(tmpdir(), 'meru-days-'));
  return {
    dir,
    names: () => [...readdirSync(dir)].sort(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const at = (year, month, day) => new Date(year, month - 1, day, 12, 0, 0).getTime();

test('dayStem and dayPath use the LOCAL calendar day, not UTC', () => {
  // 23:30 local on 2026-12-03 is 2026-12-04 in UTC for UTC+8. The file must
  // follow the day the owner experienced, so the local stem wins.
  const local = new Date(2026, 11, 3, 23, 30, 0).getTime();
  assert.equal(dayStem(local), '2026-12-03');
  assert.equal(dayPath('/tmp/x', 'jsonl', local), join('/tmp/x', '2026-12-03.jsonl'));
});

test('dayOf accepts only YYYY-MM-DD.<ext> and rejects impossible dates', () => {
  assert.ok(dayOf('2026-12-03.jsonl', 'jsonl') !== null);
  assert.equal(dayOf('2026-02-30.jsonl', 'jsonl'), null, 'February 30 rolls over, so it is not a day');
  assert.equal(dayOf('2026-12-03.log', 'jsonl'), null, 'wrong extension');
  assert.equal(dayOf('2026-12-3.jsonl', 'jsonl'), null, 'single-digit day');
  assert.equal(dayOf('bodies', 'jsonl'), null, 'a directory name');
  assert.equal(dayOf('notes.md', 'jsonl'), null, 'a file that is not ours');
  assert.equal(dayOf('2026-13-01.jsonl', 'jsonl'), null, 'month 13');
});

test('appendDayLine writes one line to today and creates the directory', async () => {
  const { dir, cleanup } = withDir();
  try {
    const inner = join(dir, 'nested', 'days');
    const path = await appendDayLine(inner, 'jsonl', '{"a":1}', { now: at(2026, 12, 3) });
    assert.equal(path, join(inner, '2026-12-03.jsonl'));
    assert.equal(readFileSync(path, 'utf8'), '{"a":1}\n');
    await appendDayLine(inner, 'jsonl', '{"a":2}', { now: at(2026, 12, 3) });
    assert.equal(readFileSync(path, 'utf8'), '{"a":1}\n{"a":2}\n');
  } finally {
    cleanup();
  }
});

test('pruneDays deletes expired days and keeps everything newer', async () => {
  const { dir, cleanup } = withDir();
  try {
    const old31 = '2026-10-01.jsonl';
    const old29 = '2026-11-15.jsonl';
    const fresh = dayPath(dir, 'jsonl', at(2026, 12, 3));
    mkdirSync(dir, { recursive: true });
    for (const name of [old31, old29, '2026-12-03.jsonl']) writeFileSync(join(dir, name), 'x\n');

    const outcome = await pruneDays(dir, 'jsonl', { now: at(2026, 12, 3), retentionDays: 30 });
    assert.deepEqual(outcome.deleted, [old31], 'only the 31-day-old day goes');
    assert.equal(outcome.kept, 2);
    assert.equal(outcome.failed.length, 0);
    assert.ok(readFileSync(join(dir, old29), 'utf8') === 'x\n', '29 days is still inside the window');
    assert.ok(readFileSync(fresh, 'utf8') === 'x\n');
  } finally {
    cleanup();
  }
});

test('pruneDays never touches a file whose name is not a day', async () => {
  const { dir, cleanup } = withDir();
  try {
    mkdirSync(dir, { recursive: true });
    // Every one of these is older than the window by mtime; none may be deleted.
    for (const name of ['README.md', 'backup-2026-10-01.jsonl', '2026-10-01.jsonl.bak', 'notes', 'bodies']) {
      writeFileSync(join(dir, name), 'keep me\n');
    }
    writeFileSync(join(dir, '2026-10-01.jsonl'), 'gone\n');
    const outcome = await pruneDays(dir, 'jsonl', { now: at(2026, 12, 3), retentionDays: 30 });
    assert.deepEqual(outcome.deleted, ['2026-10-01.jsonl']);
    for (const name of ['README.md', 'backup-2026-10-01.jsonl', '2026-10-01.jsonl.bak', 'notes', 'bodies']) {
      assert.ok(readFileSync(join(dir, name), 'utf8') === 'keep me\n', `${name} must survive`);
    }
  } finally {
    cleanup();
  }
});

test('pruneDays treats a missing directory as "nothing to do", not an error', async () => {
  const outcome = await pruneDays(join(tmpdir(), 'meru-days-absent-' + Date.now()), 'jsonl', { retentionDays: 1 });
  assert.deepEqual(outcome.deleted, []);
  assert.equal(outcome.kept, 0);
});

test('pruneDays reports a file it could not delete instead of throwing', async () => {
  const { dir, cleanup } = withDir();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-10-01.jsonl'), 'gone\n');
    const outcome = await pruneDays(dir, 'jsonl', {
      now: at(2026, 12, 3),
      retentionDays: 30,
      unlinkFile: () => { const error = new Error('EBUSY: file is locked'); error.code = 'EBUSY'; throw error; },
    });
    assert.deepEqual(outcome.deleted, []);
    assert.equal(outcome.failed.length, 1);
    assert.equal(outcome.failed[0].name, '2026-10-01.jsonl');
    assert.match(outcome.failed[0].error, /EBUSY/);
    assert.ok(readFileSync(join(dir, '2026-10-01.jsonl'), 'utf8') === 'gone\n', 'the file is still there');
  } finally {
    cleanup();
  }
});

test('an expired day with a rollover date is never deleted by name', async () => {
  const { dir, cleanup } = withDir();
  try {
    mkdirSync(dir, { recursive: true });
    // `2026-02-30` parses as March 2 in JS; deleting by a wrong parse would
    // delete a file whose name claims a different day.
    for (const name of ['2026-02-30.jsonl', '2026-00-10.jsonl']) writeFileSync(join(dir, name), 'x\n');
    const outcome = await pruneDays(dir, 'jsonl', { now: at(2027, 1, 1), retentionDays: 30 });
    assert.deepEqual(outcome.deleted, []);
    assert.equal(readFileSync(join(dir, '2026-02-30.jsonl'), 'utf8'), 'x\n');
  } finally {
    cleanup();
  }
});

test('the retention window keeps exactly `retentionDays` day files', async () => {
  assert.equal(DAY, 86400000);
  const { dir, cleanup } = withDir();
  try {
    mkdirSync(dir, { recursive: true });
    // now = 2026-12-03 12:00, retention 30 days -> the cutoff is 2026-11-03
    // 12:00. The day file named 2026-11-03 starts at local midnight, which IS
    // before the cutoff, so it expires; 2026-11-04 survives. One file per day
    // therefore means exactly 30 files kept, today included.
    writeFileSync(join(dir, '2026-11-03.jsonl'), 'x\n');
    writeFileSync(join(dir, '2026-11-04.jsonl'), 'x\n');
    const outcome = await pruneDays(dir, 'jsonl', { now: at(2026, 12, 3), retentionDays: 30 });
    assert.deepEqual(outcome.deleted, ['2026-11-03.jsonl']);
    assert.equal(outcome.kept, 1);
  } finally {
    cleanup();
  }
});
