/**
 * Day files: one directory, one file per day, whole files deleted once they
 * age out.
 *
 * Two readers share this: the delivery archive (`session-core/messages/`) and
 * the temp-archive log (`storages/temp-auto-archive/`). Both are append-only
 * and both only ever grow at the tail, so "delete the whole day" is both
 * cheaper and safer than "read everything, filter, rewrite" — a rewrite that
 * dies halfway loses the day it was rewriting, while `unlink` either happened
 * or did not.
 *
 * The one rule that must never bend: **only files named `YYYY-MM-DD.<ext>` are
 * ever deleted.** Age is read from the NAME, never from `mtime` (a backup or a
 * copy rewrites `mtime`) and never from content. Anything else in the
 * directory is left alone, forever. A stray file dropped in next year must not
 * be able to make this module eat it.
 *
 * @module dsh-zhou/chief/day-files
 */

import { mkdir, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/** Milliseconds in one day. */
export const DAY = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` — the only file stem this module will touch. */
const STEM = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Local calendar day of a timestamp, as `YYYY-MM-DD`.
 *
 * Local, not UTC: a day file must match the day the owner experienced. Someone
 * in UTC+8 writing at 23:30 belongs to that date, not the next one.
 *
 * @param {number} now - epoch milliseconds.
 * @returns {string} the date stem.
 */
export function dayStem(now) {
  const at = new Date(now);
  const year = String(at.getFullYear()).padStart(4, '0');
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Today's file inside `dir`.
 * @param {string} dir - the directory holding day files.
 * @param {string} extension - file extension without the dot, e.g. `jsonl`.
 * @param {number} [now] - epoch milliseconds; defaults to the wall clock.
 * @returns {string} absolute-ish path of today's file.
 */
export function dayPath(dir, extension, now = Date.now()) {
  return join(dir, `${dayStem(now)}.${extension}`);
}

/**
 * Parse the day out of a file name.
 * @param {string} name - a bare file name.
 * @param {string} extension - expected extension without the dot.
 * @returns {number|null} epoch ms of local midnight for that day, or null when
 *   the name is not exactly `YYYY-MM-DD.<extension>` (or names an impossible
 *   date such as `2026-02-30`).
 */
export function dayOf(name, extension) {
  if (typeof name !== 'string') return null;
  const suffix = `.${extension}`;
  if (!name.endsWith(suffix)) return null;
  const stem = name.slice(0, -suffix.length);
  if (!STEM.test(stem)) return null;
  const [year, month, day] = stem.split('-').map(Number);
  const at = new Date(year, month - 1, day);
  // Reject roll-overs: `new Date(2026, 1, 30)` silently becomes March 2.
  if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day) return null;
  return at.getTime();
}

/**
 * Write one line to today's file, creating the directory on the way.
 * @param {string} dir - directory holding day files.
 * @param {string} extension - file extension without the dot.
 * @param {string} line - one line WITHOUT the trailing newline.
 * @param {{now?: number, appendFile?: Function}} [options] - `appendFile` is for tests.
 * @returns {Promise<string>} the path written.
 */
export async function appendDayLine(dir, extension, line, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const append = typeof options.appendFile === 'function' ? options.appendFile : undefined;
  const path = dayPath(dir, extension, now);
  await mkdir(dir, { recursive: true });
  if (append !== undefined) await append(path, `${line}\n`);
  else {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(path, `${line}\n`, 'utf8');
  }
  return path;
}

/**
 * Delete every day file older than the retention window.
 *
 * A file is expired when the LOCAL MIDNIGHT of its name is strictly before
 * `now - retentionDays * DAY`. Whole days only, on purpose: the point of one
 * file per day is that a day is either here or gone.
 *
 * Never throws on a missing directory (a fresh home has none) and never
 * throws because one file refused to delete — that file is reported instead.
 *
 * @param {string} dir - directory holding day files.
 * @param {string} extension - file extension without the dot.
 * @param {{now?: number, retentionDays?: number, unlinkFile?: Function, listDir?: Function}} [options]
 * @returns {Promise<{deleted:string[], kept:number, cutoff:number, failed:Array<{name:string, error:string}>}>}
 */
export async function pruneDays(dir, extension, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const retentionDays = Number.isFinite(options.retentionDays) ? options.retentionDays : 30;
  const cutoff = now - retentionDays * DAY;
  const result = { deleted: [], kept: 0, cutoff, failed: [] };

  const list = typeof options.listDir === 'function' ? options.listDir : readdir;
  let names
  try {
    names = await list(dir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return result;
    throw error;
  }

  for (const name of names) {
    const day = dayOf(name, extension);
    if (day === null) continue; // not ours — never touch it
    if (day >= cutoff) {
      result.kept += 1;
      continue;
    }
    const path = join(dir, name);
    try {
      if (typeof options.unlinkFile === 'function') await options.unlinkFile(path);
      else await unlink(path);
      result.deleted.push(name);
    } catch (error) {
      if (error?.code === 'ENOENT') continue; // somebody else got there first
      result.failed.push({ name, error: String(error?.message ?? error) });
    }
  }

  return result;
}
