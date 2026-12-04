/**
 * 3.12.0: the cross-process file lock behind `agent-roster.json` and
 * `temp-pending.json`.
 *
 * Everything here runs against real child processes: the bug being fixed is
 * "two Hosts in one DSH_HOME overwrite each other", which no single-process
 * test can reproduce. The rules under test:
 *
 *   - one holder at a time, across processes;
 *   - a lock left by a dead pid is taken over, with a warning naming pid/age;
 *   - a lock held by a live pid is waited for and then refused (never stolen
 *     for being slow) — the aged bound exists for pid recycling only;
 *   - a torn lock file is taken over only after `staleAfterMs`;
 *   - releasing never deletes a lock that was taken over from us;
 *   - `enabled: false` produces no lock file at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LockError,
  classifyOpenError,
  configureFileLock,
  lockPathFor,
  processIsAlive,
  withFileLock,
} from '../../lib/chief/file-lock.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, '..', '_helpers', 'lock-child.mjs');

/** A fresh directory per test, removed by the OS later. */
function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meru-lock-'));
}

/** A logging stub that keeps the lines a Host would print. */
function recorder() {
  const warns = [];
  const infos = [];
  return { warns, infos, logger: { warn: (line) => warns.push(String(line)), info: (line) => infos.push(String(line)) } };
}

/** Run one lock child and resolve with its exit code. */
function runChild(target, log, holdMs, waitMs = 3000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CHILD, target, log, String(holdMs), String(waitMs)],
      { stdio: 'inherit' },
    );
    child.on('error', reject);
    child.on('exit', (code) => resolve(code));
  });
}

/**
 * When several children race, a failing exit code alone says nothing. This
 * prints the codes and the tail of the shared log (which carries busy <pid>
 * <code> lines) so the next flake explains itself without a debugger.
 */
function explain(codes, log) {
  const tail = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').slice(-8) : ['(no log)'];
  console.error('child exit codes: ' + JSON.stringify(codes) + '\nshared log tail:\n' + tail.join('\n'));
}

/** Parse the shared log into [kind, pid] pairs. */
function events(log) {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [kind, pid] = line.split(' ');
      return { kind, pid };
    });
}

/** A pid that certainly is not running: `process.kill` throws ESRCH. */
const DEAD_PID = 999999;

test('the lock is exclusive, leaves no file behind, and names its holder', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const { logger, warns } = recorder();
  let seen = '';
  const value = await withFileLock(target, async () => {
    seen = fs.readFileSync(lockPathFor(target), 'utf8');
    return 'ran';
  }, { logger });
  assert.equal(value, 'ran');
  const holder = JSON.parse(seen);
  assert.equal(holder.pid, process.pid);
  assert.ok(Number.isFinite(holder.createdAt));
  assert.ok(holder.nonce.length > 10);
  assert.equal(fs.existsSync(lockPathFor(target)), false, 'the lock is released');
  assert.deepEqual(warns, []);
});

test('eight processes take turns: no two critical sections overlap', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const log = path.join(dir, 'log.txt');
  const codes = await Promise.all(Array.from({ length: 8 }, () => runChild(target, log, 30)));
  if (codes.some((code) => code !== 0)) explain(codes, log);
  assert.deepEqual(codes, Array(8).fill(0), 'every child got the lock eventually');
  const list = events(log);
  assert.equal(list.length, 16, '8 enters and 8 leaves');
  for (let i = 0; i < list.length; i += 2) {
    assert.equal(list[i].kind, 'enter');
    assert.equal(list[i + 1].kind, 'leave');
    assert.equal(list[i].pid, list[i + 1].pid, 'each child leaves its own section');
  }
  assert.equal(fs.existsSync(lockPathFor(target)), false);
});

test('a lock left by a dead pid is taken over, with pid and age in the warning', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const lock = lockPathFor(target);
  const createdAt = Date.now() - 5000;
  fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, host: 'ghost', createdAt, nonce: 'dead-nonce' }));
  const { logger, warns } = recorder();
  const value = await withFileLock(target, async () => 'ran', { logger });
  assert.equal(value, 'ran');
  assert.equal(warns.length, 1, 'exactly one takeover warning');
  assert.match(warns[0], /took over a stale lock/u);
  assert.match(warns[0], new RegExp(`reason=dead pid=${DEAD_PID} host=ghost age=\\d+ ms`, 'u'));
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.stale.')), [], 'the backup is cleaned');
});

test('a live holder that looks old is taken over only past maxLockAgeMs', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const lock = lockPathFor(target);
  // A genuinely live pid (a child that sleeps) that is not us.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
  try {
    fs.writeFileSync(lock, JSON.stringify({
      pid: sleeper.pid, host: os.hostname(), createdAt: Date.now() - 30001, nonce: 'old',
    }));
    const { logger, warns } = recorder();
    const value = await withFileLock(target, async () => 'ran', { logger, waitMs: 500 });
    assert.equal(value, 'ran');
    assert.equal(warns.length, 1);
    assert.match(warns[0], new RegExp(`reason=aged pid=${sleeper.pid} `, 'u'));
  } finally {
    sleeper.kill();
  }
});

test('a live holder younger than maxLockAgeMs is waited for, then refused without writing', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const lock = lockPathFor(target);
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
  try {
    fs.writeFileSync(lock, JSON.stringify({
      pid: sleeper.pid, host: os.hostname(), createdAt: Date.now(), nonce: 'live',
    }));
    let ran = false;
    await assert.rejects(
      withFileLock(target, async () => { ran = true; }, { waitMs: 300 }),
      (err) => {
        assert.ok(err instanceof LockError);
        assert.equal(err.code, 'E_LOCK_BUSY');
        assert.equal(err.details.pid, sleeper.pid);
        assert.match(err.message, /held by pid \d+ on /u);
        return true;
      },
    );
    assert.equal(ran, false, 'the critical section never ran');
    assert.equal(fs.readFileSync(lock, 'utf8').includes('live'), true, "someone else's lock is untouched");
  } finally {
    sleeper.kill();
  }
});

test('a torn lock file is taken over only once it is older than staleAfterMs', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const lock = lockPathFor(target);
  fs.writeFileSync(lock, '{"pid":');
  await assert.rejects(
    withFileLock(target, async () => 'ran', { waitMs: 150, staleAfterMs: 2000 }),
    (err) => err.code === 'E_LOCK_BUSY',
  );
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(lock, old, old);
  const { logger, warns } = recorder();
  assert.equal(await withFileLock(target, async () => 'ran', { logger, staleAfterMs: 2000 }), 'ran');
  assert.match(warns[0], /reason=unparsable/u);
});

test('releasing never deletes a lock that was taken over while we held it', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const lock = lockPathFor(target);
  const { logger, warns } = recorder();
  await withFileLock(target, async () => {
    // Another process takes the lock over (dead-pid takeover semantics).
    fs.writeFileSync(lock, JSON.stringify({
      pid: DEAD_PID, host: 'thief', createdAt: Date.now(), nonce: 'thief-nonce',
    }));
  }, { logger });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /releaseSkipped: taken-over/u);
  assert.equal(fs.existsSync(lock), true, "the thief's lock survives our release");
  assert.match(fs.readFileSync(lock, 'utf8'), /thief-nonce/u);
});

test('nesting the same lock is an error, not a hang', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  await assert.rejects(
    withFileLock(target, async () => withFileLock(target, async () => 'inner')),
    (err) => err.code === 'E_LOCK_NESTED',
  );
});

test('enabled:false creates no lock file and still runs the task', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  configureFileLock({ enabled: false });
  try {
    let inside = false;
    const value = await withFileLock(target, async () => {
      inside = !fs.existsSync(lockPathFor(target));
      return 'ran';
    });
    assert.equal(value, 'ran');
    assert.equal(inside, true, 'no lock file existed during the critical section');
    assert.equal(fs.existsSync(lockPathFor(target)), false);
    assert.deepEqual(fs.readdirSync(dir), [], 'the disabled path writes nothing at all');
  } finally {
    configureFileLock({ enabled: true });
  }
});

test('two processes racing for the same stale lock: one takeover, both get through', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const log = path.join(dir, 'log.txt');
  fs.writeFileSync(lockPathFor(target), JSON.stringify({
    pid: DEAD_PID, host: 'ghost', createdAt: Date.now() - 5000, nonce: 'dead-nonce',
  }));
  const codes = await Promise.all([runChild(target, log, 30), runChild(target, log, 30)]);
  if (codes.some((code) => code !== 0)) explain(codes, log);
  assert.deepEqual(codes, [0, 0]);
  const list = events(log);
  assert.deepEqual(list.map((entry) => entry.kind), ['enter', 'leave', 'enter', 'leave']);
  assert.equal(fs.existsSync(lockPathFor(target)), false);
});

test('processIsAlive reads this machine the way the lock assumes', () => {
  assert.equal(processIsAlive(process.pid), true);
  assert.equal(processIsAlive(process.ppid), true);
  assert.equal(processIsAlive(DEAD_PID), false);
  // 0 and negatives are process *groups*; `kill(0, 0)` succeeds on this box and
  // would make every lock look alive, so they are rejected before the probe.
  assert.equal(processIsAlive(0), false);
  assert.equal(processIsAlive(-1), false);
  assert.equal(processIsAlive(1.5), false);
  assert.equal(processIsAlive(Number.NaN), false);
});

/**
 * 3.14.1: the errno split. `EPERM`/`EACCES` on `open(..., 'wx')` are what a
 * concurrent rename looks like on Windows (measured 2026-12-04: two children
 * racing for one stale lock, the loser's `wx` right after the winner's
 * `rename` threw `EPERM`), so they are retried. Everything else that means
 * "this path cannot hold a lock" must fail at once — retrying a certain
 * failure only turns it into a slow failure.
 */
test('3.14.1: sharing violations are retried, permanent ones are not', () => {
  assert.equal(classifyOpenError('EPERM'), 'contended');
  assert.equal(classifyOpenError('EACCES'), 'contended');
  assert.equal(classifyOpenError('EEXIST'), 'exists');
  for (const code of ['EROFS', 'ENOSPC', 'EMFILE', 'ENOENT', 'EIO', 'UNKNOWN']) {
    assert.equal(classifyOpenError(code), 'unavailable', code + ' must not be retried');
  }
});
/**
 * 3.14.1: the three-refusal budget, driven through the real acquire loop by the
 * `openLock` seam. Two refusals then a real success must get through; three
 * refusals must surface as E_LOCK_UNAVAILABLE (never a silent unlocked write).
 */
test('3.14.1: three sharing violations are retried, the fourth gives up', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  let calls = 0;
  const flaky = (lock) => {
    calls += 1;
    if (calls <= 2) return { ok: false, contended: 'EPERM' };
    return (async () => {
      const fs_ = await import('node:fs');
      const fd = fs_.openSync(lock, 'wx');
      fs_.closeSync(fd);
      return { ok: true, token: 'seam' };
    })();
  };
  // `openLock` is sync by contract in the loop; keep it sync and still real.
  const value = await withFileLock(target, async () => 'ran', {
    openLock: (lock) => {
      calls += 1;
      if (calls <= 2) return { ok: false, contended: 'EPERM' };
      const fd = fs.openSync(lock, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: 'h', createdAt: Date.now(), nonce: 'seam' }));
      fs.closeSync(fd);
      return { ok: true, token: 'seam' };
    },
  });
  assert.equal(value, 'ran');
  assert.equal(calls, 3, 'two refusals, then the third attempt is allowed through');
  assert.equal(fs.existsSync(lockPathFor(target)), false);

  const always = scratch();
  const refused = path.join(always, 'ledger.json');
  let attempts = 0;
  await assert.rejects(
    withFileLock(refused, async () => 'never', {
      openLock: () => { attempts += 1; return { ok: false, contended: 'EPERM' } },
    }),
    (err) => err.code === 'E_LOCK_UNAVAILABLE',
  );
  assert.equal(attempts, 3, 'exactly three refusals before giving up');
});

/**
 * 3.20.13: the *other* Windows refusal. 3.14.1 taught `create()` that a losing
 * `open(..., 'wx')` surfaces as `EPERM`, but the takeover `rename` that wins the
 * arbitration was still treated as fatal — measured 1 fail in 30 runs of this
 * file ("two processes racing for the same stale lock"), with the captured
 * errno being `cannot take over the stale lock …: EPERM`.
 *
 * The `renameLock` seam feeds that errno back through the real acquire loop.
 */
test('3.20.13: a rename that loses the arbitration once still gets the lock', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const lock = lockPathFor(target);
  fs.writeFileSync(lock, JSON.stringify({
    pid: DEAD_PID, host: 'ghost', createdAt: Date.now() - 5000, nonce: 'dead-nonce',
  }));
  const { logger, warns } = recorder();
  let renames = 0;
  const value = await withFileLock(target, async () => 'ran', {
    logger,
    renameLock: (from, to) => {
      renames += 1;
      if (renames === 1) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      fs.renameSync(from, to);
    },
  });
  assert.equal(value, 'ran', 'the lost arbitration is retried, not fatal');
  assert.equal(renames, 2, 'the first rename lost, the second took the lock over');
  assert.equal(warns.length, 1, 'the takeover still warns once');
  assert.match(warns[0], /reason=dead/u);
  assert.equal(fs.existsSync(lock), false);
});

test('3.20.13: a rename that always refuses fails after three attempts and names errno and path', async () => {
  const dir = scratch();
  const target = path.join(dir, 'ledger.json');
  const lock = lockPathFor(target);
  fs.writeFileSync(lock, JSON.stringify({
    pid: DEAD_PID, host: 'ghost', createdAt: Date.now() - 5000, nonce: 'dead-nonce',
  }));
  let renames = 0;
  await assert.rejects(
    withFileLock(target, async () => 'never', {
      renameLock: () => {
        renames += 1;
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      },
    }),
    (err) => {
      assert.equal(err.code, 'E_LOCK_UNAVAILABLE');
      assert.match(err.message, /cannot take over the stale lock .*: EPERM — refusing to write without it/u);
      assert.ok(err.message.includes(lockPathFor(target)), 'the message names the lock path');
      return true;
    },
  );
  assert.equal(renames, 3, 'CONTENDED_LIMIT refusals, then a real failure — not an endless spin');
  assert.equal(fs.existsSync(lock), true, 'the stale lock is left alone when we cannot take it over');
});