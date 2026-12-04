/**
 * Merging the roster on disk into the roster in memory.
 *
 * Until 3.9.2 every save wrote the in-memory table wholesale. With one Host
 * process that is fine; with two processes sharing a `DSH_HOME` (the desktop
 * app plus a CLI, or two profiles) the slower one holds a stale table and its
 * next save silently deletes rows the faster one added, and reverts fields the
 * faster one edited. The "never shrink" guard in `core.js` only catches a
 * snapshot that is *shorter*; a snapshot with the same row count but different
 * content slipped through and was exactly the case that lost data.
 *
 * The rule here is deliberately simple and asymmetric:
 *
 *   1. a row only on disk is adopted — this process never deletes rows, so a
 *      row it does not know is another process's knowledge;
 *   2. a field this process changed since the last successful save (its *dirty*
 *      field) wins over the disk copy — that is the caller's decision;
 *   3. every other field defers to the disk, because the disk is what the other
 *      process wrote most recently and our copy of it is only a replica;
 *   4. an empty disk value never overwrites a non-empty memory value (an empty
 *      string is "not set", not "cleared" — clearing goes through the dirty
 *      path, which is a real decision);
 *   5. a field where both sides carry a different non-empty value is counted as
 *      a conflict — the disk still wins (rule 3), but the save says so.
 *
 * @module dsh-session-core/roster-merge
 */

import { MAX_DESCRIPTION_CHARS, MAX_DOMAIN_CHARS } from './roster.js';

/** The row fields merged field by field; `sessionId` is the key, never merged. */
export const ROSTER_FIELDS = Object.freeze([
  'preset',
  'domain',
  'description',
  'state',
  'lastInvokedAt',
  'lastActivityAt',
  'addedAt',
  'addedBy',
  'createdBy',
  'parentSession',
  'forkedFrom',
]);

/** The set of legal row states (mirrors `roster.js`). */
const STATES = new Set(['active', 'archived', 'unknown']);

/**
 * Coerce a value into a trimmed, bounded string (mirrors `roster.js`).
 * @param {unknown} value - candidate.
 * @param {number} max - maximum length.
 * @returns {string} the normalized string.
 */
function text(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/**
 * Whether a value counts as "set" for merge purposes.
 * An empty string and a zero/NaN timestamp are "not set".
 * @param {unknown} value - a row field.
 * @returns {boolean} true when the field carries a value.
 */
export function isSet(value) {
  if (typeof value === 'string') return value !== '';
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Turn one raw row from the file into a table row.
 * @param {unknown} raw - decoded JSON entry.
 * @returns {object|null} the row, or `null` when it has no usable id.
 */
export function normalizeRow(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const sessionId = text(/** @type {any} */ (raw).sessionId, 512);
  if (sessionId === '') return null;
  const value = /** @type {any} */ (raw);
  return {
    sessionId,
    preset: text(value.preset, 64) || 'unknown',
    domain: text(value.domain, MAX_DOMAIN_CHARS),
    description: text(value.description, MAX_DESCRIPTION_CHARS),
    state: STATES.has(value.state) ? value.state : 'active',
    lastInvokedAt: Number.isFinite(value.lastInvokedAt) ? value.lastInvokedAt : 0,
    lastActivityAt: Number.isFinite(value.lastActivityAt) ? value.lastActivityAt : 0,
    addedAt: Number.isFinite(value.addedAt) ? value.addedAt : 0,
    addedBy: text(value.addedBy, 200),
    createdBy: text(value.createdBy, 200),
    parentSession: text(value.parentSession, 200),
    forkedFrom: text(value.forkedFrom, 200),
  };
}

/**
 * Merge the rows found on disk into the in-memory table.
 *
 * `memory` is mutated in place (rows adopted from the disk are inserted, fields
 * the disk owns are copied in). The counts let the save trace say what it did.
 *
 * @param {object} input - merge inputs.
 * @param {Map<string, object>} input.memory - the live table, keyed by sessionId.
 * @param {unknown} input.diskEntries - `entries` array read from the file.
 * @param {Map<string, Set<string>>} [input.dirty] - fields changed since the last successful save.
 * @returns {{adopted: number, updated: number, conflicts: number}} what the merge changed.
 */
export function mergeRoster({ memory, diskEntries, dirty = new Map() }) {
  /** @type {Map<string, object>} */
  const disk = new Map();
  for (const raw of Array.isArray(diskEntries) ? diskEntries : []) {
    const row = normalizeRow(raw);
    if (row === null || disk.has(row.sessionId)) continue;
    disk.set(row.sessionId, row);
  }
  let adopted = 0;
  let updated = 0;
  let conflicts = 0;
  for (const [id, row] of disk) {
    if (memory.has(id)) continue;
    memory.set(id, row);
    adopted += 1;
  }
  for (const [id, row] of memory) {
    const other = disk.get(id);
    if (other === undefined) continue;
    const mine = dirty.get(id);
    let changed = false;
    for (const field of ROSTER_FIELDS) {
      if (mine !== undefined && mine.has(field)) continue;
      const fromDisk = other[field];
      if (!isSet(fromDisk)) continue;
      if (row[field] === fromDisk) continue;
      if (isSet(row[field])) conflicts += 1;
      row[field] = fromDisk;
      changed = true;
    }
    if (changed) updated += 1;
  }
  return { adopted, updated, conflicts };
}
