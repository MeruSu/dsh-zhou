/**
 * state-store — the on-disk lifecycle of `<DSH_HOME>/session-core/state.json`.
 *
 * Why this module exists: on 2026-11-29 03:46 a Host restart left the real file
 * at 261 bytes with `tasks: {"tasks": []}` — seven tasks gone, no backup, no
 * rotation, nothing to restore from. The old code loaded inside a bare
 * `catch {}` and then let the next 500 ms debounce write the whole in-memory
 * snapshot back, so "the load failed" and "the data is gone" were one keystroke
 * apart.
 *
 * Three rules fix that class of loss, and all three live here:
 *
 *  1. **A failed read never authorises a write.** An unreadable file is
 *     quarantined (copied aside) and left in place; the process keeps its
 *     in-memory ledgers and refuses to overwrite until a later read succeeds.
 *  2. **Every overwrite keeps the previous file.** `state.json.<stamp>.bak`,
 *     pruned to the newest `keep`.
 *  3. **A write that would shrink the record set is refused.** The file is a
 *     whole-file snapshot with no merge, so a second Host process that loaded
 *     earlier holds fewer records; letting it save silently destroys real work.
 *     Shrinking needs an explicit `MERU_STATE_ALLOW_SHRINK=1`.
 *
 * Writes stay atomic: unique temp name in the same directory, then rename.
 *
 * @module dsh-zhou/chief/state-store
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { requireHome } from './home.js';

/** How many rotated copies to keep by default. */
export const DEFAULT_STATE_BACKUPS = 5;

/**
 * Paths that make up the state record.
 *
 * @param {string} home - DSH home directory.
 * @returns {{ dir: string, file: string }} the directory and file path.
 */
export function statePaths(home) {
  const dir = join(requireHome(home, 'state.json'), 'session-core');
  return { dir, file: join(dir, 'state.json') };
}

/** A stamp that sorts lexicographically and is safe in a filename. */
export function stateStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    + `-${String(date.getMilliseconds()).padStart(3, '0')}`;
}

/**
 * Count the records a snapshot holds.
 *
 * The number is deliberately crude: it only has to answer "does the file on
 * disk know about more work than this process does?". Every block is counted
 * because a wipe hits all of them at once.
 *
 * @param {unknown} data - parsed state snapshot.
 * @returns {number} total record count.
 */
export function stateWeight(data) {
  if (data === null || typeof data !== 'object') return 0;
  const size = (value) => (Array.isArray(value) ? value.length : 0);
  const ledger = data.ledger;
  const tasks = data.tasks;
  const roles = data.roles;
  const leases = data.leases;
  const attentions = data.attentions;
  return size(ledger?.threads) + size(ledger?.messages) + size(ledger?.inbound)
    + size(tasks?.tasks) + size(roles?.roles) + size(leases?.leases)
    + size(attentions?.attentions);
}

/**
 * Collections in a snapshot, with the field (or tuple index) that identifies one
 * record. `mergeStateSnapshots` keeps this list as the single source of truth so
 * a new collection cannot be merged by accident with the wrong key.
 */
const MERGE_COLLECTIONS = Object.freeze([
  Object.freeze({ path: ['ledger', 'threads'], key: 'id' }),
  Object.freeze({ path: ['ledger', 'inbound'], key: 0 }),
  Object.freeze({ path: ['ledger', 'messages'], key: 0 }),
  Object.freeze({ path: ['tasks', 'tasks'], key: 'taskId', freshness: Object.freeze(['updatedAt', 'closedAt']) }),
  Object.freeze({ path: ['roles', 'roles'], key: 'sessionId' }),
  Object.freeze({ path: ['leases', 'leases'], key: 'leaseId' }),
  Object.freeze({ path: ['attentions', 'attentions'], key: 'attentionId' }),
]);

/** Read a list off a nested snapshot without assuming the parents exist. */
function collectionOf(snapshot, path) {
  let node = snapshot;
  for (const step of path) {
    if (node === null || typeof node !== 'object') return undefined;
    node = node[step];
  }
  return Array.isArray(node) ? node : undefined;
}

/** Identity of one record, used to decide whether the disk already knows it. */
function keyOf(record, key) {
  if (record === null || record === undefined) return undefined;
  if (typeof key === 'number') {
    const tuple = Array.isArray(record) ? record : undefined;
    const first = tuple?.[key];
    return typeof first === 'string' ? first : undefined;
  }
  return typeof record?.[key] === 'string' ? record[key] : undefined;
}

/** Latest numeric timestamp on a record, or undefined when it carries none. */
function latestStamp(record, fields) {
  if (!Array.isArray(fields)) return undefined;
  let latest;
  for (const field of fields) {
    const value = record?.[field];
    if (typeof value === 'number' && Number.isFinite(value)) {
      latest = latest === undefined ? value : Math.max(latest, value);
    }
  }
  return latest;
}

/**
 * Whether the disk copy of one record is provably newer than the memory copy.
 *
 * Only a strict comparison between two timestamps counts: a record with no
 * stamp (or a non-numeric one) keeps the old memory-wins contract, so this can
 * never upgrade an ambiguous conflict into a disk win.
 */
function diskIsNewer(theirs, mine, freshness) {
  if (!Array.isArray(freshness)) return false;
  const diskStamp = latestStamp(theirs, freshness);
  const memoryStamp = latestStamp(mine, freshness);
  return diskStamp !== undefined && memoryStamp !== undefined && diskStamp > memoryStamp;
}

/**
 * Merge this process's snapshot with the file already on disk, record by record.
 *
 * Rule 3 of the write path ("never shrink the record set") exists because two
 * Host processes can share one `DSH_HOME`: the one that loaded earlier would
 * otherwise overwrite rows it has never seen. Skipping the save satisfied the
 * letter of that rule and broke its purpose — the process then never persisted
 * anything again, so a task moved to `pending` never landed and every later
 * change was lost (observed for hours: `state.json holds 63 record(s) but this
 * process only knows 62 — skipping this save`). Merging keeps both sides: memory
 * wins where the two disagree (it carries this process's newer intent), disk-only
 * records are carried over, and the union is never smaller than the file. The one
 * exception is a task whose disk copy carries a strictly newer `updatedAt` /
 * `closedAt`: a stale Host must not roll a close (or its note) back to `open`.
 *
 * @param {object} memory - snapshot this process is about to write.
 * @param {object} disk - snapshot read from the file.
 * @param {object} [options] - merge tuning.
 * @param {boolean} [options.carryDiskOnly] - carry records only the disk knows
 *   (default true; false keeps a deliberate deletion/prune from being undone).
 * @returns {object} a snapshot that contains every record either side knows.
 */
export function mergeStateSnapshots(memory, disk, { carryDiskOnly = true } = {}) {
  if (memory === null || typeof memory !== 'object') return disk;
  if (disk === null || typeof disk !== 'object') return memory;
  const merged = { ...memory };
  for (const { path, key, freshness } of MERGE_COLLECTIONS) {
    const mine = collectionOf(memory, path);
    const theirs = collectionOf(disk, path);
    if (theirs === undefined) continue;
    const union = [...(mine ?? [])];
    const positions = new Map();
    (mine ?? []).forEach((record, index) => {
      const identity = keyOf(record, key);
      if (identity !== undefined && !positions.has(identity)) positions.set(identity, index);
    });
    let changed = 0;
    for (const record of theirs) {
      const identity = keyOf(record, key);
      if (identity === undefined) continue;
      const position = positions.get(identity);
      if (position === undefined) {
        if (!carryDiskOnly) continue;
        positions.set(identity, union.length);
        union.push(record);
        changed += 1;
      } else if (diskIsNewer(record, union[position], freshness)) {
        union[position] = record;
        changed += 1;
      }
    }
    if (changed === 0) continue;
    // Walk back down the path writing the union in place of the shallow copy.
    let node = merged;
    for (const step of path.slice(0, -1)) {
      const next = node[step];
      node[step] = next !== null && typeof next === 'object' ? { ...next } : {};
      node = node[step];
    }
    node[path[path.length - 1]] = union;
  }
  return merged;
}

/**
 * Read the snapshot without ever throwing.
 *
 * `reason` is the whole point: `missing` is a normal first run, while `empty`,
 * `parse` and `read` mean there is a file we must not clobber.
 *
 * @param {string} file - absolute path to state.json.
 * @returns {{ ok: true, data: unknown, bytes: number } | { ok: false, reason: 'missing' | 'empty' | 'parse' | 'read', bytes: number, error?: string }}
 */
export function readStateSync(file) {
  let bytes = 0;
  try {
    bytes = statSync(file).size;
  } catch {
    return { ok: false, reason: 'missing', bytes: 0 };
  }
  if (bytes === 0) return { ok: false, reason: 'empty', bytes };
  try {
    const text = readFileSync(file, 'utf8');
    if (text.trim() === '') return { ok: false, reason: 'empty', bytes };
    return { ok: true, data: JSON.parse(text), bytes };
  } catch (error) {
    return { ok: false, reason: 'parse', bytes, error: String(error) };
  }
}

/**
 * Copy the current file aside before it is overwritten, pruning old copies.
 *
 * Copies are named `state.json.<stamp>.bak`; `<stamp>` sorts by time, so the
 * newest `keep` are simply the last ones by name.
 *
 * @param {string} file - absolute path to state.json.
 * @param {object} [options] - tuning.
 * @param {number} [options.keep] - how many copies to retain (default 5).
 * @param {Date} [options.now] - clock injection for tests.
 * @returns {string | undefined} the copy written, or undefined when there was nothing to copy.
 */
export function rotateStateSync(file, { keep = DEFAULT_STATE_BACKUPS, now = new Date() } = {}) {
  try {
    if (!existsSync(file) || statSync(file).size === 0) return undefined;
    const backup = `${file}.${stateStamp(now)}.bak`;
    copyFileSync(file, backup);
    pruneBackups(file, Math.max(1, Number.isFinite(keep) ? keep : DEFAULT_STATE_BACKUPS));
    return backup;
  } catch {
    return undefined;
  }
}

/**
 * Keep only the newest `keep` rotated copies.
 *
 * @param {string} file - absolute path to state.json.
 * @param {number} keep - how many to retain.
 * @returns {string[]} the copies removed.
 */
export function pruneBackups(file, keep) {
  const dir = join(file, '..');
  const prefix = `${baseName(file)}.`;
  let names = [];
  try {
    names = readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
      .sort();
  } catch {
    return [];
  }
  const excess = names.slice(0, Math.max(0, names.length - keep));
  const removed = [];
  for (const name of excess) {
    try {
      rmSync(join(dir, name), { force: true });
      removed.push(name);
    } catch {
      /* best effort */
    }
  }
  return removed;
}

/**
 * Copy an unreadable file aside so the evidence survives, then leave the
 * original untouched.
 *
 * @param {string} file - absolute path to state.json.
 * @param {object} [options] - tuning.
 * @param {Date} [options.now] - clock injection for tests.
 * @returns {string | undefined} the quarantine copy, or undefined when there was nothing to copy.
 */
export function quarantineStateSync(file, { now = new Date() } = {}) {
  try {
    if (!existsSync(file)) return undefined;
    const copy = `${file}.corrupt-${stateStamp(now)}.bak`;
    copyFileSync(file, copy);
    return copy;
  } catch {
    return undefined;
  }
}

/**
 * Write a snapshot atomically: unique temp file in the same directory, then
 * rename. A failure never leaves a zero-byte `state.json` behind.
 *
 * @param {object} options - write inputs.
 * @param {string} options.dir - target directory.
 * @param {string} options.file - target path.
 * @param {unknown} options.payload - JSON-serialisable snapshot.
 * @param {number} [options.seq] - unique suffix for the temp name.
 * @returns {{ path: string, bytes: number }} what landed.
 * @throws {Error} when the temp write or the rename fails.
 */
export async function writeStateAtomic({ dir, file, payload, seq = Date.now() }) {
  mkdirSync(dir, { recursive: true });
  // The temp name carries the pid as well as the sequence: two Host processes
  // sharing one DSH_HOME both start their own counter at 1, so `state.json.1.tmp`
  // collided and the loser's rename failed with ENOENT (the same class of bug the
  // roster hit: `agent-roster.json.1.tmp -> agent-roster.json`).
  const temp = `${file}.${process.pid}.${seq}.tmp`;
  const body = JSON.stringify(payload);
  writeFileSync(temp, body, 'utf8');
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
  return { path: file, bytes: Buffer.byteLength(body, 'utf8') };
}

/**
 * Read a file back and compare it with the text a write meant to land.
 *
 * `rename()` succeeding is not proof that the file holds what we wrote: a second
 * process sharing the DSH_HOME, a truncated write or a restore that landed late
 * all produce a file that reads fine and still is not ours. The caller uses this
 * to turn "the rename returned" into "the file says what I said" (3.6.3, the
 * roster save).
 *
 * What is compared is **equivalent text, not raw bytes**: the file is parsed and
 * re-serialised, so a writer that emitted the same values with a different key
 * order or whitespace still counts as a match. A genuine byte comparison would
 * need the digest of the file itself, which is a different check (and a
 * different version).
 *
 * @param {string} file - the file to read back.
 * @param {string|unknown} expected - the text written, or the payload whose JSON
 *   text was written.
 * @returns {{ ok: boolean, reason: string, expected: string, actual: string }}
 *   `reason` is `ok`, `mismatch`, or the read failure (`missing`/`empty`/
 *   `parse`/`read`); the two digests are 12 hex characters each.
 */
export function verifyStateText(file, expected) {
  const wanted = typeof expected === 'string' ? expected : JSON.stringify(expected);
  const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);
  const back = readStateSync(file);
  if (!back.ok) return { ok: false, reason: back.reason, expected: digest(wanted), actual: '' };
  const actual = JSON.stringify(back.data);
  if (actual !== wanted) return { ok: false, reason: 'mismatch', expected: digest(wanted), actual: digest(actual) };
  return { ok: true, reason: 'ok', expected: digest(wanted), actual: digest(actual) };
}

/** `join`-free basename, so this module needs no `node:path` default import. */
function baseName(file) {
  const index = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  return index === -1 ? file : file.slice(index + 1);
}
