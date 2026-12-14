/**
 * The one bridge from the position subsystem to the pending-cleanup table.
 *
 * Binding a Session to the Temp seat (`TEMP_CARD_ID`) is the second way a
 * Session can become temporary, next to the `temp` agent preset; the sweep in
 * `lib/chief/temp-archive.js` reads exactly one thing — the table at
 * `<DSH_HOME>/storages/temp-pending.json` — so the seat has to write there.
 *
 * Why an event and not a sweep of its own: the table is also the place a user
 * takes a Session *out* of (`mps_keep`), and that removal has to stick. A
 * poller that re-derived the table from `bindings.json` would put every
 * kept-but-still-temp Session straight back in on its next pass, and the user
 * would watch the same Session get archived anyway. So membership changes only
 * at the moment the seat changes: not-temp → temp enters, temp → not-temp
 * leaves, and a Session that is already temp stays untouched (a second bind
 * must not reset `minutes` or the failure counter, which is how a Session that
 * keeps failing to archive would otherwise never be given up on).
 *
 * `mps_keep` therefore needs no cooperation from this file: once the row is
 * gone, nothing here is scheduled to look for it again, and only a fresh
 * not-temp → temp transition can ever re-add it.
 *
 * @module dsh-zhou/position/temp-sync
 */

import { addPending, readPending, removePending } from '../chief/temp-pending.js';

/** The reason this subsystem writes into the table. */
export const POSITION_TEMP_REASON = 'position-temp';

/** The card id of the Temp seat (see `BUILTIN_CARDS` in `./cards.js`). */
export const TEMP_POSITION_ID = 'temp';

/**
 * Whether a position id names the Temp seat.
 * @param {unknown} positionId - a card id, `null`, or junk.
 * @returns {boolean} true for the Temp seat.
 */
export function isTempPosition(positionId) {
  return typeof positionId === 'string' && positionId.trim() === TEMP_POSITION_ID;
}

/**
 * Which table edge one binding change stands for.
 *
 * `undefined` and `null` both mean "no seat", so a Session that was never bound
 * counts as not-temp and its first bind enters the table; anything that is not
 * a string is treated the same way rather than trusted.
 *
 * @param {{previous?: unknown, current?: unknown}} change - the binding change.
 * @returns {'enter'|'leave'|null} the edge, or null when the seat did not cross.
 */
export function tempActionOf(change) {
  const was = isTempPosition(change?.previous);
  const now = isTempPosition(change?.current);
  if (!was && now) return 'enter';
  if (was && !now) return 'leave';
  return null;
}

/**
 * Put a Session in the table because it just took the Temp seat.
 *
 * A row of any reason is left exactly as it is: `manual` and `is-temp` are
 * stronger than a seat, and re-adding would throw away their `minutes` and
 * failure count. This is also what keeps a double bind idempotent — the second
 * one finds the row and returns without writing the file at all.
 *
 * @param {string} file - absolute path of the pending table.
 * @param {string} sessionId - the Session that took the seat.
 * @returns {Promise<{ok:boolean,added:boolean,reason?:string,error?:string}>} outcome.
 */
export async function enterPositionTemp(file, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (id === '') return { ok: false, added: false, reason: 'no-session-id' };
  const listed = await isListed(file, id);
  if (listed) return { ok: true, added: false, reason: 'already-listed' };
  return addPending(file, { sessionId: id, reason: POSITION_TEMP_REASON });
}

/**
 * Take the Temp-seat row back out because the Session just left the seat.
 *
 * Only a `position-temp` row moves: a `manual`/`is-temp` row for the same
 * Session was somebody else's request and survives the unbind.
 *
 * @param {string} file - absolute path of the pending table.
 * @param {string} sessionId - the Session that left the seat.
 * @returns {Promise<{ok:boolean,removed:boolean,listed:boolean,reason?:string,error?:string}>} outcome.
 */
export async function leavePositionTemp(file, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (id === '') return { ok: false, removed: false, listed: false, reason: 'no-session-id' };
  return removePending(file, id, { onlyReason: POSITION_TEMP_REASON });
}

async function isListed(file, sessionId) {
  const table = await readPending(file);
  return table.entries.some((entry) => entry.sessionId === sessionId);
}

/**
 * Apply one binding change to the table.
 *
 * Never throws by design of its callers — a refused table only means the seat
 * and the cleanup list disagree, not that the binding failed — but the error is
 * returned rather than swallowed so the caller can warn with a real message.
 *
 * @param {string} file - absolute path of the pending table.
 * @param {{sessionId?: string, previous?: unknown, current?: unknown}} change - what `bindOf` did.
 * @returns {Promise<{action: 'enter'|'leave'|null, ok: boolean, [key: string]: unknown}>} outcome.
 */
export async function syncPositionTemp(file, change) {
  const action = tempActionOf(change);
  const sessionId = typeof change?.sessionId === 'string' ? change.sessionId : '';
  if (action === null) return { action, ok: true, reason: 'no-temp-edge' };
  try {
    const outcome = action === 'enter'
      ? await enterPositionTemp(file, sessionId)
      : await leavePositionTemp(file, sessionId);
    return { action, ...outcome };
  } catch (error) {
    return { action, ok: false, error: error?.message ?? String(error) };
  }
}
