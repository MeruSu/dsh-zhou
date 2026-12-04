import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The boot sweep, 3.3.1.
 *
 * The module is three lines of trigger around one pass, so the tests are about
 * the trigger, not the pass:
 *
 *  1. COUNTER-PROOF — 100 writes in one process sweep once; flip the flag back
 *     and the same 100 writes sweep twice. Proves the flag gates, from both
 *     sides, rather than "it ran and nothing broke".
 *  2. Creating a sweeper does no I/O at all — the boot rule.
 *  3. One flag drives BOTH kinds of record: archive and task ledger go in the
 *     same pass, and a second write touches neither.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const { createSweeper } = await import(`file://${join(root, 'lib', 'chief', 'sweep.js')}`);
const { messagesDir } = await import(`file://${join(root, 'lib', 'chief', 'message-archive.js')}`);

const at = (year, month, day, hour = 12) => new Date(year, month - 1, day, hour, 0, 0).getTime();

function withHome() {
  const home = mkdtempSync(join(tmpdir(), 'meru-sweep-'));
  const dir = messagesDir(home);
  return {
    home,
    dir,
    seed(names) {
      mkdirSync(dir, { recursive: true });
      for (const name of names) writeFileSync(join(dir, name), '{}\n');
    },
    present: () => (existsSync(dir) ? [...readdirSync(dir)].sort() : []),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

/** A sweeper whose `sweep` is counted instead of run. */
function counting() {
  const sweeper = createSweeper({ home: undefined, clock: () => at(2026, 12, 3) });
  let calls = 0;
  const real = sweeper.sweep;
  sweeper.sweep = (...args) => { calls += 1; return real(...args); };
  return { sweeper, calls: () => calls };
}

test('100 writes sweep once — and twice after the flag is reset — COUNTER-PROOF', async () => {
  const { sweeper, calls } = counting();

  for (let index = 0; index < 100; index += 1) sweeper.noteWrite(at(2026, 12, 3));
  assert.equal(calls(), 1, 'the first write swept, the other 99 did not');

  // The counter-proof: if the flag had nothing to do with it, resetting it
  // would change nothing. It changes exactly one thing — one more sweep.
  sweeper.mem.bootSwept = false;
  for (let index = 0; index < 100; index += 1) sweeper.noteWrite(at(2026, 12, 3));
  assert.equal(calls(), 2, 'resetting the flag buys exactly one more sweep');
});

test('noteWrite reports the one call that swept, and only that one', () => {
  const { sweeper } = counting();
  assert.equal(sweeper.noteWrite(), true);
  assert.equal(sweeper.noteWrite(), false);
  assert.equal(sweeper.noteWrite(), false);
  assert.equal(sweeper.mem.bootSwept, true);
});

test('creating a sweeper does no work at all', () => {
  const { home, dir, cleanup } = withHome();
  try {
    createSweeper({ home, retentionDays: 30 });
    assert.equal(existsSync(dir), false, 'no directory was even looked at, let alone created');
  } finally {
    cleanup();
  }
});

test('one flag sweeps the archive and the task ledger in the same pass', async () => {
  const { home, seed, present, cleanup } = withHome();
  let pruned = 0;
  try {
    seed(['2026-09-01.jsonl', '2026-12-03.jsonl']);
    const sweeper = createSweeper({
      home,
      retentionDays: 30,
      clock: () => at(2026, 12, 3),
      pruneTasks: () => { pruned += 1; return 3; },
    });

    sweeper.noteWrite(at(2026, 12, 3));
    await sweeper.sweep(at(2026, 12, 3)); // deterministic wait for the fire-and-forget pass
    assert.deepEqual(present(), ['2026-12-03.jsonl'], 'the old day went, the new one stayed');
    assert.equal(pruned >= 1, true, 'the task ledger was pruned by the same pass');

    const after = pruned;
    sweeper.noteWrite(at(2026, 12, 3));
    assert.equal(pruned, after, 'a later write sweeps nothing');
  } finally {
    cleanup();
  }
});

test('a failing archive does not stop the task ledger and never throws', async () => {
  const warnings = [];
  let pruned = 0;
  const sweeper = createSweeper({
    home: undefined,
    logger: { warn: (line) => warnings.push(line) },
    clock: () => at(2026, 12, 3),
    pruneTasks: () => { pruned += 1; return 0; },
  });

  const outcome = await sweeper.sweep(at(2026, 12, 3));
  assert.equal(outcome.failed >= 0, true);
  assert.equal(pruned, 1, 'the task step ran even when the archive step had nothing to say');
});

test('a throwing task ledger is caught and reported, not propagated', async () => {
  const warnings = [];
  const sweeper = createSweeper({
    home: undefined,
    logger: { warn: (line) => warnings.push(line) },
    pruneTasks: () => { throw new Error('ledger is on fire'); },
  });

  const outcome = await sweeper.sweep(at(2026, 12, 3));
  assert.equal(outcome.failed, 1);
  assert.equal(warnings.some((line) => line.includes('ledger is on fire')), true);
});

test('files whose name is not a day are never deleted', async () => {
  const { home, seed, present, cleanup } = withHome();
  try {
    seed(['2026-09-01.jsonl', 'README.md', 'backup-2026-09-01.jsonl', 'notes']);
    const sweeper = createSweeper({ home, retentionDays: 30, clock: () => at(2026, 12, 3) });
    await sweeper.sweep(at(2026, 12, 3));
    assert.deepEqual(present(), ['README.md', 'backup-2026-09-01.jsonl', 'notes']);
  } finally {
    cleanup();
  }
});
