/**
 * The persistent agent roster.
 *
 * `mps_list` used to be a live view of whatever Sessions the Host happened to
 * be able to enumerate: it dropped a Session the moment it went cold or archived,
 * and it never carried a stable name you could address. This ledger fixes that by
 * keeping a small, durable table of the agents the lead actually works with.
 *
 * Rows are upserted automatically on the four lead-side entry points
 * (`mps_send`, `mps_task` create/assign, `mps_new`, `mps_set_info`) — never
 * by hand, and never as a side effect of the core's own receipts. A row keeps a
 * unique `name` so `mps_send {to: "..."}` can address an agent by name, and it
 * keeps the `sessionId` as the single source of truth so a rename never breaks a
 * task's `assignee` link.
 *
 * The ledger is pure (clock + reject injected, no Host imports) so it can be
 * unit-tested on its own; `core.js` owns the file IO, sharing the same
 * persist/load discipline as the task ledger.
 *
 * @module dsh-session-core/roster
 */

import { join } from 'node:path';
import { requireHome } from './home.js';

/** Longest agent name kept (a display/address handle, not a title dump). */
export const MAX_NAME_CHARS = 80;
/** Longest free-text description kept. */
export const MAX_DESCRIPTION_CHARS = 500;
/** Longest free-text domain kept. */
export const MAX_DOMAIN_CHARS = 120;
/** Longest `positions` value kept — ONE seat for now, not a list. */
export const MAX_POSITIONS_CHARS = 64;
/** Longest sessionId accepted. */
const MAX_SESSION_ID_CHARS = 512;

/** The set of legal row states. */
const STATES = new Set(['active', 'archived', 'unknown']);

/**
 * Copy a row deeply enough that callers cannot mutate the ledger through it.
 * @param {object} entry - stored row.
 * @returns {object} a detached copy.
 */
function copyRow(entry) {
  return { ...entry };
}

/**
 * Where the roster lives inside a DSH home.
 * @param {string} home - the Harness home directory.
 * @returns {string} the absolute roster file path.
 */
export function rosterPath(home) {
  return join(requireHome(home, 'agent-roster.json'), 'storages', 'agent-roster.json');
}

/**
 * Coerce a value into a trimmed, bounded string.
 * @param {unknown} value - candidate.
 * @param {number} max - maximum length.
 * @returns {string} the normalized string ('' when not a non-empty string).
 */
function text(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/**
 * A durable roster of addressable agents.
 */
export class RosterLedger {
  /**
   * @param {object} [options] - construction options.
   * @param {() => number} [options.clock] - epoch-millisecond clock (tests).
   * @param {(code: string, message: string, details?: object) => never} [options.reject] - failure raiser.
   */
  constructor({ clock, reject } = {}) {
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.reject = typeof reject === 'function'
      ? reject
      : (code, message, details) => {
        const error = new Error(message);
        error.code = code;
        error.details = details;
        throw error;
      };
    /** @type {Map<string, object>} sessionId → row. */
    this.entries = new Map();
    /** @type {number} version of the one-time `createdBy` backfill already applied. */
    this.createdByBackfillVersion = 0;
    /** @type {number} version of the one-time `forkedFrom` backfill already applied. */
    this.branchBackfillVersion = 0;
    /** @type {number} version of the one-time `name` retirement already applied. */
    this.identityRetiredVersion = 0;
  }

  /**
   * One-time migration for rosters written before `createdBy` was populated.
   *
   * Every enrolled seat was spawned by the rooted chief, so an empty `createdBy`
   * on a row that is not the chief itself means "the chief created it". Rows are
   * mutated in memory only; the caller persists through the normal save path so
   * the running Host never writes a table it does not hold.
   *
   * @param {string} mainBrainId - the chief that spawned those seats.
   * @returns {number} how many rows were filled (0 once the migration ran).
   */
  backfillCreatedBy(mainBrainId) {
    if (this.createdByBackfillVersion >= 1) return 0;
    const root = text(mainBrainId, 200);
    if (root === '') return 0;
    let filled = 0;
    for (const entry of this.entries.values()) {
      if (entry.sessionId === root) continue;
      if (text(entry.createdBy, 200) !== '') continue;
      entry.createdBy = root;
      filled += 1;
    }
    this.createdByBackfillVersion = 1;
    return filled;
  }

  /**
   * One-time migration for rows written before branch lineage was recorded.
   *
   * `forkedFrom` is what makes `mps_expand` visible to a branch: a native fork
   * created before 1.2.7 has no row field carrying it, so every historical fork
   * looked like a plain Session. The parent id is a fact the hand-off sidecar
   * already holds; this only copies it onto rows that have no value, never
   * overwrites one, and never invents a parent for an unknown child.
   *
   * @param {Map<string, string>|object} parents - child id → parent id.
   * @returns {{filled: number, skipped: number, failed: number, list: Array<{sessionId: string, parentId: string}>}}
   *   what the migration did; `list` is the filled pairs, for the caller to report.
   */
  backfillForkedFrom(parents) {
    const summary = { filled: 0, skipped: 0, failed: 0, list: [] };
    if (this.branchBackfillVersion >= 1) return summary;
    const pairs = parents instanceof Map ? [...parents.entries()] : Object.entries(parents ?? {});
    for (const [childRaw, parentRaw] of pairs) {
      const child = text(childRaw, MAX_SESSION_ID_CHARS);
      const parent = text(parentRaw, 200);
      if (child === '' || parent === '' || child === parent) continue;
      const entry = this.entries.get(child);
      if (entry === undefined) {
        summary.failed += 1;
        continue;
      }
      if (text(entry.forkedFrom, 200) !== '') {
        summary.skipped += 1;
        continue;
      }
      entry.forkedFrom = parent;
      summary.filled += 1;
      summary.list.push({ sessionId: child, parentId: parent });
    }
    this.branchBackfillVersion = 1;
    return summary;
  }

  /** @param {string} sessionId - Session id. @returns {boolean} whether a row exists. */
  has(sessionId) {
    return this.entries.has(sessionId);
  }

  /** @param {string} sessionId - Session id. @returns {object|undefined} the row. */
  get(sessionId) {
    return this.entries.get(sessionId);
  }

  /**
   * One-time retirement of the roster's own identity fields (`name`, `title`).
   *
   * A Session has exactly one name now: its title. The roster used to keep a
   * second, independently edited name, so a rename in the UI left `mps_list`
   * showing the old one (2026-11-30). The field is removed from every row and a
   * marker stops the migration from running again; rows keep everything else.
   *
   * @returns {{ name: number, title: number }} rows that still carried each field.
   */
  retireIdentity() {
    if (this.identityRetiredVersion >= 1) return { name: 0, title: 0 };
    let name = 0;
    let title = 0;
    for (const entry of this.entries.values()) {
      if (Object.prototype.hasOwnProperty.call(entry, 'name')) {
        delete entry.name;
        name += 1;
      }
      if (Object.prototype.hasOwnProperty.call(entry, 'title')) {
        delete entry.title;
        title += 1;
      }
    }
    this.identityRetiredVersion = 1;
    return { name, title };
  }

  /**
   * Insert or update one agent.
   *
   * A brand-new row starts with the fields it was given. An update rewrites
   * only the fields it was given, so a plain "touch" (invoked)
   * never clobbers a domain or description a human set.
   *
   * @param {object} input - row fields.
   * @returns {object} the stored row (a copy).
   */
  upsert(input = {}) {
    const sessionId = text(input.sessionId, MAX_SESSION_ID_CHARS);
    if (sessionId === '') this.reject('roster_session_required', 'roster: sessionId is required', {});
    const now = this.clock();
    const existing = this.entries.get(sessionId);

    if (existing === undefined) {
      const entry = {
        sessionId,
        preset: text(input.preset, 64) || 'unknown',
        domain: text(input.domain, MAX_DOMAIN_CHARS),
        description: text(input.description, MAX_DESCRIPTION_CHARS),
        positions: text(input.positions, MAX_POSITIONS_CHARS),
        state: STATES.has(input.state) ? input.state : 'active',
        lastInvokedAt: Number.isFinite(input.lastInvokedAt) ? input.lastInvokedAt : 0,
        lastActivityAt: Number.isFinite(input.lastActivityAt) ? input.lastActivityAt : 0,
        addedAt: Number.isFinite(input.addedAt) ? input.addedAt : now,
        addedBy: text(input.addedBy, 200),
        createdBy: text(input.createdBy, 200),
        parentSession: text(input.parentSession, 200),
        forkedFrom: text(input.forkedFrom, 200),
      };
      this.entries.set(sessionId, entry);
      return copyRow(entry);
    }

    if (typeof input.preset === 'string' && input.preset !== '') existing.preset = text(input.preset, 64);
    if (typeof input.domain === 'string') existing.domain = text(input.domain, MAX_DOMAIN_CHARS);
    if (typeof input.description === 'string') existing.description = text(input.description, MAX_DESCRIPTION_CHARS);
    if (typeof input.positions === 'string') existing.positions = text(input.positions, MAX_POSITIONS_CHARS);
    if (STATES.has(input.state)) existing.state = input.state;
    if (Number.isFinite(input.lastInvokedAt) && input.lastInvokedAt > existing.lastInvokedAt) existing.lastInvokedAt = input.lastInvokedAt;
    if (Number.isFinite(input.lastActivityAt) && input.lastActivityAt > existing.lastActivityAt) existing.lastActivityAt = input.lastActivityAt;
    if (typeof input.addedBy === 'string' && input.addedBy !== '') existing.addedBy = text(input.addedBy, 200);
    if (typeof input.createdBy === 'string' && input.createdBy !== '') existing.createdBy = text(input.createdBy, 200);
    if (typeof input.parentSession === 'string' && input.parentSession !== '') existing.parentSession = text(input.parentSession, 200);
    if (typeof input.forkedFrom === 'string' && input.forkedFrom !== '') existing.forkedFrom = text(input.forkedFrom, 200);
    return copyRow(existing);
  }

  /**
   * Mark a row archived (kept for audit, dropped from the default view).
   * @param {string} sessionId - Session id.
   * @returns {object|undefined} the updated row.
   */
  archive(sessionId) {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return undefined;
    entry.state = 'archived';
    return copyRow(entry);
  }

  /**
   * List rows: active-only by default, newest invocation first.
   * @param {object} [options] - listing options.
   * @param {boolean} [options.includeArchived] - include archived/unknown rows.
   * @param {string} [options.query] - case-insensitive filter over the row text.
   * @returns {{total: number, shown: number, entries: object[]}} the listing.
   */
  list({ includeArchived = false, query = '' } = {}) {
    const needle = text(query, 200).toLowerCase();
    const all = [...this.entries.values()];
    const filtered = all.filter((entry) => {
      if (!includeArchived && entry.state !== 'active') return false;
      if (needle === '') return true;
      return [entry.sessionId, entry.preset, entry.domain, entry.description, entry.state]
        .join('\n')
        .toLowerCase()
        .includes(needle);
    });
    filtered.sort((a, b) => {
      const aActive = a.state === 'active' ? 1 : 0;
      const bActive = b.state === 'active' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      if (b.lastInvokedAt !== a.lastInvokedAt) return b.lastInvokedAt - a.lastInvokedAt;
      return b.addedAt - a.addedAt;
    });
    return { total: all.length, shown: filtered.length, entries: filtered.map(copyRow) };
  }

  /** @returns {{version: number, entries: object[]}} a serializable snapshot. */
  toJSON() {
    return {
      version: 1,
      createdByBackfillVersion: this.createdByBackfillVersion,
      branchBackfillVersion: this.branchBackfillVersion,
      identityRetiredVersion: this.identityRetiredVersion,
      entries: [...this.entries.values()].map(copyRow),
    };
  }

  /**
   * Rebuild from a snapshot, dropping malformed rows. A duplicate name or
   * duplicate sessionId in the file keeps the first occurrence rather than
   * aborting the whole load.
   * @param {unknown} data - the persisted snapshot (or a bare array).
   * @returns {void}
   */
  /**
   * Load rows from a decoded snapshot.
   *
   * 2.3.0 removed the temporary reporting proxy: a row written by an older
   * version may still carry `leaderTemp`. It is dropped on load, never thrown
   * on — the rest of the row is still valid, and the hierarchy falls back to
   * `createdBy` (the branch parent), which is where it belonged anyway.
   *
   * @param {object|object[]} data - decoded roster file.
   * @returns {number} how many rows carried a legacy `leaderTemp` field.
   */
  restore(data) {
    this.entries.clear();
    const marker = Number(data?.createdByBackfillVersion);
    this.createdByBackfillVersion = Number.isFinite(marker) && marker >= 1 ? 1 : 0;
    const branchMarker = Number(data?.branchBackfillVersion);
    this.branchBackfillVersion = Number.isFinite(branchMarker) && branchMarker >= 1 ? 1 : 0;
    const identityMarker = Number(data?.identityRetiredVersion);
    this.identityRetiredVersion = Number.isFinite(identityMarker) && identityMarker >= 1 ? 1 : 0;
    const list = Array.isArray(data?.entries) ? data.entries : Array.isArray(data) ? data : [];
    let droppedProxies = 0;
    for (const raw of list) {
      if (raw === null || typeof raw !== 'object') continue;
      const sessionId = text(raw.sessionId, MAX_SESSION_ID_CHARS);
      if (sessionId === '' || this.entries.has(sessionId)) continue;
      const row = {
        sessionId,
        preset: text(raw.preset, 64) || 'unknown',
        domain: text(raw.domain, MAX_DOMAIN_CHARS),
        description: text(raw.description, MAX_DESCRIPTION_CHARS),
        positions: text(raw.positions, MAX_POSITIONS_CHARS),
        state: STATES.has(raw.state) ? raw.state : 'active',
        lastInvokedAt: Number.isFinite(raw.lastInvokedAt) ? raw.lastInvokedAt : 0,
        lastActivityAt: Number.isFinite(raw.lastActivityAt) ? raw.lastActivityAt : 0,
        addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : 0,
        addedBy: text(raw.addedBy, 200),
        createdBy: text(raw.createdBy, 200),
        parentSession: text(raw.parentSession, 200),
        forkedFrom: text(raw.forkedFrom, 200),
      };
      if (raw.leaderTemp !== undefined && raw.leaderTemp !== null) droppedProxies += 1;
      // Legacy identity fields stay on the restored row until retireIdentity()
      // removes them, so the migration still has something to count.
      if (typeof raw.name === 'string') row.name = text(raw.name, MAX_NAME_CHARS);
      if (typeof raw.title === 'string') row.title = text(raw.title, 200);
      this.entries.set(sessionId, row);
    }
    return droppedProxies;
  }
}
