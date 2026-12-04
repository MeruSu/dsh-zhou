// The persisted-state write path: when the file on disk knows more records than
// this process does, merge instead of skipping. Skipping was the 1.2.8 defect:
// the guard printed "holds 63 record(s) but this process only knows 62 —
// skipping this save" every sweep for hours, so nothing this Host changed was
// ever saved again (a task moved to `pending` never landed).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeStateSnapshots, stateWeight } from '../../lib/chief/state-store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE = readFileSync(join(ROOT, 'lib', 'chief', 'core.js'), 'utf8');

/** A snapshot shaped like the real one (see state.json version 3). */
function snapshot({ threads = [], tasks = [], roles = [], messages = [] } = {}) {
  return {
    version: 3,
    ledger: { threads, messages, inbound: [] },
    leases: { leases: [] },
    roles: { roles },
    tasks: { tasks },
    attentions: { attentions: [] },
  };
}

const thread = (id, extra = {}) => ({ id, hop: 0, ...extra });
const task = (taskId, status) => ({ taskId, status, owner: 's-1' });

test('a disk-only record is carried over instead of being dropped', () => {
  const mine = snapshot({ threads: [thread('t-a')] });
  const disk = snapshot({ threads: [thread('t-a'), thread('t-b', { hop: 3 })] });
  const merged = mergeStateSnapshots(mine, disk);
  assert.deepEqual(merged.ledger.threads.map((row) => row.id), ['t-a', 't-b']);
  assert.equal(merged.ledger.threads[1].hop, 3, 'the carried record keeps its own fields');
});

test('memory wins when both sides know the same id', () => {
  const mine = snapshot({ tasks: [task('t-1', 'dropped')] });
  const disk = snapshot({ tasks: [task('t-1', 'open'), task('t-2', 'open')] });
  const merged = mergeStateSnapshots(mine, disk);
  assert.equal(merged.tasks.tasks.length, 2);
  assert.equal(merged.tasks.tasks[0].status, 'dropped', 'this process newer intent is kept');
  assert.equal(merged.tasks.tasks[1].taskId, 't-2');
});

test('the merged snapshot is never smaller than the file it merges with', () => {
  const mine = snapshot({ threads: [thread('t-a')] });
  const disk = snapshot({
    threads: [thread('t-a'), thread('t-b'), thread('t-c')],
    tasks: [task('t-1', 'open'), task('t-2', 'open')],
    roles: [{ sessionId: 's-root', role: 'chief' }],
  });
  const before = stateWeight(mine);
  const onDisk = stateWeight(disk);
  assert.ok(before < onDisk, 'the fixture must actually be the shrinking case');
  const merged = mergeStateSnapshots(mine, disk);
  assert.ok(stateWeight(merged) >= onDisk, `merged weight ${stateWeight(merged)} < disk ${onDisk}`);
});

test('2.0.1: legacy permission tables on disk are ignored and never re-emitted', () => {
  // An old state.json may still carry these two tables. The merge must not
  // resurrect them: the plugin has no permission layer any more.
  const mine = snapshot({ threads: [thread('t-a')] });
  const disk = {
    ...snapshot({ threads: [thread('t-a'), thread('t-b')] }),
    elevated: [['s-1', { to: 'danger-full-access', at: 2 }]],
    permissionGrants: [['s-1', { taskId: 't-1', to: 'danger-full-access' }]],
  };
  const merged = mergeStateSnapshots(mine, disk);
  assert.equal(merged.elevated, undefined);
  assert.equal(merged.permissionGrants, undefined);
  assert.deepEqual(merged.ledger.threads.map((row) => row.id), ['t-a', 't-b']);
});

test('a malformed side is passed through rather than exploding', () => {
  const mine = snapshot({ threads: [thread('t-a')] });
  assert.deepEqual(mergeStateSnapshots(mine, null), mine);
  assert.deepEqual(mergeStateSnapshots(null, mine), mine);
  const merged = mergeStateSnapshots(mine, { ledger: 'nonsense' });
  assert.deepEqual(merged.ledger.threads.map((row) => row.id), ['t-a']);
});

test('the save path merges instead of returning early, and says so at most once', () => {
  assert.match(CORE, /mergeStateSnapshots\(payload, disk\.data\)/u, 'core must merge against the file');
  assert.match(CORE, /merged \$\{mergedWeight - memoryWeight\} record\(s\) from state\.json/u, 'the merge is logged');
  assert.match(CORE, /#warnThrottled\(\s*'state-shrink'/u, 'a still-shrinking save is throttled, not repeated every sweep');
  const shrinkBlock = CORE.slice(CORE.indexOf('Rule 3 — never shrink the record set'));
  assert.ok(
    shrinkBlock.includes('mergeStateSnapshots'),
    'the first thing the shrink guard does must be a merge, not a bare return',
  );
});

test('temp names carry the pid, so two Hosts cannot pick the same one', () => {
  const store = readFileSync(join(ROOT, 'lib', 'chief', 'state-store.js'), 'utf8');
  assert.match(store, /const temp = `\$\{file\}\.\$\{process\.pid\}\.\$\{seq\}\.tmp`/u);
  // 3.6.3: the roster save no longer builds its own temp name — it goes through
  // the same atomic writer as `state.json`, which is where the pid lives.
  assert.match(CORE, /writeStateAtomic\(\{ dir, file, payload, seq \}\)/u);
  assert.equal(/const temp = `\$\{file\}\.\$\{process\.pid\}/u.test(CORE), false, 'one writer owns the temp name');
});
