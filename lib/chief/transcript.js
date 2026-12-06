/**
 * Reading a Session's own conversation back (3.21.0).
 *
 * The play button and auto-read need two facts that live in the ledger, not in
 * the browser snapshot: the full body of one assistant message, and whether a
 * human was in this Session recently. Both come from the same file:
 *
 *   <DSH_HOME>/sessions/<slug>/<sessionId>/session.v4.jsonl.zstd
 *
 * That file is a sequence of independent zstd frames appended one turn at a
 * time, each frame decoding to newline-separated JSON events. Node's zstd
 * decoder treats a trailing frame as "unexpected data" in some builds, so the
 * frames are split on the 4-byte magic `28 b5 2f fd` and decompressed one by
 * one — the same reading `message-index.js` and `subagent-removal.js` use.
 *
 * Cost rules, because the biggest ledger on this machine is tens of MB:
 *   - only the tail is read (`maxBytes`, default 64 MB);
 *   - only the last `maxFrames` frames are decompressed (default 400);
 *   - a frame that refuses to decompress is skipped, not thrown;
 *   - a line that is not JSON is skipped, not thrown.
 *
 * Everything here is deliberately synchronous and framework-free so the rules
 * can be tested without a Host, a browser, or a real session.
 */
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

/** The zstd frame magic, as bytes: 28 B5 2F FD. */
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Every Session ledger is this name, inside `<slug>/<sessionId>/`. */
const LEDGER_NAME = 'session.v4.jsonl.zstd';

/** Frames decompressed by default — the tail is what a voice cares about. */
export const DEFAULT_MAX_FRAMES = 400;

/** Bytes read from the end of the ledger by default. */
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** Why a session is not "hot". `hot` is the only reason that plays sound. */
export const HOTNESS_REASONS = Object.freeze(['hot', 'no-human', 'no-time', 'stale']);

/**
 * The ledger path for one Session, or `''` when it is not on disk.
 *
 * Session directories sit at `sessions/<slug>/<sessionId>/`, and the slug
 * depends on the working directory, so every slug is checked. A directory
 * without the ledger file is not a match: returning a path that does not
 * exist would turn "no ledger" into "empty conversation".
 * @param {string} home - the DSH home.
 * @param {string} sessionId - the Session to find.
 * @returns {string} the ledger path, or `''`.
 */
function findLedger(home, sessionId) {
  if (typeof home !== 'string' || home === '' || typeof sessionId !== 'string' || sessionId === '') return '';
  let slugs;
  try {
    slugs = readdirSync(join(home, 'sessions'), { withFileTypes: true });
  } catch {
    return '';
  }
  for (const slug of slugs) {
    if (slug.isDirectory() !== true) continue;
    const path = join(home, 'sessions', slug.name, sessionId, LEDGER_NAME);
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // Another slug may hold it; only the real directory counts.
    }
  }
  return '';
}

/** Byte offsets where a zstd frame starts, in order. */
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

/** The tail of a file, at most `maxBytes` long. */
function readTail(path, maxBytes) {
  const size = statSync(path).size;
  if (size <= maxBytes) return readFileSync(path);
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const read = readSync(fd, buf, 0, maxBytes, size - maxBytes);
    return read === maxBytes ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** Only the `text` blocks of a content array, joined with newlines. */
function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** One event as a message, or `undefined` when it is not user/assistant talk. */
function messageOf(event) {
  if (event === null || typeof event !== 'object') return undefined;
  const at = typeof event.time === 'number' ? event.time : 0;
  if (event.type === 'user/message') {
    const data = event.data ?? {};
    return {
      type: 'user',
      id: typeof data.id === 'string' ? data.id : '',
      at,
      text: textOfContent(data.content),
      sourceKind: typeof data.source?.kind === 'string' ? data.source.kind : '',
    };
  }
  if (event.type === 'assistant/message') {
    const message = event.data?.message ?? {};
    return {
      type: 'assistant',
      id: typeof message.id === 'string' ? message.id : '',
      at,
      text: textOfContent(message.content),
    };
  }
  return undefined;
}

/**
 * Read a Session's messages back, oldest first.
 *
 * `options.maxFrames` limits how many of the newest frames are decompressed and
 * `options.maxBytes` how much of the file is read; both exist so an 18 MB
 * ledger with hundreds of frames does not have to be decoded to answer one
 * question about the last ten minutes.
 * @param {string} home - the DSH home.
 * @param {string} sessionId - the Session to read.
 * @param {{maxFrames?: number, maxBytes?: number}} [options]
 * @returns {{ok: true, path: string, messages: object[]} |
 *   {ok: false, code: string, path: string}}
 */
export function readSessionMessages(home, sessionId, options = {}) {
  const path = findLedger(home, sessionId);
  if (path === '') return { ok: false, code: 'E_TRANSCRIPT_NO_LEDGER', path: '' };

  const maxFrames = Number.isFinite(options.maxFrames) && options.maxFrames > 0
    ? Math.floor(options.maxFrames)
    : DEFAULT_MAX_FRAMES;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.floor(options.maxBytes)
    : DEFAULT_MAX_BYTES;

  let buf;
  try {
    buf = readTail(path, maxBytes);
  } catch {
    return { ok: false, code: 'E_TRANSCRIPT_UNREADABLE', path };
  }

  const starts = frameStarts(buf);
  const first = Math.max(0, starts.length - maxFrames);
  const messages = [];
  for (let index = first; index < starts.length; index += 1) {
    const end = index + 1 < starts.length ? starts[index + 1] : buf.length;
    let raw;
    try {
      raw = zstdDecompressSync(buf.subarray(starts[index], end));
    } catch {
      continue; // One broken frame must not cost the rest of the conversation.
    }
    for (const line of raw.toString('utf8').split('\n')) {
      if (line.length < 8) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // A frame can end mid-line; the next frame carries the rest.
      }
      const message = messageOf(event);
      if (message !== undefined) messages.push(message);
    }
  }
  return { ok: true, path, messages };
}

/** The body of one assistant message, by id, or `''` when it is not there. */
export function assistantTextById(messages, messageId) {
  if (!Array.isArray(messages) || typeof messageId !== 'string' || messageId === '') return '';
  for (const message of messages) {
    if (message?.type === 'assistant' && message.id === messageId) {
      return typeof message.text === 'string' ? message.text : '';
    }
  }
  return '';
}

/**
 * One assistant message's body, searched across the whole ledger.
 *
 * `readSessionMessages` reads only the tail, because that is where "is a human
 * here right now" lives and 400 frames cover the last few turns. A play button
 * is a different question: it names exactly one message, and that message can be
 * anywhere in a ledger that holds thousands of frames — a long Session reaches
 * back past the tail after a couple of hours. So this walks the frames
 * newest-first and stops at the first hit, still bounded by the same byte
 * window; running out of frames is reported as "no hit", never as "empty text".
 * @param {string} home - the DSH home.
 * @param {string} sessionId - the Session to read.
 * @param {string} messageId - the assistant message to find.
 * @param {{maxFrames?: number, maxBytes?: number}} [options]
 * @returns {{ok: boolean, code?: string, text: string, frames: number, path: string}}
 */
export function findAssistantText(home, sessionId, messageId, options = {}) {
  const miss = (code, path = '') => ({ ok: false, code, text: '', frames: 0, path });
  if (typeof messageId !== 'string' || messageId === '') return miss('E_TRANSCRIPT_ARGS');
  const path = findLedger(home, sessionId);
  if (path === '') return miss('E_TRANSCRIPT_NO_LEDGER');

  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.floor(options.maxBytes)
    : DEFAULT_MAX_BYTES;
  const cap = Number.isFinite(options.maxFrames) && options.maxFrames > 0
    ? Math.floor(options.maxFrames)
    : Number.MAX_SAFE_INTEGER;

  let buf;
  try {
    buf = readTail(path, maxBytes);
  } catch {
    return miss('E_TRANSCRIPT_UNREADABLE', path);
  }

  const starts = frameStarts(buf);
  let frames = 0;
  for (let index = starts.length - 1; index >= 0 && frames < cap; index -= 1) {
    const end = index + 1 < starts.length ? starts[index + 1] : buf.length;
    let raw;
    try {
      raw = zstdDecompressSync(buf.subarray(starts[index], end));
    } catch {
      continue;
    }
    frames += 1;
    for (const line of raw.toString('utf8').split('\n')) {
      if (line.length < 8) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.type !== 'assistant/message') continue;
      const message = event.data?.message ?? {};
      if (message.id !== messageId) continue;
      return { ok: true, text: textOfContent(message.content), frames, path };
    }
  }
  return { ok: true, text: '', frames, path };
}

/** A message was typed by the person at the keyboard, not by another agent. */
export function humanSpoke(sourceKind) {
  return sourceKind === 'user';
}

/**
 * Is this Session "hot" — worth reading an answer out loud unasked?
 *
 * The window is the newest `hotCount` user messages, not the newest `hotCount`
 * messages from a human: if agents have been talking to each other for an hour,
 * skipping over their messages would make a stale human look recent.
 * @param {object[]} messages - as returned by `readSessionMessages`.
 * @param {{now?: number, hotCount?: number, hotMinutes?: number}} [options]
 * @returns {{hot: boolean, reason: string, ageMinutes: number|null,
 *   newestHumanAt: number|null}}
 */
export function hotnessOf(messages, { now = Date.now(), hotCount = 7, hotMinutes = 30 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const size = Number.isFinite(hotCount) && hotCount > 0 ? Math.floor(hotCount) : 7;
  const window = list.filter((message) => message?.type === 'user').slice(-size);
  const humans = window.filter((message) => humanSpoke(message.sourceKind));
  if (humans.length === 0) {
    return { hot: false, reason: 'no-human', ageMinutes: null, newestHumanAt: null };
  }
  const newest = humans[humans.length - 1];
  const at = typeof newest.at === 'number' && Number.isFinite(newest.at) && newest.at > 0 ? newest.at : null;
  if (at === null) {
    return { hot: false, reason: 'no-time', ageMinutes: null, newestHumanAt: null };
  }
  const ageMinutes = (now - at) / 60000;
  if (ageMinutes > hotMinutes) {
    return { hot: false, reason: 'stale', ageMinutes, newestHumanAt: at };
  }
  return { hot: true, reason: 'hot', ageMinutes, newestHumanAt: at };
}
