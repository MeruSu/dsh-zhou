/**
 * The message board's data: read the archive back the way a person reads it.
 *
 * `task-board.js` is the model this copies — same envelope (`ok`, `path`,
 * `mtimeMs`, counts), same "a broken file is a state the UI draws, not an HTTP
 * error" rule, same uncached read. What differs is the shape of the data: a
 * task ledger is one object that is rewritten whole, while the archive is one
 * JSONL file per day that only ever grows. So reading is "walk days backwards
 * until enough, then walk lines backwards", not "parse one array".
 *
 * Newest first, a bounded page by default, and a cursor for the rest. A line
 * that will not parse is COUNTED and skipped, never fatal: one truncated write
 * (a machine losing power mid-append) must not blank the whole day.
 *
 * @module dsh-zhou/chief/message-board
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { dayOf } from './day-files.js';
import { messagesDir } from './message-archive.js';

/** How many records one page carries unless asked otherwise. */
export const DEFAULT_PAGE = 200;

/** The most one page may carry. */
export const MAX_PAGE = 2000;

/** The most lines one day file may contribute to a single page. */
const MAX_LINES_PER_DAY = 50_000;

/**
 * One projected record — what the board shows, not everything the archive keeps.
 *
 * The body is deliberately NOT included: a page of 200 full messages is tens of
 * megabytes over the wire. `chars` says how much there is and `messageId` is
 * enough to fetch that one later.
 *
 * @param {object} record - one archive line.
 * @returns {object} the projected record.
 */
export function project(record) {
  const at = Number.isFinite(record?.at) ? record.at : 0;
  const from = record?.from ?? {};
  const to = record?.to ?? {};
  const delivered = record?.delivered ?? {};
  return {
    messageId: String(record?.messageId ?? ''),
    at,
    fromId: String(from.id ?? ''),
    fromTitle: String(from.title ?? ''),
    toId: String(to.id ?? ''),
    toTitle: String(to.title ?? ''),
    threadId: String(record?.threadId ?? ''),
    taskId: record?.taskId === undefined || record?.taskId === null ? null : String(record.taskId),
    kind: record?.kind === undefined || record?.kind === null ? null : String(record.kind),
    closing: record?.closing === true,
    hop: Number.isFinite(record?.hop) ? record.hop : 0,
    chars: Number.isFinite(record?.chars) ? record.chars : 0,
    bodyFile: record?.bodyFile === undefined || record?.bodyFile === null ? null : String(record.bodyFile),
    deliveredAtHead: delivered.deliveredAtHead === true,
    headReason: delivered.headReason === undefined || delivered.headReason === null ? null : String(delivered.headReason),
  };
}

/**
 * Day files, newest first.
 * @param {string} dir - archive directory.
 * @returns {Array<{name:string, day:number, path:string}>} day files, newest first.
 */
export function listDays(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  const days = [];
  for (const name of names) {
    const day = dayOf(name, 'jsonl');
    if (day === null) continue; // `bodies/` and anything else are not ours
    days.push({ name, day, path: join(dir, name) });
  }
  days.sort((left, right) => right.day - left.day);
  return days;
}

/**
 * Parse one day file into records, newest line first.
 *
 * @param {string} path - day file.
 * @returns {{records:object[], bad:number}} records and the count of unparsable lines.
 */
export function readDay(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { records: [], bad: 0 };
  }
  const lines = text.split('\n');
  const records = [];
  let bad = 0;
  // Backwards: the newest line is the last one, and a page rarely needs the
  // whole file.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (records.length >= MAX_LINES_PER_DAY) break;
    const line = lines[index];
    if (line === '') continue;
    try {
      const record = JSON.parse(line);
      if (record !== null && typeof record === 'object') records.push(record);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { records, bad };
}

/**
 * Filter predicate builder.
 * @param {{sessionId?:string, taskId?:string, threadId?:string, since?:number, until?:number, kind?:string}} filter - filters.
 * @returns {(record:object) => boolean} predicate.
 */
export function matcher(filter) {
  const sessionId = String(filter.sessionId ?? '');
  const taskId = String(filter.taskId ?? '');
  const threadId = String(filter.threadId ?? '');
  const kind = String(filter.kind ?? '');
  const since = Number.isFinite(filter.since) ? filter.since : null;
  const until = Number.isFinite(filter.until) ? filter.until : null;
  return (record) => {
    const at = Number.isFinite(record?.at) ? record.at : 0;
    if (since !== null && at < since) return false;
    if (until !== null && at > until) return false;
    if (sessionId !== '') {
      const from = String(record?.from?.id ?? '');
      const to = String(record?.to?.id ?? '');
      if (from !== sessionId && to !== sessionId) return false;
    }
    if (taskId !== '' && String(record?.taskId ?? '') !== taskId) return false;
    if (threadId !== '' && String(record?.threadId ?? '') !== threadId) return false;
    if (kind !== '' && String(record?.kind ?? '') !== kind) return false;
    return true;
  };
}

/**
 * Read one page of the archive, newest first.
 *
 * @param {object} [options] - read input.
 * @param {string} [options.home] - DSH home (tests pass a temp one).
 * @param {number} [options.limit] - page size; defaults to 200, capped at 2000.
 * @param {number} [options.before] - cursor: only records strictly older than this epoch ms.
 * @param {string} [options.sessionId] - either side of the message.
 * @param {string} [options.taskId] - task the message belongs to.
 * @param {string} [options.threadId] - one conversation.
 * @param {string} [options.kind] - message kind.
 * @param {number} [options.since] - inclusive lower bound.
 * @param {number} [options.until] - inclusive upper bound.
 * @returns {object} the page.
 */
export function describeMessages(options = {}) {
  const dir = messagesDir(options.home);
  const requested = Number.isFinite(options.limit) ? Number(options.limit) : DEFAULT_PAGE;
  const limit = Math.max(1, Math.min(MAX_PAGE, Math.floor(requested)));
  const page = {
    ok: true,
    reason: 'ok',
    path: dir,
    mtimeMs: 0,
    days: 0,
    bytes: 0,
    total: 0,
    bad: 0,
    limit,
    nextBefore: null,
    fromDay: null,
    toDay: null,
    records: [],
  };

  let days;
  try {
    days = listDays(dir);
  } catch (error) {
    return { ...page, ok: false, reason: 'read', error: String(error?.message ?? error) };
  }
  page.days = days.length;
  if (days.length === 0) return { ...page, reason: 'missing' };

  const matches = matcher(options);
  const before = Number.isFinite(options.before) ? options.before : null;
  const picked = [];
  let bad = 0;
  let newest = 0;
  let oldest = 0;

  for (const entry of days) {
    // A day entirely newer than the cursor can be skipped without reading it.
    if (before !== null && entry.day >= before) {
      // `day` is local midnight; a record at 00:00 on that day is >= it, so the
      // whole day is at or after the cursor.
      continue;
    }
    let read;
    try {
      read = readDay(entry.path);
    } catch (error) {
      return { ...page, ok: false, reason: 'read', error: String(error?.message ?? error) };
    }
    bad += read.bad;
    for (const record of read.records) {
      const at = Number.isFinite(record?.at) ? record.at : 0;
      if (before !== null && at >= before) continue;
      if (!matches(record)) continue;
      const projected = project(record);
      picked.push(projected);
      if (newest === 0 || at > newest) newest = at;
      if (oldest === 0 || at < oldest) oldest = at;
      if (picked.length >= limit + 1) break; // one extra tells us there is more
    }
    if (picked.length >= limit + 1) break;
  }

  // Sorting by `at` rather than trusting file order: two Hosts can write to the
  // same day file, and a clock that jumped backwards puts a newer record in an
  // older day.
  picked.sort((left, right) => right.at - left.at || right.messageId.localeCompare(left.messageId));
  const more = picked.length > limit;
  const records = more ? picked.slice(0, limit) : picked;
  page.records = records;
  page.total = records.length;
  page.bad = bad;
  page.mtimeMs = newest;
  page.fromDay = oldest > 0 ? new Date(oldest).toISOString().slice(0, 10) : null;
  page.toDay = newest > 0 ? new Date(newest).toISOString().slice(0, 10) : null;
  page.nextBefore = more ? records[records.length - 1].at : null;
  if (page.nextBefore !== null) {
    // The cursor must be exclusive: a page boundary that repeats one record
    // makes an infinite scroll loop.
    page.nextBeforeExclusive = true;
  }
  try {
    page.bytes = days.reduce((sum, entry) => sum + statSync(entry.path).size, 0);
  } catch {
    page.bytes = 0;
  }
  return page;
}

/**
 * One whole message, body included, for the drawer.
 *
 * @param {string} messageId - message id from a page.
 * @param {{home?:string}} [options] - read input.
 * @returns {{ok:boolean, reason:string, record:object|null, text:string, error?:string}} one record.
 */
export function readMessage(messageId, options = {}) {
  const wanted = String(messageId ?? '');
  const empty = { ok: false, reason: 'missing', record: null, text: '' };
  if (wanted === '') return { ...empty, reason: 'bad-id' };
  const dir = messagesDir(options.home);
  let days;
  try {
    days = listDays(dir);
  } catch (error) {
    return { ...empty, reason: 'read', error: String(error?.message ?? error) };
  }
  for (const entry of days) {
    const read = readDay(entry.path);
    const found = read.records.find((record) => String(record?.messageId ?? '') === wanted);
    if (found === undefined) continue;
    const text = found.bodyFile === null || found.bodyFile === undefined
      ? String(found.text ?? '')
      : readBody(String(found.bodyFile));
    return { ok: true, reason: 'ok', record: project(found), text };
  }
  return empty;
}

/**
 * Read a spilled body beside the day files.
 * @param {string} path - body file.
 * @returns {string} the body, or an empty string when it cannot be read.
 */
function readBody(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
