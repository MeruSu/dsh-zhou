// 3.20.6: the backup root has two tiers and no third.
//
// A deletion's rollback point may not depend on `cwd`, and it may not land in
// the historical `%USERPROFILE%\Meru\WorkSpace\Seek\Plugins\cangku\backup`
// tree just because that path once existed. When neither `$DSH_MERU_BACKUP_ROOT`
// nor `$DSH_HOME` is set, the answer is a refusal with the places we looked at
// — not a guess.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { defaultBackupRoot, resolveBackupRoot } from '../../lib/chief/subagent-removal.js';

const TOOLS = readFileSync(new URL('../../lib/chief/tools.js', import.meta.url), 'utf8');
// 3.23.0 moved `mps_set_preset`'s write path into `preset-apply.js`, so the
// second resolver call site lives there now. The guard follows the code instead
// of pinning it to one file name: the rule is "two writers, two checks".
const PRESET_APPLY = readFileSync(new URL('../../lib/chief/preset-apply.js', import.meta.url), 'utf8');

test('3.20.6: $DSH_MERU_BACKUP_ROOT wins outright when it is an absolute path', () => {
  const root = join(tmpdir(), 'zhou-3206-env-root');
  const resolved = resolveBackupRoot({ DSH_MERU_BACKUP_ROOT: root, DSH_HOME: 'C:\\elsewhere' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source, 'DSH_MERU_BACKUP_ROOT');
  assert.equal(resolved.root, resolve(root));
  assert.equal(existsSync(resolved.root), false, 'resolving must not create anything');
});

test('3.20.7: an absolute path with spaces and non-ASCII is perfectly usable', () => {
  const root = join(tmpdir(), 'zhou 备份 3207', 'a b');
  const resolved = resolveBackupRoot({ DSH_MERU_BACKUP_ROOT: root });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.root, resolve(root));
  assert.equal(resolved.tried.length, 0, 'nothing was rejected, so nothing to explain');
});

test('3.20.7: a relative $DSH_MERU_BACKUP_ROOT is treated as unset, and says why', () => {
  const only = resolveBackupRoot({ DSH_MERU_BACKUP_ROOT: 'relative/backups' });
  assert.equal(only.ok, false, 'a relative path must not be anchored to the host cwd');
  assert.equal(only.code, 'E_BACKUP_ROOT_UNKNOWN');
  assert.equal(only.tried.length, 2);
  assert.match(only.tried[0], /DSH_MERU_BACKUP_ROOT/u);
  assert.match(only.tried[0], /relative/u);
  assert.match(only.tried[0], /relative\/backups/u);
  assert.match(only.message, /must be an absolute path/u);
  assert.match(only.message, /relative\/backups/u);

  // …and it does not shadow tier two when tier two exists.
  const withHome = resolveBackupRoot({ DSH_MERU_BACKUP_ROOT: 'relative/backups', DSH_HOME: 'C:\\home' });
  assert.equal(withHome.ok, true);
  assert.equal(withHome.source, 'DSH_HOME');
  assert.match(withHome.tried[0], /relative/u);
});

test('3.20.6: with the variable unset, <DSH_HOME>/dsh-zhou/backup is used', () => {
  const home = join(tmpdir(), 'zhou-home-3206');
  const resolved = resolveBackupRoot({ DSH_HOME: home });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source, 'DSH_HOME');
  assert.equal(resolved.root, join(resolve(home), 'dsh-zhou', 'backup'));
});

test('3.20.6: an empty or blank variable counts as unset, not as a root', () => {
  for (const blank of ['', '   ']) {
    const resolved = resolveBackupRoot({ DSH_MERU_BACKUP_ROOT: blank, DSH_HOME: 'C:\\home' });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.source, 'DSH_HOME');
  }
});

test('3.20.6: neither setting is a refusal that names what it looked at, and writes nothing', () => {
  const before = process.cwd();
  const resolved = resolveBackupRoot({});
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'E_BACKUP_ROOT_UNKNOWN');
  assert.deepEqual(resolved.tried, ['$DSH_MERU_BACKUP_ROOT', '$DSH_HOME']);
  assert.match(resolved.message, /DSH_MERU_BACKUP_ROOT/);
  assert.match(resolved.message, /nothing was deleted/);
  assert.equal(process.cwd(), before, 'the fallback must never be cwd');
  assert.equal(existsSync(join(before, 'cangku')), false, 'and it must not create one either');
});

test('3.20.6: the historical %USERPROFILE% tree is not a fallback', () => {
  const resolved = resolveBackupRoot({ USERPROFILE: 'C:\\Users\\someone', HOME: '/home/someone' });
  assert.equal(resolved.ok, false, 'a user profile alone is not enough to decide where backups go');
  assert.equal(String(resolved.root ?? ''), '');
});

test('3.20.6: defaultBackupRoot throws the same code instead of returning a guess', () => {
  const saved = { DSH_MERU_BACKUP_ROOT: process.env.DSH_MERU_BACKUP_ROOT, DSH_HOME: process.env.DSH_HOME };
  try {
    delete process.env.DSH_MERU_BACKUP_ROOT;
    delete process.env.DSH_HOME;
    assert.throws(() => defaultBackupRoot(), (error) => {
      assert.equal(error.code, 'E_BACKUP_ROOT_UNKNOWN');
      assert.deepEqual(error.tried, ['$DSH_MERU_BACKUP_ROOT', '$DSH_HOME']);
      return true;
    });
    process.env.DSH_HOME = join(tmpdir(), 'zhou-home-3206-throw');
    assert.equal(defaultBackupRoot(), join(resolve(process.env.DSH_HOME), 'dsh-zhou', 'backup'));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('3.20.6: both writers go through the resolver and refuse before writing', () => {
  // Writer one: `mps_remove` in tools.js. Writer two: everything that writes a
  // preset record, which since 3.23.0 is `preset-apply.js` (shared by the tool
  // and the browser route). Two writers, two resolver calls — across the two files.
  assert.equal(TOOLS.includes('backupRootResult()'), true);
  assert.equal((TOOLS.match(/backupRootResult\(\)/gu) ?? []).length, 1, 'remove is the only one left in tools.js');
  assert.equal(PRESET_APPLY.includes('resolveBackupRoot()'), true);

  assert.equal(TOOLS.includes('MERU_PRESET_BACKUP_ROOT'), false, 'the old variable is gone, not shadowed');
  assert.equal(TOOLS.includes("join('C:', 'Meru', 'WorkSpace', 'Seek', 'Plugins', 'cangku', 'backup')"), false);

  // Each writer checks the resolver's result before it touches bytes; the
  // occurrence count keeps a third writer from being added without the check.
  const both = TOOLS + '\n' + PRESET_APPLY;
  assert.equal((both.match(/backupHome\.ok !== true/gu) ?? []).length, 2);
  assert.equal((both.match(/code: backupHome\.code/gu) ?? []).length, 2);
  assert.equal((both.match(/tried: backupHome\.tried/gu) ?? []).length, 2);

  // …the remove check sits after `mps_remove`, and the preset check sits between
  // "we found the ledger" and "we write the frame" — a refusal before any byte.
  const removeAt = TOOLS.indexOf("name: 'mps_remove'");
  assert.ok(removeAt < TOOLS.indexOf('backupHome.ok !== true'), 'remove checks its own backup root');

  const checkAt = PRESET_APPLY.indexOf('backupHome.ok !== true');
  const ledgerAt = PRESET_APPLY.indexOf('scanLedger(');
  const appendAt = PRESET_APPLY.indexOf('appendPresetFrame(');
  assert.ok(ledgerAt >= 0 && checkAt > ledgerAt, 'the preset check runs after the ledger scan');
  assert.ok(appendAt > checkAt, 'the preset check runs before the frame is appended');
});

test('3.20.6: the help text says where old backups are and how a cleanup may decide', () => {
  const at = TOOLS.indexOf("name: 'mps_remove'");
  const body = TOOLS.slice(at, at + 2_000);
  assert.match(body, /573\.8 MB/u);
  assert.match(body, /SHA256SUMS\.txt/u);
  assert.match(body, /REPORT\.txt/u);
  assert.match(body, /not migrated, not deleted/u);
});

test('3.20.6: a purge with an explicit root still works (the resolver is not a new gate)', () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-3206-'));
  try {
    const resolved = resolveBackupRoot({ DSH_HOME: home });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.root.startsWith(home), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
