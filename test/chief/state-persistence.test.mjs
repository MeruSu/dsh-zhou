/**
 * state.json durability: rotation, refused overwrites, no shrinking, atomicity.
 *
 * Every case runs against a throwaway DSH_HOME under the OS temp directory —
 * the real `C:\Users\DELL\.dsh\session-core\state.json` is never touched. That
 * is the whole point of the incident this covers: on 2026-11-29 03:46 a restart
 * left the real file at 261 bytes with every task gone.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import {
  DEFAULT_STATE_BACKUPS,
  pruneBackups,
  quarantineStateSync,
  readStateSync,
  rotateStateSync,
  statePaths,
  stateStamp,
  stateWeight,
  writeStateAtomic,
} from '../../lib/chief/state-store.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

/** A fresh home per test; the caller cleans it up. */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-state-'));
  fs.mkdirSync(path.join(home, 'session-core'), { recursive: true });
  return home;
}

/** A state snapshot with `count` tasks, so weights are easy to reason about. */
function snapshotWithTasks(count) {
  return {
    version: 3,
    ledger: { threads: [], inbound: [], messages: [] },
    leases: { leases: [] },
    roles: { roles: [] },
    tasks: {
      tasks: Array.from({ length: count }, (_value, index) => ({
        taskId: `t-${index}`,
        title: `task ${index}`,
        status: 'open',
        owner: 'session-a',
        cwd: 'C:\\work',
      })),
    },
    attentions: { attentions: [] },
    elevated: [],
    permissionGrants: [],
  };
}

/** Write a raw body to the state file (used to create damaged files). */
function writeRaw(file, body) {
  fs.writeFileSync(file, body, 'utf8');
}

/** A Host stub: enough for the constructor and for loading state. */
function makeCtx(warnings = []) {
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
    logger: { warn(message) { warnings.push(String(message)); }, info() {} },
  };
}

/** Create a core bound to `home` through DSH_HOME, the way the Host does. */
function makeCore(home, warnings = []) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return createChiefCore({ ctx: makeCtx(warnings), config: {}, logger: makeCtx(warnings).logger, persist: true });
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

test('statePaths points at <home>/session-core/state.json', () => {
  const paths = statePaths('C:\\home');
  assert.equal(paths.file, path.join('C:\\home', 'session-core', 'state.json'));
});

test('stateWeight counts every block, not just tasks', () => {
  const empty = stateWeight(snapshotWithTasks(0));
  const three = stateWeight(snapshotWithTasks(3));
  assert.equal(three - empty, 3);
  const withRoles = { ...snapshotWithTasks(0), roles: { roles: [{ sessionId: 's', role: 'main' }] } };
  assert.equal(stateWeight(withRoles) - empty, 1);
  assert.equal(stateWeight(null), 0);
});

test('readStateSync separates missing from empty and unparsable', () => {
  const home = makeHome();
  const { file } = statePaths(home);
  assert.equal(readStateSync(file).reason, 'missing');
  writeRaw(file, '');
  assert.equal(readStateSync(file).reason, 'empty');
  writeRaw(file, '   \n');
  assert.equal(readStateSync(file).reason, 'empty');
  writeRaw(file, '{ nope');
  const broken = readStateSync(file);
  assert.equal(broken.ok, false);
  assert.equal(broken.reason, 'parse');
  writeRaw(file, JSON.stringify(snapshotWithTasks(2)));
  const good = readStateSync(file);
  assert.equal(good.ok, true);
  assert.equal(stateWeight(good.data), 2);
  fs.rmSync(home, { recursive: true, force: true });
});

test('rotateStateSync copies the file and prunes to `keep`', () => {
  const home = makeHome();
  const { file } = statePaths(home);
  writeRaw(file, JSON.stringify(snapshotWithTasks(1)));
  const first = rotateStateSync(file, { keep: 2, now: new Date(2026, 10, 29, 3, 46, 0, 1) });
  assert.ok(first !== undefined && fs.existsSync(first));
  for (let index = 2; index <= 4; index += 1) {
    rotateStateSync(file, { keep: 2, now: new Date(2026, 10, 29, 3, 46, 0, index) });
  }
  const copies = fs.readdirSync(path.join(home, 'session-core')).filter((name) => name.endsWith('.bak'));
  assert.equal(copies.length, 2, 'only the newest `keep` copies survive');
  assert.equal(pruneBackups(file, 1).length, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('stateStamp sorts by time', () => {
  const early = stateStamp(new Date(2026, 0, 2, 3, 4, 5, 6));
  const late = stateStamp(new Date(2026, 0, 2, 3, 4, 5, 7));
  assert.ok(early < late);
  assert.match(early, /^20260102-030405-006$/);
});

test('quarantineStateSync keeps the damaged bytes aside', () => {
  const home = makeHome();
  const { file } = statePaths(home);
  writeRaw(file, '{ broken');
  const copy = quarantineStateSync(file, { now: new Date(2026, 10, 29, 3, 46) });
  assert.ok(copy !== undefined);
  assert.equal(fs.readFileSync(copy, 'utf8'), '{ broken');
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken', 'the original stays where it was');
  fs.rmSync(home, { recursive: true, force: true });
});

test('writeStateAtomic lands the payload and leaves no temp file', async () => {
  const home = makeHome();
  const { dir, file } = statePaths(home);
  const result = await writeStateAtomic({ dir, file, payload: snapshotWithTasks(2), seq: 1 });
  assert.equal(result.bytes > 0, true);
  assert.equal(stateWeight(readStateSync(file).data), 2);
  const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a save keeps the previous file as a rotated copy', async () => {
  const home = makeHome();
  const { file } = statePaths(home);
  writeRaw(file, JSON.stringify(snapshotWithTasks(3)));
  const core = makeCore(home);
  assert.equal(core.stateHealth.loaded, true);
  await core.persistNow();
  const copies = fs.readdirSync(path.join(home, 'session-core')).filter((name) => name.endsWith('.bak'));
  assert.equal(copies.length, 1, 'the pre-save file is preserved');
  const backup = fs.readFileSync(path.join(home, 'session-core', copies[0]), 'utf8');
  assert.equal(stateWeight(JSON.parse(backup)), 3);
  assert.equal(stateWeight(readStateSync(file).data), 3, 'the new file still holds the three tasks');
  fs.rmSync(home, { recursive: true, force: true });
});

test('a corrupt state.json is never overwritten', async () => {
  const home = makeHome();
  const { file } = statePaths(home);
  writeRaw(file, '{ "version": 3, "tasks": { "tasks": [ ');
  const warnings = [];
  const core = makeCore(home, warnings);
  assert.equal(core.stateHealth.loaded, false);
  assert.equal(core.stateHealth.reason, 'parse');
  const before = fs.readFileSync(file, 'utf8');
  await core.persistNow();
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the damaged file keeps its bytes');
  assert.ok(warnings.some((line) => line.includes('refusing to overwrite')), 'the refusal is logged');
  assert.ok(
    fs.readdirSync(path.join(home, 'session-core')).some((name) => name.includes('.corrupt-')),
    'a quarantine copy was kept',
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test('an empty state.json is never overwritten', async () => {
  const home = makeHome();
  const { file } = statePaths(home);
  writeRaw(file, '');
  const warnings = [];
  const core = makeCore(home, warnings);
  assert.equal(core.stateHealth.reason, 'empty');
  await core.persistNow();
  assert.equal(fs.statSync(file).size, 0, 'the empty file stays empty rather than being trusted');
  assert.ok(warnings.some((line) => line.includes('could not be read')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('a save that would shrink the record set merges with the file instead', async () => {
  const home = makeHome();
  const { file } = statePaths(home);
  // This process boots while the record set is empty …
  const core = makeCore(home);
  assert.equal(core.stateHealth.reason, 'missing');
  // … and another Host writes seven tasks behind its back.
  writeRaw(file, JSON.stringify(snapshotWithTasks(7)));
  const warnings = [];
  core.logger = { warn(message) { warnings.push(String(message)); }, info(message) { warnings.push(String(message)); } };
  await core.persistNow();
  // 1.2.8: the seven records are carried over rather than the save being skipped.
  // Skipping satisfied "never shrink" and broke the process's ability to persist
  // anything again, which is what left a `pending` task unwritten for hours.
  assert.equal(stateWeight(readStateSync(file).data), 7, 'the newer records survive');
  assert.ok(
    warnings.some((line) => line.includes('merged') && line.includes('record(s) from state.json')),
    'the merge is explained',
  );
  assert.ok(
    !warnings.some((line) => line.includes('skipping this save')),
    'the save must not be skipped when a merge can carry the records over',
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test('MERU_STATE_ALLOW_SHRINK=1 is the explicit escape hatch', async () => {
  const home = makeHome();
  const { file } = statePaths(home);
  const core = makeCore(home);
  writeRaw(file, JSON.stringify(snapshotWithTasks(7)));
  process.env.MERU_STATE_ALLOW_SHRINK = '1';
  try {
    await core.persistNow();
  } finally {
    delete process.env.MERU_STATE_ALLOW_SHRINK;
  }
  assert.equal(stateWeight(readStateSync(file).data), 0, 'a forced save is allowed to shrink');
  fs.rmSync(home, { recursive: true, force: true });
});

test('five overlapping saves leave one valid file and no temp debris', async () => {
  const home = makeHome();
  const { dir, file } = statePaths(home);
  writeRaw(file, JSON.stringify(snapshotWithTasks(4)));
  const core = makeCore(home);
  assert.equal(core.stateHealth.loaded, true);
  await Promise.all([1, 2, 3, 4, 5].map(() => core.persistNow()));
  const parsed = readStateSync(file);
  assert.equal(parsed.ok, true);
  assert.equal(stateWeight(parsed.data), 4);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
  assert.equal(DEFAULT_STATE_BACKUPS, 5);
  fs.rmSync(home, { recursive: true, force: true });
});
