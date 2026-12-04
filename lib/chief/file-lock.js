/**
 * A cross-process file lock for the two ledgers two Hosts share in one DSH_HOME
 * (3.12.0): `agent-roster.json` and `temp-pending.json`.
 *
 * Why a lock file and not an open handle: measured on this machine (Windows 11,
 * Node v22.20.0, 2026-12-04) an **open file can be unlinked and re-created by
 * another process**. Holding a descriptor therefore proves nothing, so the
 * lock is a file whose *contents* name the holder (`pid` + `nonce`), and the
 * only atomic decision point is `rename()`.
 *
 * Measured primitives this module relies on:
 *   - `fs.openSync(p, 'wx')` fails with `EEXIST` when `p` exists — one call
 *     both creates the lock and tells you who has it;
 *   - `process.kill(pid, 0)` returns normally for a live process, throws
 *     `ESRCH` for a dead one and `EPERM` for a live process we do not own;
 *     `0` and negative numbers are process *groups*, not pids, and must never
 *     be passed (measured: `kill(0, 0)` succeeds);
 *   - `renameSync` of an existing file succeeds even while a handle is open, so
 *     it can arbitrate a takeover: exactly one contender wins, the rest get
 *     `ENOENT`.
 *
 * Never delete a lock and then create one: two processes can both do that, and
 * the second delete removes the first one's fresh lock. Takeover is
 * `rename` → `unlink(backup)` → retry `wx`, and nothing else.
 *
 * @module lib/chief/file-lock
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

/** Defaults, in milliseconds. */
export const DEFAULT_WAIT_MS = 3000;
export const DEFAULT_MAX_LOCK_AGE_MS = 30000;
export const DEFAULT_STALE_AFTER_MS = 2000;

const LOCK_SUFFIX = '.lock';

/** @type {AsyncLocalStorage<Set<string>>} */
const holding = new AsyncLocalStorage();

/** Per-lock in-process queue, so two callers in one process never race on `wx`. */
const queues = new Map();

/** Deployment-wide settings, replaced by {@link configureFileLock}. */
let settings = { enabled: true };

/**
 * Apply the `config.fileLock` block. Called once per Host; a test can call it
 * with `{ enabled: false }` to assert the 3.11.0 behaviour byte for byte.
 *
 * @param {{enabled?:boolean, waitMs?:number, maxLockAgeMs?:number, logger?:object}} [next] - settings.
 * @returns {void}
 */
export function configureFileLock(next = {}) {
  settings = next;
}

/**
 * An error a caller can act on: `code` is stable, `details` carries the holder.
 */
export class LockError extends Error {
  /**
   * @param {string} code - `E_LOCK_BUSY` | `E_LOCK_UNAVAILABLE` | `E_LOCK_NESTED`.
   * @param {string} message - what went wrong, in one sentence.
   * @param {object} [details] - holder pid/host/age, or the underlying errno.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LockError';
    this.code = code;
    this.details = details;
  }
}

/** @param {string} target - the protected file. */
export function lockPathFor(target) {
  return `${path.resolve(target)}${LOCK_SUFFIX}`;
}

/**
 * How an errno from `open(..., 'wx')` should be read. Exported so the split
 * between "wait and try again" and "this path cannot hold a lock" is pinned by
 * a test instead of living only in the acquire loop.
 *
 * @param {string} code - the errno.
 * @returns {'exists' | 'contended' | 'unavailable'} the meaning.
 */
export function classifyOpenError(code) {
  if (code === 'EEXIST') return 'exists';
  if (CONTENDED.has(code)) return 'contended';
  return 'unavailable';
}

/**
 * Run `task` while holding the lock for `target`.
 *
 * The lock covers exactly what the caller passes in — for the ledgers that is
 * read → merge → write → fsync → read back, never a whole tool call.
 *
 * @template T
 * @param {string} target - the file being protected (never the lock file).
 * @param {() => Promise<T>} task - the critical section.
 * @param {object} [options] - tuning; all optional.
 * @param {number} [options.waitMs] - how long to wait for a live holder.
 * @param {number} [options.maxLockAgeMs] - age after which a *live* holder is
 *   presumed to be a recycled pid and taken over (with a warning).
 * @param {number} [options.staleAfterMs] - age before an unreadable lock counts
 *   as wreckage (a writer tore the file mid-write).
 * @param {object} [options.logger] - `{ info?, warn? }`.
 * @returns {Promise<T>} whatever `task` returned.
 */
export function withFileLock(target, task, options = {}) {
  const merged = { ...settings, ...options };
  if (merged.enabled === false) return Promise.resolve().then(task);
  const file = path.resolve(target);
  const held = holding.getStore();
  if (held?.has(file) === true) {
    throw new LockError(
      'E_LOCK_NESTED',
      `the lock for ${file} is already held by this call path; nesting would deadlock`,
      { file },
    );
  }
  const next = new Set(held ?? []);
  next.add(file);
  return holding.run(next, () => enqueue(file, () => holdAndRun(file, task, merged)));
}

/** Serialise in-process callers of one lock, then let the file decide. */
function enqueue(file, task) {
  const previous = queues.get(file) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(() => undefined, () => undefined);
  queues.set(file, tail);
  void tail.then(() => {
    if (queues.get(file) === tail) queues.delete(file);
  });
  return result;
}

/**
 * The acquire → run → release loop.
 * @template T
 * @param {string} file - absolute path of the protected file.
 * @param {() => Promise<T>} task - the critical section.
 * @param {object} options - see {@link withFileLock}.
 * @returns {Promise<T>} the task's result.
 */
async function holdAndRun(file, task, options) {
  const waitMs = number(options.waitMs, DEFAULT_WAIT_MS);
  const maxLockAgeMs = number(options.maxLockAgeMs, DEFAULT_MAX_LOCK_AGE_MS);
  const staleAfterMs = number(options.staleAfterMs, DEFAULT_STALE_AFTER_MS);
  const logger = options.logger ?? {};
  const lock = lockPathFor(file);
  // Test seam: `openLock` lets a test feed one specific errno back through the
  // real acquire loop, because a Windows sharing violation cannot be produced
  // on demand. Nothing but the tests passes it.
  const open = typeof options.openLock === 'function' ? options.openLock : create;
  // Test seam 2 (3.20.13): `renameLock` feeds a specific errno back through the
  // takeover arbitration. A Windows `EPERM` on `rename` cannot be produced on
  // demand either. Nothing but the tests passes it.
  const rename = typeof options.renameLock === 'function' ? options.renameLock : fs.renameSync;
  // The table's directory may not exist yet (the first write creates it), and
  // the lock lives beside the table: without this the very first write of a
  // fresh home would fail with ENOENT before it ever touched the table.
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
  } catch (err) {
    throw new LockError(
      'E_LOCK_UNAVAILABLE',
      `cannot create the directory for the lock ${lock}: ${err?.code ?? String(err)} — refusing to write without it`,
      { file, errno: err?.code ?? 'unknown' },
    );
  }
  const started = Date.now();
  let token = '';
  let waited = false;
  let refusals = 0;

  for (;;) {
    const attempt = open(lock);
    if (attempt.ok === true) {
      token = attempt.token;
      break;
    }
    if (attempt.contended !== undefined) {
      // A sharing violation on Windows is what a concurrent rename looks like
      // from here. Retry the same attempt on the same backoff schedule; give up
      // only if it never clears (a genuinely unwritable path behaves the same).
      refusals += 1;
      if (refusals >= CONTENDED_LIMIT || Date.now() - started >= waitMs) {
        throw new LockError(
          'E_LOCK_UNAVAILABLE',
          `cannot create the lock ${lock}: ${attempt.contended} — refusing to write without it`,
          { file, errno: attempt.contended },
        );
      }
      await sleep(backoff(started));
      continue;
    }
    if (attempt.unavailable !== undefined) {
      throw new LockError(
        'E_LOCK_UNAVAILABLE',
        `cannot create the lock ${lock}: ${attempt.unavailable} — refusing to write without it`,
        { file, errno: attempt.unavailable },
      );
    }
    // Someone holds it (or a takeover is racing us). Decide: takeover or wait.
    const holder = readHolder(lock);
    if (holder === null) continue; // released between our EEXIST and this read
    const reason = takeoverReason(holder, lock, { maxLockAgeMs, staleAfterMs });
    if (reason !== '') {
      const taken = takeOver(lock, holder, reason, logger, rename);
      if (taken === true) continue;
      // `EPERM`/`EACCES` out of the arbitration `rename` is the same transient
      // Windows refusal `create()` already learned about (see CONTENDED): the
      // other contender renamed the name out from under us, so this is a lost
      // race, not a dead end. Count it, back off, and retry `wx`; only a path
      // that refuses three times in a row is treated as unusable.
      refusals += 1;
      if (refusals >= CONTENDED_LIMIT || Date.now() - started >= waitMs) {
        throw new LockError(
          'E_LOCK_UNAVAILABLE',
          `cannot take over the stale lock ${lock}: ${taken} — refusing to write without it`,
          { file: lock, errno: taken },
        );
      }
      await sleep(backoff(started));
      continue;
    }
    if (Date.now() - started >= waitMs) {
      throw new LockError(
        'E_LOCK_BUSY',
        `the lock for ${file} is held by pid ${holder.pid} on ${holder.host} `
        + `for ${Date.now() - holder.createdAt} ms and did not free up within ${waitMs} ms`,
        { file, pid: holder.pid, host: holder.host, ageMs: Date.now() - holder.createdAt },
      );
    }
    waited = true;
    await sleep(backoff(started));
  }

  if (waited === true && typeof logger.info === 'function') {
    logger.info(`session-core: waited ${Date.now() - started} ms for the lock on ${file}`);
  }

  try {
    return await task();
  } finally {
    release(lock, token, file, logger);
  }
}

/**
 * Create the lock, write the token, and prove the file still says it is ours.
 *
 * The read-back matters because another process may have taken the lock over
 * (dead-pid takeover) in the microseconds between our `wx` and our write.
 *
 * @param {string} lock - lock file path.
 * @returns {{ok:true, token:string} | {ok:false} | {ok:false, unavailable:string} | {ok:false, contended:string}} result.
 */
function create(lock) {
  const token = randomUUID();
  const body = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    createdAt: Date.now(),
    nonce: token,
  });
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (err) {
    const kind = classifyOpenError(err.code);
    if (kind === 'exists') return { ok: false };
    if (kind === 'contended') return { ok: false, contended: err.code };
    if (UNAVAILABLE.has(err.code)) return { ok: false, unavailable: err.code };
    return { ok: false, unavailable: String(err.code ?? err.message) };
  }
  try {
    fs.writeFileSync(fd, body);
    // Make the bytes durable before anyone may read them: a reader that runs
    // right after a crash must see a complete token or nothing at all.
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const written = readHolder(lock);
  if (written === null || written.nonce !== token || written.pid !== process.pid) return { ok: false };
  return { ok: true, token };
}

/** @type {Set<string>} errno values that mean "this directory cannot hold a lock". */
const UNAVAILABLE = new Set(['EROFS', 'ENOENT', 'ENOSPC', 'EMFILE']);

/**
 * `EPERM` / `EACCES` out of `open(..., 'wx')` are NOT proof the path is
 * unusable: on Windows a sharing violation while another process renames or
 * deletes the same lock surfaces exactly like this. Measured 2026-12-04: two
 * processes racing for one stale lock, the loser's `wx` right after the
 * winner's `rename` threw `EPERM`, and treating it as permanent made one of
 * two racing children exit 1 with `E_LOCK_UNAVAILABLE`.
 *
 * So they are treated as contention: back off and look again, and only give up
 * when the same refusal repeats `CONTENDED_LIMIT` times.
 *
 * @type {Set<string>} errno values that may be a transient sharing violation.
 */
const CONTENDED = new Set(['EPERM', 'EACCES']);
/**
 * Three refusals, not "a few": the backoff schedule is 20 → 200 ms, so three
 * attempts span roughly 0.3 s — far longer than the microseconds a competing
 * `rename` holds the name, and short enough that a genuinely unwritable path
 * still fails in about a third of a second instead of stalling the save.
 */
const CONTENDED_LIMIT = 3;

/**
 * Read the holder, or `null` when the file is gone or unreadable.
 * @param {string} lock - lock file path.
 * @returns {{pid:number, host:string, createdAt:number, nonce:string} | null} holder.
 */
function readHolder(lock) {
  let text;
  try {
    text = fs.readFileSync(lock, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    return {
      pid: Number(parsed?.pid),
      host: String(parsed?.host ?? ''),
      createdAt: Number(parsed?.createdAt),
      nonce: String(parsed?.nonce ?? ''),
    };
  } catch {
    return { pid: Number.NaN, host: '', createdAt: Number.NaN, nonce: '' };
  }
}

/**
 * Why (and whether) the lock may be taken over.
 *
 * `aged` is deliberately not "the holder looks stuck": a live holder is never
 * robbed because it is slow. The 30 s bound exists for **pid recycling** — a
 * dead writer's pid handed to an unrelated process would otherwise read as
 * "the holder is alive" forever.
 *
 * @param {{pid:number, createdAt:number, nonce:string}} holder - parsed holder.
 * @param {string} lock - lock path (for mtime).
 * @param {{maxLockAgeMs:number, staleAfterMs:number}} bounds - thresholds.
 * @returns {''|'dead'|'unparsable'|'aged'} the reason, or `''` to keep waiting.
 */
function takeoverReason(holder, lock, { maxLockAgeMs, staleAfterMs }) {
  const sane = Number.isInteger(holder.pid) && holder.pid > 0 && Number.isFinite(holder.createdAt);
  if (!sane) {
    // A torn write: the previous writer died between `wx` and `fsync`.
    return mtimeAge(lock) >= staleAfterMs ? 'unparsable' : '';
  }
  if (holder.pid === process.pid) return ''; // ours; the in-process queue failed us
  if (!processIsAlive(holder.pid)) return 'dead';
  if (Date.now() - holder.createdAt >= maxLockAgeMs) return 'aged';
  return '';
}

/**
 * Is that pid a live process on this machine?
 *
 * `process.kill(pid, 0)` is the cheapest portable probe; on Windows the errno
 * tells the whole story (`ESRCH` dead, `EPERM` alive but not ours). Pids that
 * are not positive integers are rejected before the call, because `kill(0, 0)`
 * succeeds — the group form would make every lock look alive.
 *
 * @param {number} pid - candidate.
 * @returns {boolean} whether the process exists.
 */
export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Take over a lock we have proven may be taken.
 *
 * Two safe takeovers at once: only one `rename` wins, the loser gets `ENOENT`
 * (or, on Windows, `EPERM`/`EACCES` — see 3.20.13) and simply retries `wx`.
 * Re-reads the holder first, because another
 * contender may already have switched it (leader's rule: never rob the third
 * party in a chain).
 *
 * @param {string} lock - lock path.
 * @param {object} holder - the holder we judged stale.
 * @param {'dead'|'unparsable'|'aged'} reason - why.
 * @param {object} logger - `{ info?, warn? }`.
 * @param {(from:string, to:string)=>void} [rename] - arbitration rename (test seam).
 * @returns {true|string} `true` when the name is free to retry, otherwise the
 *   contended errno, so the caller can count it and give up on a bound.
 */
function takeOver(lock, holder, reason, logger, rename = fs.renameSync) {
  const again = readHolder(lock);
  if (again === null) return true; // already gone; the caller retries `wx`
  if (again.nonce !== holder.nonce) return true; // someone else switched it; retry
  const backup = `${lock}.stale.${randomUUID()}`;
  try {
    // The only arbitration point in this module. Do not replace with unlink+wx.
    rename(lock, backup);
  } catch (err) {
    if (err.code === 'ENOENT') return true; // lost the race; retry `wx`
    // 3.20.13: on Windows the losing `rename` surfaces as EPERM/EACCES, not
    // ENOENT. Treating it as permanent made one of two racing processes exit
    // `E_LOCK_UNAVAILABLE` instead of waiting its turn (measured: 1 fail in 30
    // runs of the test, 1 in 120 with the errno captured). Hand the errno back
    // so the acquire loop can count it against CONTENDED_LIMIT.
    if (CONTENDED.has(err.code)) return String(err.code);
    throw new LockError(
      'E_LOCK_UNAVAILABLE',
      `cannot take over the stale lock ${lock}: ${err.code} — refusing to write without it`,
      { file: lock, errno: err.code },
    );
  }
  if (typeof logger.warn === 'function') {
    const age = Number.isFinite(holder.createdAt) ? `${Date.now() - holder.createdAt} ms` : 'unknown';
    logger.warn(
      `session-core: took over a stale lock on ${lock} `
      + `(reason=${reason} pid=${holder.pid} host=${holder.host} age=${age})`,
    );
  }
  try {
    fs.unlinkSync(backup);
  } catch {
    // A leftover `.stale.*` file is harmless; the next takeover overwrites no
    // lock with it, and nothing reads that name.
  }
  return true;
}

/**
 * Drop the lock, but only if it is still ours.
 *
 * A lock taken over from us must not be deleted: on this platform deleting a
 * live lock is exactly how a second writer slips in.
 *
 * @param {string} lock - lock path.
 * @param {string} token - the nonce written at acquisition.
 * @param {string} file - the protected file, for the log line.
 * @param {object} logger - `{ warn? }`.
 * @returns {{released:boolean, releaseSkipped?:string}} what happened.
 */
function release(lock, token, file, logger) {
  const current = readHolder(lock);
  if (current === null) return { released: false, releaseSkipped: 'missing' };
  if (current.pid !== process.pid || current.nonce !== token) {
    if (typeof logger.warn === 'function') {
      logger.warn(
        `session-core: the lock on ${file} was taken over while held `
        + `(holder pid=${current.pid} host=${current.host}); releaseSkipped: taken-over`,
      );
    }
    return { released: false, releaseSkipped: 'taken-over' };
  }
  try {
    fs.unlinkSync(lock);
    return { released: true };
  } catch (err) {
    return { released: false, releaseSkipped: String(err.code ?? err.message) };
  }
}

/** @param {string} lock - lock path. @returns {number} age of the file in ms. */
function mtimeAge(lock) {
  try {
    return Date.now() - fs.statSync(lock).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** @param {number} started - epoch ms when the wait began. @returns {number} jittered delay. */
function backoff(started) {
  const grown = Math.min(200, 20 * 2 ** Math.floor((Date.now() - started) / 500));
  return Math.max(10, Math.round(grown * (0.5 + Math.random())));
}

/** @param {number} value - candidate. @param {number} fallback - default. @returns {number} value. */
function number(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * @param {number} ms - delay.
 * @returns {Promise<void>} resolves after the delay.
 *
 * The timer is awaited by the caller, so it must NOT be unref'd: with nothing
 * else on the loop Node exits with the caller's promise still pending (a
 * child process doing exactly that exits 13 and the lock looks "never
 * settling"). Keeping it referenced only costs a wake-up we asked for.
 */
function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}
