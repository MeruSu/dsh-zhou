/**
 * An index of every Session ledger on this machine (3.21.3).
 *
 * Two questions the browser half asks on a timer are too expensive to answer
 * from scratch every time:
 *
 *   - "which Sessions produced an assistant message since <ts>?"
 *   - "which Session owns message <id>?"  (the play button is handed an id and
 *     nothing else, and its slot no longer gives us a session)
 *
 * Both are answered from an in-process index instead of a fresh ledger scan.
 * The index is keyed by the ledger's `mtime`: a Session that has not been
 * written since the last look is not re-read, so a page polling every 1.5 s
 * costs one directory listing plus the sessions somebody actually spoke in.
 *
 * What is kept per Session is deliberately small — the last assistant message,
 * its recent sibling ids, and the last few user messages (for the hotness
 * verdict). Keeping whole conversations would turn a 60 Session machine into
 * gigabytes of duplicated text.
 *
 * Like `transcript.js`, everything here is synchronous and framework-free so
 * the rules are testable without a Host or a browser.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { hotnessOf, readSessionMessages } from './transcript.js';

/** Every Session ledger is this name, inside `<slug>/<sessionId>/`. */
export const LEDGER_NAME = 'session.v4.jsonl.zstd';

/** Frames a fresh read decompresses — enough for "the last few turns". */
export const INDEX_FRAMES = 60;

/** Assistant ids remembered per Session, newest last. */
const MAX_IDS = 60;

/** User messages remembered per Session, for the hotness window. */
const MAX_USERS = 40;

/**
 * Every ledger under `<home>/sessions`, newest write first.
 *
 * `mtimeMs` is the whole point: it is what tells the index which Sessions can
 * still be answering the question and which have nothing new to say.
 * @param {string} home - the DSH home.
 * @returns {{sessionId: string, path: string, mtimeMs: number}[]}
 */
export function listLedgers(home) {
  const out = [];
  if (typeof home !== 'string' || home === '') return out;
  const sessionsRoot = join(home, 'sessions');
  let slugs;
  try {
    slugs = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return out; // No sessions yet is not an error.
  }
  for (const slug of slugs) {
    if (slug.isDirectory() !== true) continue;
    let sessions;
    try {
      sessions = readdirSync(join(sessionsRoot, slug.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (session.isDirectory() !== true) continue;
      const path = join(sessionsRoot, slug.name, session.name, LEDGER_NAME);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.isFile() !== true) continue;
      out.push({ sessionId: session.name, path, mtimeMs: stat.mtimeMs });
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/** The text a voice needs, shortened the same way the browser shortens it. */
function clip(text, maxChars) {
  if (typeof text !== 'string') return '';
  const cap = Number.isFinite(maxChars) && maxChars >= 1 ? Math.floor(maxChars) : 300;
  if (text.length <= cap) return text;
  return `${text.slice(0, Math.max(1, cap - 1))}…`;
}

/**
 * Reduce a conversation to what the index keeps.
 * @param {object[]} messages - as returned by `readSessionMessages`.
 * @param {{maxChars?: number}} [options]
 * @returns {{last: object|null, ids: [string, number][], users: object[]}}
 */
export function summarize(messages, { maxChars = 300 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const ids = [];
  let last = null;
  const users = [];
  for (const message of list) {
    if (message?.type === 'assistant') {
      if (typeof message.id === 'string' && message.id !== '') {
        ids.push([message.id, typeof message.at === 'number' ? message.at : 0]);
        if (ids.length > MAX_IDS) ids.shift();
      }
      last = {
        id: typeof message.id === 'string' ? message.id : '',
        at: typeof message.at === 'number' ? message.at : 0,
        text: clip(message.text, maxChars),
      };
    } else if (message?.type === 'user') {
      users.push({ type: 'user', at: message.at, sourceKind: message.sourceKind });
      if (users.length > MAX_USERS) users.shift();
    }
  }
  return { last, ids, users };
}

/**
 * The index itself. One per Host process is enough; entries are replaced only
 * when the ledger's `mtime` moves.
 * @param {{home: () => string, read?: Function, maxChars?: number, capacity?: number}} options
 */
export function createSessionIndex({ home, read = readSessionMessages, maxChars = 300, capacity = 400 }) {
  /** @type {Map<string, {mtimeMs: number, last: object|null, ids: Map<string, number>, users: object[]}>} */
  const entries = new Map();

  /** Re-read one Session if (and only if) its ledger changed. */
  function refresh(ledger) {
    const cached = entries.get(ledger.sessionId);
    if (cached !== undefined && cached.mtimeMs === ledger.mtimeMs) return cached;
    const current = typeof home === 'function' ? home() : home;
    let entry = { mtimeMs: ledger.mtimeMs, last: null, ids: new Map(), users: [] };
    if (typeof current === 'string' && current !== '') {
      const result = read(current, ledger.sessionId, { maxFrames: INDEX_FRAMES });
      if (result?.ok === true) {
        const summary = summarize(result.messages, { maxChars });
        entry = { mtimeMs: ledger.mtimeMs, last: summary.last, ids: new Map(summary.ids), users: summary.users };
      }
    }
    entries.set(ledger.sessionId, entry);
    /* A machine that has run for weeks accumulates directories; the map is
       bounded so a long-lived Host does not grow one entry per Session ever. */
    if (entries.size > capacity) {
      const oldest = entries.keys().next();
      if (oldest.done !== true) entries.delete(oldest.value);
    }
    return entry;
  }

  /**
   * The newest assistant message per Session, when it is newer than `since`.
   *
   * Only the newest one per Session leaves this call: a page that was closed
   * while three answers were written must speak the last of them, not all
   * three late.
   * @param {number} since - epoch ms; `0` asks for "whatever is newest now".
   * @param {{now?: number, hotCount?: number, hotMinutes?: number, muted?: Iterable<string>, hotOnly?: boolean}} [options]
   */
  function newestSince(since, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const floor = Number.isFinite(since) ? since : 0;
    const muted = options.muted instanceof Set ? options.muted : new Set(options.muted ?? []);
    const items = [];
    for (const ledger of listLedgers(typeof home === 'function' ? home() : home)) {
      /* Nothing has been written since the question, so nothing can be new. */
      if (ledger.mtimeMs <= floor) continue;
      if (muted.has(ledger.sessionId)) continue;
      const entry = refresh(ledger);
      if (entry.last === null || entry.last.id === '') continue;
      if (!(entry.last.at > floor)) continue;
      if (options.hotOnly !== false) {
        const verdict = hotnessOf(entry.users, {
          now,
          hotCount: options.hotCount,
          hotMinutes: options.hotMinutes,
        });
        if (verdict.hot !== true) continue;
      }
      items.push({ sessionId: ledger.sessionId, messageId: entry.last.id, at: entry.last.at, text: entry.last.text });
    }
    items.sort((a, b) => b.at - a.at);
    return items;
  }

  /**
   * Which Session owns one assistant message.
   *
   * Newest ledger first, because the play button is almost always clicked on an
   * answer from the last few turns. Reading stops at the first hit; sessions
   * that were already indexed are not re-read until they change.
   * @param {string} messageId
   * @returns {{sessionId: string, scanned: number, cached: number}}
   */
  function ownerOf(messageId) {
    if (typeof messageId !== 'string' || messageId === '') return { sessionId: '', scanned: 0, cached: 0 };
    let scanned = 0;
    let cached = 0;
    for (const ledger of listLedgers(typeof home === 'function' ? home() : home)) {
      const known = entries.get(ledger.sessionId);
      const entry = refresh(ledger);
      scanned += 1;
      if (known !== undefined && known.mtimeMs === entry.mtimeMs) cached += 1;
      if (entry.ids.has(messageId)) return { sessionId: ledger.sessionId, scanned, cached };
    }
    return { sessionId: '', scanned, cached };
  }

  return { entries, refresh, newestSince, ownerOf };
}
