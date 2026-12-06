/**
 * Speech for dsh-zhou: configuration, text rules, and the synthesis client.
 *
 * Three things live here and nowhere else, because each has exactly one job:
 *
 *   1. `speech.json` — the only place a key may live. It is read once per call,
 *      never cached in memory beyond that, and never logged.
 *   2. The 300-codepoint rule — counted by Unicode code points, not UTF-16
 *      units, so a Chinese character is one and an emoji is one.
 *   3. The provider call — an OpenAI-shaped `/chat/completions` request whose
 *      audio comes back base64 in `choices[0].message.audio.data`.
 *
 * The queue, the priorities and the interrupt protocol deliberately do NOT live
 * here: they run in the browser half (`client.js`), which cannot import this
 * file. Keeping one copy there beats two copies that drift.
 *
 * @module dsh-zhou/lib/chief/speech
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

/** Shipped defaults; a first run writes exactly this, key included but empty. */
export const SPEECH_DEFAULTS = Object.freeze({
  enabled: false,
  provider: 'xiaomi',
  baseURL: 'https://api.xiaomimimo.com/v1',
  apiKey: '',
  model: 'mimo-v2.5-tts',
  voice: '冰糖',
  format: 'mp3',
  autoPlay: true,
  hotCount: 7,
  hotMinutes: 30,
  mutedSessions: [],
  maxChars: 300,
  queueLimit: 3,
  autoExpireSeconds: 90,
  waitSeconds: 120,
  interruptWindowMs: 2000,
  interruptSilenceDb: -45,
  fallbackFadeMs: 200,
});

/** Longest text `mps_speak` accepts, counted in code points. */
export const SPEECH_MAX_CHARS = 300;

/** How many synthesised clips the cache keeps; LRU, memory only. */
export const SPEECH_CACHE_LIMIT = 20;

/** Where `speech.json` lives inside a DSH home. Also the backup-list key. */
export const SPEECH_CONFIG_RELATIVE = 'dsh-zhou/speech.json';

/**
 * Count what a human would call characters.
 *
 * `String.prototype.length` counts UTF-16 units, so "𠮷" (a rare but real Han
 * character) costs 2 and an emoji costs 2 as well. The spec is about how much
 * speech fits in 300 characters, so count code points.
 * @param {string} text
 * @returns {number}
 */
export function countCodepoints(text) {
  if (typeof text !== 'string') return 0;
  let count = 0;
  for (const _ of text) count += 1; // eslint-disable-line no-unused-vars
  return count;
}

/** `speech.json`'s absolute path for one DSH home. */
export function speechConfigPath(home) {
  return join(home, 'dsh-zhou', 'speech.json');
}

function clampNumber(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Coerce a parsed file into something the rest of the code may trust.
 *
 * Every key is checked against its own type and range; a value that does not
 * fit falls back to the default and is reported once in `problems`. Nothing
 * throws: a broken config must not take the Host down with it.
 * @param {unknown} raw - whatever `JSON.parse` produced.
 * @returns {{config: object, problems: Array<{key: string, got: string, used: unknown}>}}
 */
export function normalizeSpeechConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const problems = [];
  const note = (key, got, used) => problems.push({ key, got, used });
  const config = { ...SPEECH_DEFAULTS };

  for (const key of ['provider', 'baseURL', 'model', 'voice', 'format']) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '') {
      note(key, JSON.stringify(value), SPEECH_DEFAULTS[key]);
    } else {
      config[key] = value;
    }
  }
  // A key is allowed to be empty (that is the shipped state); anything else must
  // be a string, and its value is never echoed anywhere but into the request.
  if (source.apiKey !== undefined) {
    if (typeof source.apiKey !== 'string') note('apiKey', typeof source.apiKey, '');
    else config.apiKey = source.apiKey;
  }
  for (const key of ['enabled', 'autoPlay']) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== 'boolean') note(key, JSON.stringify(source[key]), SPEECH_DEFAULTS[key]);
    else config[key] = source[key];
  }
  const ranges = {
    hotCount: [5, 15],
    hotMinutes: [10, 120],
    maxChars: [1, SPEECH_MAX_CHARS],
    queueLimit: [1, 10],
    autoExpireSeconds: [0, 3600],
    waitSeconds: [1, 600],
    interruptWindowMs: [500, 3000],
    interruptSilenceDb: [-90, -1],
    fallbackFadeMs: [0, 2000],
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (source[key] === undefined) continue;
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      note(key, JSON.stringify(value), SPEECH_DEFAULTS[key]);
      continue;
    }
    const clamped = clampNumber(value, SPEECH_DEFAULTS[key], min, max);
    if (clamped !== value) note(key, `${value} (allowed ${min}..${max})`, clamped);
    config[key] = clamped;
  }
  if (source.mutedSessions !== undefined) {
    if (!Array.isArray(source.mutedSessions)) {
      note('mutedSessions', typeof source.mutedSessions, []);
    } else {
      config.mutedSessions = source.mutedSessions.filter((id) => typeof id === 'string' && id !== '');
    }
  }
  return { config, problems };
}

/**
 * Read `speech.json`, writing the defaults on a first run.
 *
 * Returns the configuration plus what went wrong, so the caller decides how
 * loud to be. Problems are reported through `warn` at most once per key per
 * process — a config edited into a bad state must not spam the log on every
 * message, and must not be silently ignored either.
 * @param {object} options
 * @param {string} options.home - DSH home.
 * @param {(line: string) => void} [options.warn]
 * @param {Set<string>} [options.warned] - keys already reported in this process.
 * @returns {{config: object, path: string, created: boolean, problems: Array<object>, error?: string}}
 */
export function readSpeechConfig({ home, warn, warned = new Set() } = {}) {
  const path = speechConfigPath(home);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { config: { ...SPEECH_DEFAULTS }, path, created: false, problems: [], error: String(error?.message ?? error) };
    }
    try {
      mkdirSync(join(home, 'dsh-zhou'), { recursive: true });
      writeFileSync(path, `${JSON.stringify(SPEECH_DEFAULTS, null, 2)}\n`, 'utf8');
    } catch (writeError) {
      return {
        config: { ...SPEECH_DEFAULTS },
        path,
        created: false,
        problems: [],
        error: String(writeError?.message ?? writeError),
      };
    }
    return { config: { ...SPEECH_DEFAULTS }, path, created: true, problems: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const problem = { key: '(file)', got: 'invalid JSON', used: 'defaults' };
    if (typeof warn === 'function' && !warned.has('(file)')) {
      warned.add('(file)');
      warn(`speech: ${path} is not valid JSON (${String(error?.message ?? error)}); using defaults`);
    }
    return { config: { ...SPEECH_DEFAULTS }, path, created: false, problems: [problem], error: 'parse' };
  }
  const { config, problems } = normalizeSpeechConfig(parsed);
  if (typeof warn === 'function') {
    for (const problem of problems) {
      if (warned.has(problem.key)) continue;
      warned.add(problem.key);
      // Never echo apiKey, even a malformed one: the type is enough to fix it.
      const got = problem.key === 'apiKey' ? '(not a string)' : problem.got;
      warn(`speech: ${problem.key} = ${got} is not usable; using ${JSON.stringify(problem.used)}`);
    }
  }
  return { config, path, created: false, problems };
}

/**
 * Turn a request into a plan: how long, which priority, which voice.
 *
 * Priority numbers are the same ones the browser half uses (1 urgent, 2
 * `mps_speak`, 2.5 the play button, 3 auto-play); lower wins.
 * @param {{text: unknown, urgent?: unknown, voice?: unknown, config: object}} input
 * @returns {{ok: boolean, code?: string, message?: string, text?: string, priority?: number, voice?: string}}
 */
export function planSpeech({ text, urgent, voice, config }) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, code: 'E_SPEAK_TEXT', message: 'text is required: pass the sentence you want spoken' };
  }
  const count = countCodepoints(text);
  const cap = typeof config?.maxChars === 'number' && config.maxChars >= 1
    ? Math.min(config.maxChars, SPEECH_MAX_CHARS)
    : SPEECH_MAX_CHARS;
  if (count > cap) {
    // Never truncate: a truncated sentence says something the caller did not
    // write. Tell it to shorten and give the number.
    return {
      ok: false,
      code: 'E_SPEAK_TOO_LONG',
      message: `text is ${count} characters; the limit is ${cap}. Shorten it and call again — this tool never truncates.`,
    };
  }
  if (typeof config?.apiKey !== 'string' || config.apiKey === '') {
    return {
      ok: false,
      code: 'E_SPEAK_NO_KEY',
      message: 'speech.json has no apiKey, so nothing can be synthesised. Put the key in <DSH_HOME>/dsh-zhou/speech.json (it is never logged).',
    };
  }
  if (config.enabled !== true) {
    return {
      ok: false,
      code: 'E_SPEAK_DISABLED',
      message: 'speech.json has enabled:false. Set it to true to allow speech on this machine.',
    };
  }
  const chosen = typeof voice === 'string' && voice.trim() !== '' ? voice : config.voice;
  return { ok: true, text, priority: urgent === true ? 1 : 2, voice: chosen };
}

/** Cache key: text, voice and format, joined by NUL so no field can forge another. */
export function speechCacheKey(text, voice, format) {
  return createHash('sha256').update(`${text}\u0000${voice}\u0000${format}`).digest('hex');
}

/**
 * A small LRU over synthesised audio.
 *
 * LRU rather than FIFO because the same short report is often replayed right
 * after it was spoken; FIFO would evict the one entry that is about to be
 * needed. Buffers live in memory only — nothing is written to disk.
 * @param {number} [limit]
 */
export function makeSpeechCache(limit = SPEECH_CACHE_LIMIT) {
  /** @type {Map<string, {bytes: Buffer, contentType: string}>} */
  const store = new Map();
  return {
    get(key) {
      if (!store.has(key)) return undefined;
      const value = store.get(key);
      store.delete(key);
      store.set(key, value); // re-insert: most recently used goes last
      return value;
    },
    set(key, value) {
      if (store.has(key)) store.delete(key);
      store.set(key, value);
      while (store.size > limit) {
        const oldest = store.keys().next();
        if (oldest.done === true) break;
        store.delete(oldest.value);
      }
    },
    get size() {
      return store.size;
    },
  };
}

/**
 * The streaming shape of the same request: the provider answers SSE lines whose
 * `choices[0].delta.audio.data` is base64 PCM (s16le, 24 kHz, mono). Playing
 * chunk by chunk is what makes a click audible in about a second instead of
 * after the whole sentence is synthesised — measured 3.3 s for 45 characters on
 * 2026-12-06, which is most of a long message's wait.
 */
export const SPEECH_STREAM = Object.freeze({ sampleRate: 24000, channels: 1 });

/**
 * Ask the provider for PCM chunks and hand each one to `onChunk` as it lands.
 * @param {{config: object, text: string, voice: string, fetchImpl?: Function,
 *          signal?: AbortSignal, timeoutMs?: number, onChunk: (bytes: Buffer) => (void|Promise<void>)}} input
 * @returns {Promise<{ok: boolean, code?: string, reason?: string, chunks?: number}>}
 */
export async function synthesizeStream({ config, text, voice, fetchImpl, signal, timeoutMs = 120000, onChunk }) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, code: 'E_SPEAK_NO_FETCH' };
  if (typeof onChunk !== 'function') return { ok: false, code: 'E_SPEAK_NO_SINK' };
  const url = `${String(config.baseURL).replace(/\/+$/, '')}/chat/completions`;
  const body = {
    model: config.model,
    messages: [{ role: 'assistant', content: text }],
    audio: { format: 'pcm', voice },
    stream: true,
  };
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller === undefined ? null : setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  if (timer !== null && typeof timer.unref === 'function') timer.unref();
  const abort = () => controller?.abort();
  if (signal !== undefined && typeof signal.addEventListener === 'function') signal.addEventListener('abort', abort);
  let chunks = 0;
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller?.signal,
    });
    if (response?.ok !== true) {
      return { ok: false, code: 'E_SPEAK_HTTP', reason: `HTTP ${response?.status ?? '?'}` };
    }
    const reader = response.body?.getReader?.();
    if (reader === undefined) return { ok: false, code: 'E_SPEAK_NO_STREAM' };
    const decoder = new TextDecoder();
    let buffer = '';
    const drain = async (block) => {
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '' || payload === '[DONE]') continue;
        let parsed;
        try { parsed = JSON.parse(payload) } catch { continue }
        if (typeof parsed?.error === 'string') throw new Error(parsed.error);
        const data = parsed?.choices?.[0]?.delta?.audio?.data;
        if (typeof data !== 'string' || data === '') continue;
        const bytes = Buffer.from(data, 'base64');
        if (bytes.length === 0) continue;
        chunks += 1;
        await onChunk(bytes);
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut = buffer.indexOf('\n\n');
      while (cut >= 0) {
        await drain(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
        cut = buffer.indexOf('\n\n');
      }
    }
    if (buffer.trim() !== '') await drain(buffer);
    if (chunks === 0) return { ok: false, code: 'E_SPEAK_NO_AUDIO', reason: 'the stream carried no audio' };
    return { ok: true, chunks };
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    return {
      ok: false,
      code: aborted ? 'E_SPEAK_TIMEOUT' : 'E_SPEAK_NETWORK',
      reason: aborted ? `no answer within ${timeoutMs} ms` : String(error?.message ?? error),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal !== undefined && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', abort);
  }
}

/**
 * Ask the provider for audio.
 *
 * OpenAI-compatible shape: the sentence goes in as a user message and the audio
 * comes back base64 inside `message.audio.data`. A failure is returned, never
 * thrown — auto-play must be able to swallow it and keep the conversation
 * going.
 * @param {object} input
 * @param {object} input.config
 * @param {string} input.text
 * @param {string} input.voice
 * @param {Function} [input.fetchImpl] - defaults to global fetch.
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{ok: boolean, code?: string, reason?: string, bytes?: Buffer, contentType?: string}>}
 */
export async function synthesize({ config, text, voice, fetchImpl, timeoutMs = 20000 }) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, code: 'E_SPEAK_NO_FETCH', reason: 'no fetch implementation available' };
  }
  const url = `${String(config.baseURL).replace(/\/+$/, '')}/chat/completions`;
  /* The text goes in as the assistant's turn, not the user's. Xiaomi answers a
     `role: 'user'` TTS request with HTTP 400 "messages must contain an assistant
     role for TTS model" — verified against the live endpoint on 2026-12-06. */
  const body = {
    model: config.model,
    messages: [{ role: 'assistant', content: text }],
    audio: { format: config.format, voice },
    stream: false,
  };
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller === undefined
    ? null
    : setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  if (timer !== null && typeof timer.unref === 'function') timer.unref();
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller?.signal,
    });
    if (response?.ok !== true) {
      return { ok: false, code: 'E_SPEAK_HTTP', reason: `HTTP ${response?.status ?? '?'}` };
    }
    const payload = await response.json();
    const base64 = payload?.choices?.[0]?.message?.audio?.data;
    if (typeof base64 !== 'string' || base64 === '') {
      return { ok: false, code: 'E_SPEAK_NO_AUDIO', reason: 'the provider returned no audio' };
    }
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length === 0) {
      return { ok: false, code: 'E_SPEAK_NO_AUDIO', reason: 'the provider returned empty audio' };
    }
    const contentType = config.format === 'wav' ? 'audio/wav' : 'audio/mpeg';
    return { ok: true, bytes, contentType };
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    return {
      ok: false,
      code: aborted ? 'E_SPEAK_TIMEOUT' : 'E_SPEAK_NETWORK',
      reason: aborted ? `no answer within ${timeoutMs} ms` : String(error?.message ?? error),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
