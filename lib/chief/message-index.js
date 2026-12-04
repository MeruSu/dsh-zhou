/**
 * Where did this happen, and who did it (3.16.0)?
 *
 * `mps_find` used to answer only inside task cards and threads. The question it
 * now has to answer is "who did this, and when" — across every Session's ledger,
 * including subagents, because the work usually happened in one of them.
 *
 * Cost is the whole design here. On this machine the sessions directory holds
 * ~162 ledgers / 234 MB compressed (81 MB of plain text for the biggest one
 * alone), so a naive "read everything" scan would freeze the turn it runs in.
 * Four rules keep it honest:
 *
 *   1. **Tail-first.** A ledger's last frame carries its newest timestamp. If
 *      that is older than `since`, the whole file is skipped after one tiny
 *      decompress — the counter `stats.decompressCalls` proves it.
 *   2. **One frame at a time.** Frames are decompressed one by one and dropped
 *      as soon as their events are read, so peak memory follows the largest
 *      frame (a few KB), not the largest ledger.
 *   3. **A budget.** `budgetMs` / `budgetBytes` stop the scan where it is, and
 *      the caller learns why (`stopReason: 'bytes' | 'time' | 'hits'`).
 *   4. **Tell the truth about coverage.** `scanned` counts session files, the
 *      ones skipped, the bytes actually decompressed; `found` counts every hit
 *      while `hits` only carries `limit` of them — "not returned" and "not
 *      scanned" are different sentences, and the receipt says both.
 *   5. **Never hold the event loop (3.20.2).** Reading a ledger is `readFile`
 *      from `fs/promises`, and the scan yields to the event loop between
 *      ledgers, so a long `mps_find` cannot sit on the Host thread for the
 *      whole 20 s budget. Decompression inside one frame stays synchronous —
 *      a frame is a few KB, and making it async would cost more than it saves.
 *      The yield count is reported as `stats.yields`, which is what proves the
 *      rule in a test instead of a comment.
 *
 * Frame-level pruning inside a scanned file is deliberately NOT done: a frame's
 * timestamp only exists after decompression, which is the cost being saved.
 * The tail check is the only pruning that pays for itself.
 */
import { readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

/** Default look-back: a week. Widened or narrowed with `since` / `until`. */
export const DEFAULT_WINDOW_DAYS = 7;

/** Hits returned by default. `found` still reports everything that matched. */
export const DEFAULT_LIMIT = 20;

/** A ledger bigger than this is skipped and reported, never read. */
export const MAX_LEDGER_BYTES = 64 * 1024 * 1024;

/** Default total budget for one call. */
export const DEFAULT_BUDGET_MS = 20_000;

/** Default budget in decompressed bytes: 512 MB. */
export const DEFAULT_BUDGET_BYTES = 512 * 1024 * 1024;

/** The stop reasons a caller can be handed back. */
export const STOP_REASONS = Object.freeze(['bytes', 'time', 'hits', 'aborted']);

/** Yield to the event loop between ledgers, so a scan cannot own the thread. */
const yieldToEventLoop = () => new Promise((resolve) => { setImmediate(resolve); });

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const LEDGER_NAME = 'session.v4.jsonl.zstd';
const SNIPPET_CHARS = 160;

/**
 * Every ledger under `home/sessions`, paired with the Session id in its path.
 *
 * Directory names are `<slug>/<sessionId>/session.v4.jsonl.zstd`; a file that
 * does not sit in such a directory is reported and skipped rather than guessed
 * at, because a wrong Session id would make a hit point at the wrong person.
 * @param {string} home - the DSH home.
 * @returns {{files: Array<{sessionId: string, path: string, bytes: number}>, unreadable: number}}
 */
export function listLedgers(home) {
  const root = join(home, 'sessions');
  const files = [];
  let unreadable = 0;
  let slugs;
  try {
    slugs = readdirSync(root, { withFileTypes: true });
  } catch {
    return { files, unreadable };
  }
  for (const slug of slugs) {
    if (slug.isDirectory() !== true) continue;
    let sessions;
    try {
      sessions = readdirSync(join(root, slug.name), { withFileTypes: true });
    } catch {
      unreadable += 1;
      continue;
    }
    for (const session of sessions) {
      if (session.isDirectory() !== true) continue;
      const path = join(root, slug.name, session.name, LEDGER_NAME);
      let size;
      try {
        size = statSync(path).size;
      } catch {
        continue;
      }
      files.push({ sessionId: session.name, path, bytes: size });
    }
  }
  return { files, unreadable };
}

/** Frame boundaries of a ledger buffer: each entry starts at a magic number. */
function frameStarts(buf) {
  const starts = [];
  let at = 0;
  for (;;) {
    const index = buf.indexOf(MAGIC, at);
    if (index < 0) break;
    starts.push(index);
    at = index + MAGIC.length;
  }
  return starts;
}

/** Just the pieces of a content block that a hit needs. */
function textOfBlocks(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** A short window around the first match, on one line. */
function snippetOf(text, index) {
  const flat = text.replace(/\s+/gu, ' ').trim();
  if (index < 0) return flat.slice(0, SNIPPET_CHARS);
  const flatIndex = flat.indexOf(text.slice(index, index + 20).replace(/\s+/gu, ' ').trim());
  const at = flatIndex < 0 ? 0 : flatIndex;
  const from = Math.max(0, at - 60);
  return `${from > 0 ? '…' : ''}${flat.slice(from, from + SNIPPET_CHARS)}${flat.length > from + SNIPPET_CHARS ? '…' : ''}`;
}

/**
 * Search every ledger for a phrase, in message bodies or in tool calls.
 *
 * The returned `stats` object is created per call — never module level — so two
 * concurrent scans cannot mix their counters, which is what the reverse test
 * (a skipped file must not be decompressed) asserts on.
 * @param {object} options - the search.
 * @param {string} options.home - DSH home, for `sessions/`.
 * @param {(sessionId: string) => object} options.describe - session metadata.
 * @param {string} options.question - what to look for (case-insensitive).
 * @param {'text'|'actions'|'both'} options.mode - what to search.
 * @param {number} [options.since] - epoch ms, inclusive.
 * @param {number} [options.until] - epoch ms, inclusive.
 * @param {number} [options.limit] - hits returned, default 20.
 * @param {number} [options.budgetMs] - default 20 s.
 * @param {number} [options.budgetBytes] - default 512 MB decompressed.
 * @param {(chunk: Buffer) => Buffer} [options.decompress] - injectable for tests.
 * @param {() => number} [options.now] - injectable clock.
 * @param {AbortSignal} [options.signal] - stops the scan between ledgers (3.20.2).
 * @param {() => Promise<void>} [options.yieldToEventLoop] - injectable for tests.
 * @returns {Promise<{hits: object[], found: number, withheld: number, truncated: boolean,
 *   stopReason: string, scanned: object, stats: object}>}
 */
export async function searchLedgers(options) {
  const startedAt = options.now?.() ?? Date.now();
  const stats = { decompressCalls: 0, decompressedBytes: 0, yields: 0 };
  const signal = options.signal;
  const yieldNow = typeof options.yieldToEventLoop === 'function' ? options.yieldToEventLoop : yieldToEventLoop;
  const decompress = typeof options.decompress === 'function' ? options.decompress : zstdDecompressSync;
  const needle = String(options.question ?? '').toLowerCase();
  const mode = options.mode === 'actions' || options.mode === 'both' ? options.mode : 'text';
  const since = Number.isFinite(options.since) ? options.since : undefined;
  const until = Number.isFinite(options.until) ? options.until : undefined;
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;
  const budgetMs = Number.isFinite(options.budgetMs) && options.budgetMs > 0 ? options.budgetMs : DEFAULT_BUDGET_MS;
  const budgetBytes = Number.isFinite(options.budgetBytes) && options.budgetBytes > 0
    ? options.budgetBytes
    : DEFAULT_BUDGET_BYTES;
  const clock = options.now ?? Date.now;

  const hits = [];
  let found = 0;
  let stopReason = '';
  const scanned = { sessions: 0, files: 0, skipped: 0, total: 0, bytes: 0, tooLarge: 0, unreadable: 0 };

  const unzip = (chunk) => {
    const raw = decompress(chunk);
    stats.decompressCalls += 1;
    stats.decompressedBytes += raw.length;
    return raw;
  };

  const { files, unreadable } = listLedgers(options.home);
  scanned.total = files.length;
  scanned.unreadable = unreadable;
  const seen = new Set();
  let examined = 0;

  for (const file of files) {
    // 3.20.2: the caller can stop us, and the event loop gets its slot back
    // between ledgers. Neither check is inside a frame: a frame is small.
    if (signal?.aborted === true) { stopReason = 'aborted'; break; }
    if (clock() - startedAt >= budgetMs) { stopReason = 'time'; break; }
    if (stats.decompressedBytes >= budgetBytes) { stopReason = 'bytes'; break; }
    if (examined > 0) { await yieldNow(); stats.yields += 1; }
    examined += 1;
    if (file.bytes > MAX_LEDGER_BYTES) { scanned.tooLarge += 1; scanned.skipped += 1; continue; }

    let buf;
    try {
      buf = await readFile(file.path, signal === undefined ? undefined : { signal });
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted === true) { stopReason = 'aborted'; break; }
      scanned.unreadable += 1;
      scanned.skipped += 1;
      continue;
    }
    const starts = frameStarts(buf);
    if (starts.length === 0) { scanned.skipped += 1; continue; }

    // Rule 1: one tiny decompress decides whether the whole file is in window.
    const tail = unzip(buf.subarray(starts[starts.length - 1]));
    const tailTime = lastEventTime(tail.toString('utf8'));
    const outOfWindow = (tailTime !== undefined && since !== undefined && tailTime < since)
      || (tailTime !== undefined && until !== undefined && tailTime > until);
    if (outOfWindow) { scanned.skipped += 1; continue; }

    scanned.files += 1;
    const meta = typeof options.describe === 'function' ? options.describe(file.sessionId) : undefined;
    let touched = false;

    for (let index = 0; index < starts.length; index += 1) {
      if (signal?.aborted === true) { stopReason = 'aborted'; break; }
      if (clock() - startedAt >= budgetMs) { stopReason = 'time'; break; }
      if (stats.decompressedBytes >= budgetBytes) { stopReason = 'bytes'; break; }
      const end = index + 1 < starts.length ? starts[index + 1] : buf.length;
      let raw;
      try {
        raw = index === starts.length - 1 ? tail : unzip(buf.subarray(starts[index], end));
      } catch {
        continue;
      }
      for (const line of raw.toString('utf8').split('\n')) {
        if (line.length < 8) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        const time = typeof event.time === 'number' ? event.time : undefined;
        if (since !== undefined && time !== undefined && time < since) continue;
        if (until !== undefined && time !== undefined && time > until) continue;
        touched = true;
        for (const hit of matchEvent(event, { needle, mode, question: options.question, sessionId: file.sessionId, meta })) {
          found += 1;
          if (hits.length < limit) hits.push(hit);
        }
        // Rule 4: keep counting past the limit for a while, then stop honestly.
        if (found >= limit * 5) { stopReason = 'hits'; break; }
      }
      if (stopReason === 'hits') break;
    }
    if (touched) {
      scanned.sessions += 1;
      if (!seen.has(file.sessionId)) seen.add(file.sessionId);
    }
    if (stopReason !== '') break;
  }

  scanned.bytes = stats.decompressedBytes;
  return {
    hits,
    found,
    withheld: Math.max(0, found - hits.length),
    truncated: stopReason !== '' || scanned.skipped > 0,
    stopReason,
    scanned,
    stats,
  };
}

/** The newest timestamp in a decoded chunk, for the tail check. */
function lastEventTime(text) {
  let time;
  for (const line of text.split('\n')) {
    if (line.length < 8) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event.time === 'number') time = event.time;
    } catch {
      // A frame can end mid-line; the last complete event still counts.
    }
  }
  return time;
}

/** Every hit one event contributes, in the requested mode. */
function matchEvent(event, { needle, mode, question, sessionId, meta }) {
  if (needle === '') return [];
  const type = typeof event.type === 'string' ? event.type : '';
  if (type !== 'user/message' && type !== 'assistant/message') return [];
  const message = event.data?.message ?? event.data ?? {};
  const content = message.content ?? event.data?.content;
  const time = typeof event.time === 'number' ? event.time : undefined;
  const out = [];

  if (mode === 'text' || mode === 'both') {
    const text = textOfBlocks(content);
    const at = text.toLowerCase().indexOf(needle);
    if (at >= 0) {
      out.push({
        kind: 'text',
        sessionId,
        session: meta,
        at: time,
        snippet: snippetOf(text, at),
        messageId: message.id ?? event.data?.id ?? event.id ?? '',
      });
    }
  }
  if (mode === 'actions' || mode === 'both') {
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== 'tool-call') continue;
        const haystack = `${block.name ?? ''} ${JSON.stringify(block.arguments ?? '')}`;
        const at = haystack.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        out.push({
          kind: 'action',
          sessionId,
          session: meta,
          at: time,
          snippet: snippetOf(haystack, at),
          name: block.name ?? '',
          callId: block.id ?? block.toolCallId ?? event.data?.id ?? '',
        });
      }
    }
  }
  return out;
}
