/**
 * The bridge between `mps_speak` (Host side) and the player (browser side).
 *
 * The Host cannot make a sound; the browser cannot synthesise. So the Host hands
 * finished requests to a mailbox the browser polls, and the browser reports back
 * what actually happened. The mailbox lives in memory in the Host process: it is
 * a delivery channel, not a durable queue — a Host restart drops pending speech,
 * which is the honest behaviour for something that would otherwise be spoken out
 * of context much later.
 *
 * One module, imported by both `lib/chief/tools.js` and `speak-host.js`, so the
 * two see the same instance (ESM caches by resolved URL).
 *
 * @module dsh-zhou/lib/chief/speech-runtime
 */

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import {
  SPEECH_MAX_CHARS,
  makeSpeechCache,
  planSpeech,
  readSpeechConfig,
  speechCacheKey,
  speechConfigPath,
  synthesize,
  synthesizeStream,
} from './speech.js';

/** How many finished-but-unreported items to keep for late reports. */
const HISTORY_LIMIT = 50;

/**
 * The process-wide speech runtime.
 * @param {{home: () => string, warn?: (line: string) => void, fetchImpl?: Function, clock?: () => number}} options
 */
export function createSpeechRuntime({ home, warn, fetchImpl, clock = () => Date.now() } = {}) {
  /** @type {Array<object>} */
  const mailbox = [];

  /* Queue items that nobody asked for stay put until someone looks. Every entry
     point that can observe the queue length has to prune first, otherwise the
     panel keeps reporting a backlog that can no longer be spoken (3 items,
     forever) even though `takeNext` would drop them all. */
  function pruneMailbox() {
    const ttlMs = Number(config().config.autoExpireSeconds) * 1000;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return
    const now = clock()
    for (let index = mailbox.length - 1; index >= 0; index -= 1) {
      if (now - mailbox[index].queuedAt > ttlMs) mailbox.splice(index, 1)
    }
  }
  /** @type {Map<string, object>} */
  const history = new Map();
  const waiters = new Map();
  const cache = makeSpeechCache();
  const warned = new Set();

  function config() {
    return readSpeechConfig({ home: home(), warn, warned });
  }

  function resolve(request) {
    const read = config();
    if (read.error !== undefined) {
      return { ok: false, code: 'E_SPEAK_CONFIG', message: `speech.json could not be read: ${read.error}` };
    }
    return planSpeech({ ...request, config: read.config });
  }

  /**
   * Queue one utterance and return its id, or the reason it cannot be spoken.
   * @param {{text: string, priority?: number, urgent?: boolean, voice?: string, sessionId?: string, reason?: string, wait?: boolean}} request
   */
  function enqueue(request) {
    const plan = resolve(request);
    if (plan.ok !== true) return plan;
    const id = randomUUID();
    const item = {
      id,
      text: plan.text,
      voice: plan.voice,
      priority: typeof request.priority === 'number' ? request.priority : plan.priority,
      sessionId: typeof request.sessionId === 'string' ? request.sessionId : '',
      reason: typeof request.reason === 'string' ? request.reason : 'mps_speak',
      queuedAt: clock(),
    };
    /* A burst of auto-readings must not grow without bound: when the queue is
       full, the oldest unasked-for reading (anything at priority 3) makes room;
       if everything queued was asked for, the new one is refused. */
    /* Nothing expires a queued clip by itself: the mailbox only empties when the
       browser polls (`takeNext`). A page that is closed, a client plugin that
       never started, or a tab that was reloaded mid-clip therefore leaves the
       queue exactly as it was — three items, forever, and every later call gets
       `E_SPEAK_QUEUE_FULL`. `autoExpireSeconds` was in speech.json and in
       `publicConfig` but nothing ever read it. Drop the dead ones here, before
       the limit is checked, so a queue that sat overnight is empty again by the
       next call instead of being a permanent 3-slot stop. */
    pruneMailbox()
    if (mailbox.length >= config().config.queueLimit) {
      const dropped = mailbox.findIndex((queued) => queued.priority >= 3);
      if (dropped === -1) {
        return { ok: false, code: 'E_SPEAK_QUEUE_FULL', message: `the speech queue already holds ${mailbox.length} item(s); raise queueLimit in speech.json` };
      }
      mailbox.splice(dropped, 1);
    }
    mailbox.push(item);
    return { ok: true, id, priority: item.priority };
  }

  /** The browser asks what to say next; `null` means the mailbox is empty. */
  function takeNext() {
    /* Skip clips that went stale while nobody was listening: speaking them now
       would be reading a queue of yesterday's remarks. */
    pruneMailbox()
    const item = mailbox.shift();
    if (item === undefined) return null;
    history.set(item.id, { ...item, status: 'playing', startedAt: clock() });
    while (history.size > HISTORY_LIMIT) {
      const oldest = history.keys().next();
      if (oldest.done === true) break;
      history.delete(oldest.value);
    }
    return item;
  }

  /** The browser reports how a clip ended. Unknown ids are ignored, not errors. */
  function report({ id, status, playedMs, reason } = {}) {
    if (typeof id !== 'string') return { ok: false, code: 'E_SPEAK_BAD_REPORT' };
    const entry = history.get(id);
    if (entry === undefined) return { ok: false, code: 'E_SPEAK_UNKNOWN_ITEM' };
    entry.status = status === 'played' || status === 'interrupted' || status === 'failed' ? status : 'failed';
    entry.playedMs = typeof playedMs === 'number' && playedMs >= 0 ? playedMs : 0;
    if (typeof reason === 'string' && reason !== '') entry.reason = reason;
    const settle = waiters.get(id);
    if (settle !== undefined) {
      waiters.delete(id);
      settle(entry);
    }
    return { ok: true, status: entry.status };
  }

  /**
   * Wait for one item to finish, or give up when the window closes.
   * A cancelled item resolves immediately as `interrupted` — the spec says an
   * interrupted utterance counts as finished, never re-queued.
   */
  function waitFor(id, timeoutMs) {
    const settled = history.get(id);
    if (settled !== undefined && settled.status !== 'playing') return Promise.resolve(settled);
    return new Promise((done) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        done(null);
      }, Math.max(1, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
      waiters.set(id, (entry) => {
        clearTimeout(timer);
        done(entry);
      });
    });
  }

  /** URL-safe view of the configuration: everything except the key. */
  function publicConfig() {
    const { config: speech, problems } = config();
    return {
      enabled: speech.enabled === true && speech.apiKey !== '',
      hasKey: speech.apiKey !== '',
      autoPlay: speech.autoPlay === true,
      hotCount: speech.hotCount,
      hotMinutes: speech.hotMinutes,
      mutedSessions: speech.mutedSessions.slice(),
      maxChars: Math.min(speech.maxChars, SPEECH_MAX_CHARS),
      waitSeconds: speech.waitSeconds,
      queueLimit: speech.queueLimit,
      autoExpireSeconds: speech.autoExpireSeconds,
      interruptWindowMs: speech.interruptWindowMs,
      interruptSilenceDb: speech.interruptSilenceDb,
      fallbackFadeMs: speech.fallbackFadeMs,
      voice: speech.voice,
      format: speech.format,
      /* 3.22.0: the browser needs to know whether to ask for a summary at all,
         and the limit is shown in the menu/README — never the key, never the
         prompt body. */
      summary: {
        enabled: speech.summary?.enabled === true,
        maxChars: speech.summary?.maxChars ?? 300,
      },
      problems: problems.length,
    };
  }

  /** Synthesise with an LRU in front, so a repeated short report costs nothing. */
  async function speak(text, voice) {
    const { config: speech } = config();
    if (typeof speech.apiKey !== 'string' || speech.apiKey === '') {
      return { ok: false, code: 'E_SPEAK_NO_KEY' };
    }
    const chosen = typeof voice === 'string' && voice !== '' ? voice : speech.voice;
    const key = speechCacheKey(text, chosen, speech.format);
    const hit = cache.get(key);
    if (hit !== undefined) return { ok: true, bytes: hit.bytes, contentType: hit.contentType, cached: true };
    const result = await synthesize({ config: speech, text, voice: chosen, fetchImpl });
    if (result.ok !== true) return result;
    cache.set(key, { bytes: result.bytes, contentType: result.contentType });
    return { ...result, cached: false };
  }

  /**
   * The same sentence, but in pieces: a caller hears the first chunk in about a
   * second instead of waiting for the whole clip. The cache is deliberately not
   * consulted — a hit would still have to be decoded as one block, and the whole
   * point here is the first sound.
   */
  async function streamSpeech(text, voice, onChunk, signal) {
    const { config: speech } = config();
    if (typeof speech.apiKey !== 'string' || speech.apiKey === '') {
      return { ok: false, code: 'E_SPEAK_NO_KEY' };
    }
    const chosen = typeof voice === 'string' && voice !== '' ? voice : speech.voice;
    return synthesizeStream({ config: speech, text, voice: chosen, fetchImpl, signal, onChunk });
  }

  /** Persist the muted list; this is the only write into speech.json. */
  function setMuted(sessionId, muted) {
    const read = config();
    if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, code: 'E_SPEAK_BAD_SESSION' };
    const list = new Set(read.config.mutedSessions);
    if (muted) list.add(sessionId);
    else list.delete(sessionId);
    const next = { ...read.config, mutedSessions: [...list] };
    try {
      // Rewritten through the same path the reader uses, so a later edit by hand
      // and a toggle from the menu cannot end up in different files.
      writeFileSync(read.path, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    } catch (error) {
      return { ok: false, code: 'E_SPEAK_WRITE', reason: String(error?.message ?? error) };
    }
    warned.clear();
    return { ok: true, muted: [...list].includes(sessionId), mutedSessions: [...list] };
  }

  return {
    enqueue,
    takeNext,
    report,
    waitFor,
    publicConfig,
    /* 3.22.0: the summary route needs the whole config (prompt, limits), not the
       URL-safe view. Never leaves the Host. */
    readConfig: () => config().config,
    speak,
    streamSpeech,
    setMuted,
    configPath: () => speechConfigPath(home()),
    pending: () => {
      pruneMailbox()
      return mailbox.length
    },
  };
}

/**
 * One runtime per Home for the whole process.
 * @type {Map<string, ReturnType<typeof createSpeechRuntime>>}
 */
const runtimes = new Map();

/** @param {{home: () => string, warn?: (line: string) => void, fetchImpl?: Function}} options */
export function sharedSpeechRuntime(options) {
  const key = options.home();
  if (!runtimes.has(key)) runtimes.set(key, createSpeechRuntime(options));
  return runtimes.get(key);
}
