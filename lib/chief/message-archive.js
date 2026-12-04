/**
 * The delivery archive: what one Session said to another, kept for people.
 *
 * Not the same thing as `ThreadLedger` (`core.js`), which keeps the newest
 * messages in memory so `to: "latest"` and thread inference have something to
 * look at. That one is capped and volatile; this one is on disk and is meant to
 * be read months later by a human asking "who told whom what".
 *
 * Three rules, in order of importance:
 *
 *  1. **A write failure must never fail a delivery.** The caller records AFTER
 *     the receipt exists, and every path here is wrapped: the worst case is a
 *     missing archive line, never a missing message.
 *  2. **Append only.** One JSONL file per local day; nothing is rewritten in
 *     place. The only deletion is a whole expired day file.
 *  3. **No body limit.** The archive keeps the whole message. A body over
 *     `INLINE_LIMIT` characters is moved to its own file beside the day files
 *     and referenced by `bodyFile`, so a single JSONL line never becomes a
 *     multi-megabyte line that a reader has to hold in one piece.
 *
 * Where: `<DSH_HOME>/session-core/messages/YYYY-MM-DD.jsonl`, bodies in
 * `<DSH_HOME>/session-core/messages/bodies/<messageId>.txt`.
 *
 * @module dsh-zhou/chief/message-archive
 */

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { DAY, dayPath, pruneDays } from './day-files.js';

/** Above this many characters a body becomes its own file. */
export const INLINE_LIMIT = 1_000_000;

/** How long one archive entry is remembered for the "one warn a minute" rule. */
const WARN_INTERVAL_MS = 60_000;

/**
 * Directory holding the archive for one DSH home.
 * @param {string} [home] - DSH home; defaults to `DSH_HOME` or `~/.dsh`.
 * @returns {string} absolute directory.
 */
export function messagesDir(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'session-core', 'messages');
}

/**
 * Pull the fields the archive keeps out of a delivery.
 *
 * Only what a person reading the record needs. No envelope text (it is
 * rebuildable), no payload object (attachments become a count), no spool path
 * beyond the one already stored.
 *
 * @param {object} input - one delivery.
 * @returns {object} the record, ready to be serialized.
 */
export function buildRecord(input) {
  const at = Number.isFinite(input.at) ? input.at : Date.now();
  const body = typeof input.message === 'string' ? input.message : '';
  const sender = input.sender ?? {};
  const target = input.target ?? {};
  const delivery = input.delivery ?? {};
  return {
    messageId: String(input.messageId ?? ''),
    at,
    atIso: new Date(at).toISOString(),
    from: {
      id: String(sender.id ?? ''),
      title: String(sender.title ?? ''),
    },
    to: {
      id: String(target.sessionId ?? ''),
      title: String(target.title ?? ''),
    },
    threadId: String(input.threadId ?? ''),
    taskId: input.taskId === undefined || input.taskId === null ? null : String(input.taskId),
    kind: input.kind === undefined ? null : String(input.kind),
    closing: input.closing === true,
    hop: Number.isFinite(input.hop) ? input.hop : 0,
    chars: body.length,
    text: body,
    truncated: false,
    bodyFile: null,
    delivered: {
      injected: String(delivery.injected ?? 'unknown'),
      deliveredAtHead: delivery.deliveredAtHead === true,
      headReason: delivery.headReason === undefined || delivery.headReason === null
        ? null
        : String(delivery.headReason),
      repeats: Number.isFinite(delivery.repeats) ? delivery.repeats : 0,
    },
  };
}

/**
 * Serialize one record to a single JSONL line, spilling a huge body to disk.
 *
 * @param {object} record - from `buildRecord`.
 * @param {string} dir - archive directory.
 * @returns {{line:string, bodyFile:string|null}} the line and the spilled body path.
 */
export function serializeRecord(record, dir) {
  if (record.text.length <= INLINE_LIMIT) {
    return { line: JSON.stringify(record), bodyFile: null };
  }
  const bodies = join(dir, 'bodies');
  mkdirSync(bodies, { recursive: true });
  const stem = record.messageId !== ''
    ? record.messageId.replace(/[^A-Za-z0-9_-]/g, '')
    : createHash('sha256').update(record.text).digest('hex').slice(0, 16);
  const bodyFile = join(bodies, `${stem}.txt`);
  writeFileSync(bodyFile, record.text, 'utf8');
  const inline = { ...record, text: '', bodyFile };
  return { line: JSON.stringify(inline), bodyFile };
}

/**
 * Append one delivery to today's archive.
 *
 * **Never throws.** A caller is finishing a delivery; there is nothing useful
 * it could do with a failure here, and turning one into an exception would
 * break the one rule that matters. Failures are reported back so the caller can
 * throttle its logging.
 *
 * @param {object} input - one delivery (see `buildRecord`).
 * @param {{home?:string, now?:number, sink?:{warn:Function}}} [options]
 * @returns {{ok:boolean, path:string|null, bytes:number, code?:string}}
 */
export function recordDelivery(input, options = {}) {
  const dir = messagesDir(options.home);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  try {
    const record = buildRecord(input);
    const { line } = serializeRecord(record, dir);
    const path = dayPath(dir, 'jsonl', now);
    mkdirSync(dir, { recursive: true });
    appendFileSync(path, `${line}\n`, 'utf8');
    return { ok: true, path, bytes: Buffer.byteLength(line, 'utf8') };
  } catch (error) {
    const code = error?.code === undefined ? 'write-failed' : String(error.code);
    // Even the reporting path is inside its own guard: this function's contract
    // is "never throws", and a logger is the one thing here we do not own.
    try {
      options.sink?.warn?.(`message-archive: could not record ${String(input?.messageId ?? '?')} (${code})`);
    } catch {
      // Nothing left to say it to.
    }
    return { ok: false, path: null, bytes: 0, code };
  }
}

/**
 * A once-a-minute warning gate for a failing sink.
 *
 * Disk-full is the realistic failure, and it fails on EVERY delivery. One line
 * a minute says "still broken" without turning a full disk into a log flood.
 *
 * @param {{warn:Function}} sink - where warnings go.
 * @param {() => number} [clock] - epoch ms.
 * @returns {(text:string) => boolean} report(text) → true when it was printed.
 */
export function throttleWarnings(sink, clock = Date.now) {
  let last = 0;
  let broken = false;
  return (text) => {
    const now = clock();
    if (broken && now - last < WARN_INTERVAL_MS) return false;
    last = now;
    broken = true;
    // A logger that throws must not turn a bookkeeping failure into a delivery
    // failure — this is called from `deliver()`, after the message is already
    // on its way.
    try {
      sink?.warn?.(text);
    } catch {
      // Nowhere left to report this; the delivery still succeeded.
    }
    return true;
  };
}

/**
 * Delete archive days past the retention window.
 * @param {{home?:string, now?:number, retentionDays?:number}} [options]
 * @returns {Promise<{deleted:string[], kept:number, failed:object[]}>}
 */
export async function pruneMessages(options = {}) {
  const dir = messagesDir(options.home);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const retentionDays = Number.isFinite(options.retentionDays) ? options.retentionDays : 30;
  const outcome = await pruneDays(dir, 'jsonl', { now, retentionDays });
  return { deleted: outcome.deleted, kept: outcome.kept, failed: outcome.failed };
}

export { DAY };
