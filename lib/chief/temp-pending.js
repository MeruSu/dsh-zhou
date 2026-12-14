/**
 * The pending-cleanup table for 3.1.0.
 *
 * One JSON file under `<DSH_HOME>/storages/temp-pending.json` names the
 * Sessions that the sweep may archive or remove. Nothing else is looked at:
 * the table is the only source of truth, so a Session stays alive until
 * somebody puts it in the table (or takes it out with `mps_keep`).
 *
 * Every write is read-modify-write followed by a rename, so a crash leaves
 * either the old table or the new one, never half of each. A table that
 * cannot be parsed is treated as empty and reported to the caller — the
 * sweep must keep running even when this file is garbage.
 *
 * @module dsh-zhou/temp-pending
 */

import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withFileLock } from './file-lock.js';
import { requireHome } from './home.js';

/**
 * Reasons a Session can be in the table, weakest first.
 *
 * A stronger reason replaces a weaker one when the same Session is added
 * twice: a subagent stays a subagent even when somebody also declares it
 * temporary, and an explicit `mps_temp` beats the automatic `is-temp`.
 *
 * `position-temp` (3.35.0) is the Temp *position* — a seat, not a preset:
 * binding a Session to the Temp card puts it in the table, unbinding it takes
 * the row back out. It ranks above `preset-temp` because a seat is a narrower
 * statement than "this preset is temp", and below `manual` because `mps_keep`
 * and `mps_temp` are the user's own words and must survive a rebind.
 */
export const PENDING_REASONS = Object.freeze(['is-temp', 'preset-temp', 'position-temp', 'manual', 'subagent']);

function reasonRank(reason) {
  const at = PENDING_REASONS.indexOf(reason);
  return at === -1 ? -1 : at;
}

/** Plugin-facing default location. */
export function pendingPath(home) {
  return join(requireHome(home, 'temp-pending.json'), 'storages', 'temp-pending.json');
}

function cleanEntry(raw) {
  if (raw === null || typeof raw !== 'object') return undefined;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  if (sessionId === '') return undefined;
  const reason = PENDING_REASONS.includes(raw.reason) ? raw.reason : 'is-temp';
  const addedAt = typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) && raw.addedAt > 0
    ? raw.addedAt
    : Date.now();
  const entry = { sessionId, addedAt, reason };
  // An explicit per-entry idle threshold wins over the file-wide `idleHours`.
  if (typeof raw.minutes === 'number' && Number.isFinite(raw.minutes) && raw.minutes > 0) {
    entry.minutes = raw.minutes;
  }
  // 3.9.0: how many sweeps have already failed on this Session. The counter is
  // part of the entry so it survives a restart — an in-memory count would reset
  // and the sweep would retry a doomed Session forever.
  if (Number.isInteger(raw.failures) && raw.failures > 0) {
    entry.failures = raw.failures;
  }
  if (typeof raw.lastFailureAt === 'number' && Number.isFinite(raw.lastFailureAt) && raw.lastFailureAt > 0) {
    entry.lastFailureAt = raw.lastFailureAt;
  }
  return entry;
}

/**
 * Per-table write queue (3.9.2).
 *
 * Read-modify-write is only safe when no other read-modify-write is in flight:
 * two creators firing at the same moment would both read the same table, each
 * add its own row, and the last rename would drop the other's row. Measured
 * before this fix: 50 concurrent `addPending` calls left 44 rows.
 *
 * The queue is per absolute path, so two different homes never wait on each
 * other. Since 3.12.0 the queue is only the in-process part: each write also
 * takes `lib/chief/file-lock.js`, which is what makes two Host processes in one
 * `DSH_HOME` merge instead of overwrite each other (before the lock they simply
 * lost rows — see the 40-round test).
 *
 * @type {Map<string, Promise<unknown>>}
 */
const tableQueues = new Map();

/**
 * Run one read-modify-write on a table with exclusive access within this process.
 * @template T
 * @param {string} file - absolute path of the table.
 * @param {() => Promise<T>} task - the work to run.
 * @returns {Promise<T>} whatever `task` returned.
 */
function withTable(file, task) {
  const previous = tableQueues.get(file) ?? Promise.resolve();
  // 3.12.0 — the process queue alone never helped a second Host in the same
  // DSH_HOME: it had its own `tableQueues` Map. The file lock is the part that
  // crosses processes; the queue in front of it is what keeps this process from
  // spawning a lock wait per concurrent caller. `withFileLock` rethrows its own
  // `E_LOCK_BUSY`/`E_LOCK_UNAVAILABLE`, and nothing here catches: a write that
  // could not happen must reach the caller, not be logged as done (3.6.3).
  const run = () => withFileLock(file, task);
  const result = previous.then(run, run);
  // The stored tail never rejects, so the next caller always gets a chance.
  const tail = result.then(() => undefined, () => undefined);
  tableQueues.set(file, tail);
  // Drop the entry once this table has no queued work. No timer is involved:
  // an idle table costs nothing, which is the point of a Map of promises.
  void tail.then(() => {
    if (tableQueues.get(file) === tail) tableQueues.delete(file);
  });
  return result;
}

/**
 * Collapse duplicate rows for one Session into one (3.9.2).
 *
 * The table is a set keyed by `sessionId`, but a table written by older
 * versions (or by hand) can hold the same id twice. Keeping the strongest
 * reason, the earliest `addedAt` and every failure count is what a fresh
 * `addPending` would have produced anyway — so reading self-heals.
 *
 * @param {Array<object>} entries - cleaned entries in file order.
 * @returns {Array<object>} one entry per `sessionId`, in file order.
 */
function dedupe(entries) {
  const byId = new Map();
  for (const entry of entries) {
    const existing = byId.get(entry.sessionId);
    if (existing === undefined) {
      byId.set(entry.sessionId, { ...entry });
      continue;
    }
    const reason = reasonRank(entry.reason) >= reasonRank(existing.reason) ? entry.reason : existing.reason;
    const merged = {
      ...existing,
      reason,
      addedAt: Math.min(existing.addedAt, entry.addedAt),
    };
    if (entry.minutes !== undefined) merged.minutes = entry.minutes;
    else if (existing.minutes !== undefined) merged.minutes = existing.minutes;
    if (merged.minutes === undefined) delete merged.minutes;
    const failures = Math.max(existing.failures ?? 0, entry.failures ?? 0);
    if (failures > 0) merged.failures = failures;
    else delete merged.failures;
    const lastFailureAt = Math.max(existing.lastFailureAt ?? 0, entry.lastFailureAt ?? 0);
    if (lastFailureAt > 0) merged.lastFailureAt = lastFailureAt;
    else delete merged.lastFailureAt;
    byId.set(entry.sessionId, merged);
  }
  return [...byId.values()];
}

/**
 * Read the table.
 *
 * Never throws: a missing file is an empty table, a broken file is an empty
 * table plus `reason: 'parse'` so the caller can log it. Entries without a
 * usable `sessionId` are dropped, unknown fields are dropped, and duplicate ids
 * collapse into one row (3.9.2).
 *
 * @param {string} file - absolute path of the table.
 * @returns {Promise<{ok:boolean,reason?:string,entries:Array<{sessionId:string,addedAt:number,reason:string}>,error?:string}>} the table.
 */
export async function readPending(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, reason: 'missing', entries: [] };
    return { ok: false, reason: 'read', entries: [], error: String(error?.message ?? error) };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: 'parse', entries: [], error: String(error?.message ?? error) };
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.entries) ? data.entries : [];
  const entries = [];
  for (const raw of list) {
    const entry = cleanEntry(raw);
    if (entry !== undefined) entries.push(entry);
  }
  return { ok: true, reason: 'ok', entries: dedupe(entries) };
}

/**
 * Copy an unreadable table aside before it is replaced. Best effort: the caller
 * carries on even when this fails, because the alternative is refusing to
 * record a Session at all.
 * @param {string} file - absolute path of the table.
 * @returns {Promise<string>} where the copy went.
 */
async function quarantine(file) {
  const target = `${file}.corrupt`;
  await copyFile(file, target);
  return target;
}

/**
 * Write the table through a temporary file and a rename.
 * @param {string} file - absolute path of the table.
 * @param {Array<object>} entries - entries to persist.
 * @returns {Promise<{ok:boolean,error?:string}>} outcome.
 */
export async function writePending(file, entries) {
  // Normalise on the way out, not only on the way in (3.9.2): whatever the
  // caller built, the file holds nothing but clean rows, one per Session, in a
  // stable order — so two writers that produce the same table produce the same
  // bytes, and a diff of the file means something changed.
  const list = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const entry = cleanEntry(raw);
    if (entry !== undefined) list.push(entry);
  }
  list.sort((left, right) => (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0));
  const payload = JSON.stringify({ entries: dedupe(list) }, null, 2);
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, `${payload}\n`, 'utf8');
    await rename(temporary, file);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * Add one Session to the table, idempotently.
 *
 * An existing entry keeps its original `addedAt` — re-running the true
 * creation event must not push the deadline forward — but a stronger reason
 * (`subagent`) replaces a weaker one.
 *
 * @param {string} file - absolute path of the table.
 * @param {{sessionId:string,reason:string,addedAt?:number,minutes?:number}} input - the entry.
 * @returns {Promise<{ok:boolean,added:boolean,reason?:string,entry?:object,error?:string}>} outcome.
 */
export async function addPending(file, input) {
  const entry = cleanEntry({ ...input, addedAt: input.addedAt ?? Date.now() });
  if (entry === undefined) return { ok: false, added: false, reason: 'no-session-id' };
  return withTable(file, async () => {
  const table = await readPending(file);
  if (table.ok !== true) {
    // A file that will not parse is an empty table (a broken table must not stop
    // a Session from being created), but keep the bytes first: whatever was in
    // there is the only record of what the user meant to keep.
    await quarantine(file).catch(() => undefined);
  }
  const entries = table.entries.filter((row) => row.sessionId !== entry.sessionId);
  const existing = table.entries.find((row) => row.sessionId === entry.sessionId);
  const kept = existing === undefined
    ? entry
    : { ...entry, addedAt: existing.addedAt, reason: reasonRank(entry.reason) >= reasonRank(existing.reason) ? entry.reason : existing.reason };
  // A fresh `minutes` is the caller's latest intent, so it wins; without one the
  // earlier threshold (if any) survives.
  if (kept.minutes === undefined && existing !== undefined && existing.minutes !== undefined) kept.minutes = existing.minutes;
  if (kept.minutes === undefined) delete kept.minutes;
  // 3.9.0: a re-add is not a clean slate — the failure count belongs to the
  // Session, not to the intent that put it in the table.
  if (existing !== undefined) {
    if (existing.failures !== undefined) kept.failures = existing.failures;
    if (existing.lastFailureAt !== undefined) kept.lastFailureAt = existing.lastFailureAt;
  }
  entries.push(kept);
  const written = await writePending(file, entries);
  if (!written.ok) return { ok: false, added: false, reason: table.reason, error: written.error };
  return { ok: true, added: existing === undefined || kept.reason !== existing.reason, reason: table.reason, entry: kept };
  });
}

/**
 * Take one Session out of the table.
 *
 * `onlyReason` narrows the removal to a row that was written for that reason
 * (3.35.0). Leaving the Temp position must not take a `manual` or `is-temp`
 * row with it: those came from somebody else's request, and the seat going
 * away says nothing about them. Without `onlyReason` the whole row goes —
 * that is what `mps_keep` wants, and what every older caller passes.
 *
 * @param {string} file - absolute path of the table.
 * @param {string} sessionId - the Session.
 * @param {{onlyReason?: string}} [options] - narrow the removal to one reason.
 * @returns {Promise<{ok:boolean,removed:boolean,listed:boolean,reason?:string,error?:string}>} outcome.
 */
export async function removePending(file, sessionId, { onlyReason } = {}) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (id === '') return { ok: false, removed: false, listed: false, reason: 'no-session-id' };
  const narrow = typeof onlyReason === 'string' && onlyReason !== '' ? onlyReason : null;
  return withTable(file, async () => {
  const table = await readPending(file);
  const row = table.entries.find((entry) => entry.sessionId === id);
  if (row === undefined) return { ok: true, removed: false, listed: false, reason: table.reason };
  // A row written for a different reason stays: `listed: true, removed: false`
  // is exactly "it is in the table, but not why you asked".
  if (narrow !== null && row.reason !== narrow) {
    return { ok: true, removed: false, listed: true, reason: table.reason };
  }
  const written = await writePending(file, table.entries.filter((entry) => entry.sessionId !== id));
  if (!written.ok) return { ok: false, removed: false, listed: true, reason: table.reason, error: written.error };
  return { ok: true, removed: true, listed: true, reason: table.reason };
  });
}

/**
 * Whether one Session is in the table.
 * @param {Array<object>} entries - table entries.
 * @param {string} sessionId - the Session.
 * @returns {boolean} true when listed.
 */
export function isPending(entries, sessionId) {
  return Array.isArray(entries) && entries.some((row) => row?.sessionId === sessionId);
}

/**
 * Count one failed sweep attempt against a Session (3.9.0).
 *
 * The counter lives in the table, not in memory: the sweep runs every few
 * minutes in a process that may restart in between, and a doomed Session must
 * still reach its limit. The entry's other fields are left exactly as they are —
 * a failure is not a new intent, so `addedAt`, `reason` and `minutes` do not move.
 *
 * @param {string} file - absolute path of the table.
 * @param {string} sessionId - the Session that just failed.
 * @param {number} [now] - timestamp to record.
 * @returns {Promise<{ok:boolean,failures:number,listed:boolean,reason?:string,error?:string}>} outcome.
 */
export async function recordPendingFailure(file, sessionId, now = Date.now()) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (id === '') return { ok: false, failures: 0, listed: false, reason: 'no-session-id' };
  return withTable(file, async () => {
  const table = await readPending(file);
  const index = table.entries.findIndex((row) => row.sessionId === id);
  if (index === -1) return { ok: false, failures: 0, listed: false, reason: table.reason ?? 'absent' };
  const entries = table.entries.slice();
  const current = entries[index];
  const failures = (Number.isInteger(current.failures) ? current.failures : 0) + 1;
  entries[index] = { ...current, failures, lastFailureAt: now };
  const written = await writePending(file, entries);
  if (!written.ok) return { ok: false, failures, listed: true, reason: table.reason, error: written.error };
  return { ok: true, failures, listed: true, reason: table.reason };
  });
}
