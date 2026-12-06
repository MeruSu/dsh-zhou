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
import { request as httpRequest } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { URL } from 'node:url';

/** Shipped defaults; a first run writes exactly this, key included but empty. */
export const SPEECH_DEFAULTS = Object.freeze({
  enabled: false,
  provider: 'xiaomi',
  baseURL: 'https://api.xiaomimimo.com/v1',
  apiKey: '',
  model: 'mimo-v2.5-tts',
  voice: '冰糖',
  format: 'mp3',
  /** Explicit proxy for providers that are not directly reachable; '' = env then direct. */
  proxy: '',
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

/**
 * The instruction the model gets before it reads a message out loud (3.22.0).
 *
 * The length limit is part of the instruction, not only a local clamp: a model
 * that is told "300 字以内" usually complies, and the clamp is then the safety
 * net rather than the mechanism. `{maxChars}` and `{text}` are the only
 * placeholders.
 */
export const SPEECH_SUMMARY_PROMPT_TEMPLATE = '用人话用{maxChars}字以内总结以下内容，只输出要念的那段话：不要客套、不要 markdown、不要列点、不要重复原文的格式符号。\n\n{text}';

/** Shipped `summary` block; speech.json may override any key of it. */
export const SPEECH_SUMMARY_DEFAULTS = Object.freeze({
  enabled: true,
  prompt: SPEECH_SUMMARY_PROMPT_TEMPLATE,
  /* 120 by the user's word (2026-12-06): a spoken sentence or two, not a
     paragraph. It also feeds the instruction inside the prompt, so what the
     model is told and what we cut at cannot drift apart. */
  maxChars: 120,
});

/** Longest text `mps_speak` accepts, counted in code points. */
export const SPEECH_MAX_CHARS = 300;

/**
 * Providers that speak `/chat/completions`, and the one that does not.
 *
 * `fish` posts the sentence to `POST /v1/tts`, names the voice by a model id in
 * `reference_id`, and answers with raw audio bytes instead of base64 inside a
 * JSON body — verified against the live endpoint on 2026-12-06 (HTTP 200,
 * `audio/mpeg`, 2.7 s for six seconds of speech).
 */
export const SPEECH_FISH_PROVIDER = 'fish';

/** fish.audio's default endpoint; `baseURL` in the config wins over this. */
export const SPEECH_FISH_BASE_URL = 'https://api.fish.audio';

/** fish.audio's default model, sent as the `model` request header. */
export const SPEECH_FISH_MODEL = 's3-pro-free';

/**
 * Named fish.audio voices, so a caller can say `voice: '蒋介石'` instead of a
 * model id. Ids are public models on fish.audio; the first is the most-used one
 * (1,413 marks / 2368 likes / 155 k tasks at the time of writing).
 */
export const SPEECH_FISH_VOICES = Object.freeze({
  '蒋介石': '918a8277663d476b95e2c4867da0f6a6',
  '蒋介石_我不明白': '15a75b1a08be46f4a1f64b25bf54dd68',
  'AD学姐': '7f92f8afb8ec43bf81429cc1c9199cb1',
});

/** True when this config speaks the fish.audio API instead of the OpenAI shape. */
export function isFishProvider(provider) {
  return typeof provider === 'string' && provider.trim().toLowerCase() === SPEECH_FISH_PROVIDER;
}

/** Shipped fish.audio settings; the `fish` block in `speech.json` overrides them. */
export const SPEECH_FISH_DEFAULTS = Object.freeze({
  apiKey: '',
  baseURL: SPEECH_FISH_BASE_URL,
  model: SPEECH_FISH_MODEL,
  proxy: '',
});

/**
 * Is this voice one that only fish.audio can speak?
 *
 * The default provider stays whatever `speech.json` says (xiaomi, 冰糖); a
 * caller that asks for a fish voice for one sentence must not have to flip the
 * whole file, so a known name or a 32-hex model id routes that sentence — and
 * only that sentence — to fish.
 * @param {string} voice
 * @returns {boolean}
 */
export function isFishVoice(voice) {
  const name = typeof voice === 'string' ? voice.trim() : '';
  if (name === '') return false;
  if (SPEECH_FISH_VOICES[name] !== undefined) return true;
  return /^[0-9a-f]{32}$/i.test(name);
}

/**
 * Which provider settings one sentence actually uses.
 *
 * A fish voice wins over the configured provider; everything else keeps the
 * top-level config untouched, which is what makes `voice: '蒋介石'` additive
 * instead of a rewrite of the defaults.
 * @param {object} config
 * @param {string} voice
 * @returns {object}
 */
export function speechRoute(config, voice) {
  const fish = { ...SPEECH_FISH_DEFAULTS, ...(config?.fish ?? {}) };
  if (isFishVoice(voice) || isFishProvider(config?.provider)) {
    return {
      ...config,
      provider: SPEECH_FISH_PROVIDER,
      apiKey: fish.apiKey,
      baseURL: fish.baseURL,
      model: fish.model,
      proxy: fish.proxy,
    };
  }
  return { ...config, provider: config?.provider ?? SPEECH_DEFAULTS.provider };
}

/**
 * Turn a voice name into what the provider actually wants.
 *
 * For fish that is a model id: a known name is mapped, anything else is passed
 * through unchanged so a caller can name a model id directly. Every other
 * provider takes the voice name as-is.
 * @param {string} provider
 * @param {string} voice
 * @returns {string}
 */
export function resolveVoice(provider, voice) {
  const name = typeof voice === 'string' ? voice.trim() : '';
  if (!isFishProvider(provider)) return name;
  if (name === '') return SPEECH_FISH_VOICES['蒋介石'];
  return SPEECH_FISH_VOICES[name] ?? name;
}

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
  const config = { ...SPEECH_DEFAULTS, fish: { ...SPEECH_FISH_DEFAULTS }, summary: { ...SPEECH_SUMMARY_DEFAULTS } };

  for (const key of ['provider', 'baseURL', 'model', 'voice', 'format', 'proxy']) {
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
  /* The fish block: its own key, endpoint, model and proxy, so a fish voice can
     be used per sentence without touching the default provider above. */
  if (source.fish !== undefined) {
    if (source.fish === null || typeof source.fish !== 'object' || Array.isArray(source.fish)) {
      note('fish', JSON.stringify(source.fish), SPEECH_FISH_DEFAULTS);
    } else {
      for (const key of ['apiKey', 'baseURL', 'model', 'proxy']) {
        const value = source.fish[key];
        if (value === undefined) continue;
        if (typeof value !== 'string') note(`fish.${key}`, typeof value, SPEECH_FISH_DEFAULTS[key]);
        else config.fish[key] = value;
      }
    }
  }
  /* The summary block (3.22.0): a config written before it existed simply has
     no such key, and the defaults above stay. */
  if (source.summary !== undefined) {
    if (source.summary === null || typeof source.summary !== 'object' || Array.isArray(source.summary)) {
      note('summary', JSON.stringify(source.summary), SPEECH_SUMMARY_DEFAULTS);
    } else {
      if (source.summary.enabled !== undefined) {
        if (typeof source.summary.enabled !== 'boolean') note('summary.enabled', JSON.stringify(source.summary.enabled), SPEECH_SUMMARY_DEFAULTS.enabled);
        else config.summary.enabled = source.summary.enabled;
      }
      if (source.summary.prompt !== undefined) {
        const prompt = source.summary.prompt;
        if (typeof prompt !== 'string' || prompt.trim() === '' || prompt.includes('{text}') === false) {
          note('summary.prompt', JSON.stringify(prompt), 'a template containing {text}');
        } else {
          config.summary.prompt = prompt;
        }
      }
      if (source.summary.maxChars !== undefined) {
        const value = source.summary.maxChars;
        if (typeof value !== 'number' || Number.isFinite(value) === false) {
          note('summary.maxChars', JSON.stringify(value), SPEECH_SUMMARY_DEFAULTS.maxChars);
        } else {
          config.summary.maxChars = Math.min(600, Math.max(40, Math.round(value)));
        }
      }
    }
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
  /* fish has no SSE path we use: the whole clip is one response, so say so at
     once and let the caller fall through to `synthesize`. */
  if (isFishProvider(speechRoute(config, voice).provider)) {
    return { ok: false, code: 'E_SPEAK_STREAM_UNSUPPORTED', reason: 'this provider speaks whole clips' };
  }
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
  if (isFishProvider(speechRoute(config, voice).provider)) {
    return synthesizeFish({
      config: speechRoute(config, voice),
      text,
      voice,
      fetchImpl: doFetch,
      injected: typeof fetchImpl === 'function',
      timeoutMs,
    });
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

/**
 * Which proxy a URL has to go through, if any.
 *
 * `api.fish.audio` is only reachable through the machine's proxy (a direct TCP
 * connect times out), and Node's `fetch` ignores `HTTPS_PROXY`, so the caller
 * has to know this before it calls. `NO_PROXY` wins, matched by host or by a
 * leading-dot suffix rule.
 *
 * This is only consulted when the config asks for `proxy: 'env'`: the default
 * is a direct connection, because an environment variable someone else set is
 * not a decision this plugin gets to make for a voice call.
 * @param {string} targetUrl
 * @param {Record<string, string|undefined>} [env]
 * @returns {string} the proxy URL, or '' for a direct connection.
 */
export function proxyForUrl(targetUrl, env = process.env) {
  const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? '';
  if (typeof raw !== 'string' || raw.trim() === '') return '';
  let host = '';
  try { host = new URL(targetUrl).hostname.toLowerCase() } catch { return '' }
  const rules = String(env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map((rule) => rule.trim().toLowerCase())
    .filter((rule) => rule !== '');
  for (const rule of rules) {
    const bare = rule.startsWith('.') ? rule.slice(1) : rule;
    if (host === bare || host.endsWith(`.${bare}`)) return '';
  }
  return raw.trim();
}

/** Read one HTTP/1.1 response out of a buffer, chunked bodies included. */
function parseHttpResponse(buffer) {
  const split = buffer.indexOf('\r\n\r\n');
  if (split < 0) throw new Error('the proxy sent no response headers');
  const head = buffer.subarray(0, split).toString('utf8').split('\r\n');
  const status = Number(head[0]?.split(' ')[1] ?? 0);
  const headers = new Map();
  for (const line of head.slice(1)) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  let body = buffer.subarray(split + 4);
  if (String(headers.get('transfer-encoding') ?? '').toLowerCase().includes('chunked')) {
    const parts = [];
    let at = 0;
    for (;;) {
      const end = body.indexOf('\r\n', at);
      if (end < 0) break;
      const size = parseInt(body.subarray(at, end).toString('utf8'), 16);
      if (!Number.isFinite(size) || size <= 0) break;
      parts.push(body.subarray(end + 2, end + 2 + size));
      at = end + 2 + size + 2;
    }
    body = Buffer.concat(parts);
  }
  const bytes = Buffer.from(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    text: async () => bytes.toString('utf8'),
  };
}

/**
 * One HTTPS request through an HTTP proxy: CONNECT, then TLS on that socket.
 * Only what the TTS call needs — a single request, a hard timeout, no reuse.
 * @param {string} url
 * @param {{method?: string, headers?: object, body?: string}} init
 * @param {string} proxy
 * @param {number} timeoutMs
 */
async function proxyFetch(url, init, proxy, timeoutMs) {
  const target = new URL(url);
  const port = target.port === '' ? '443' : target.port;
  const proxyUrl = new URL(proxy.includes('://') ? proxy : `http://${proxy}`);
  const body = typeof init?.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.alloc(0);
  return await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error) } };
    const connect = httpRequest({
      host: proxyUrl.hostname,
      port: proxyUrl.port === '' ? 80 : Number(proxyUrl.port),
      method: 'CONNECT',
      path: `${target.hostname}:${port}`,
      headers: { host: `${target.hostname}:${port}` },
      setHost: false,
      timeout: Math.min(timeoutMs, 15000),
    });
    connect.once('error', fail);
    connect.once('timeout', () => connect.destroy(new Error('proxy CONNECT timed out')));
    connect.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`proxy CONNECT ${response.statusCode}`));
        return;
      }
      const secure = tlsConnect({ socket, servername: target.hostname });
      const timer = setTimeout(() => secure.destroy(new Error('TTS request timed out')), Math.max(1, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
      secure.once('error', (error) => { clearTimeout(timer); fail(error) });
      const head = [
        `${init?.method ?? 'POST'} ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.hostname}`,
        'Accept-Encoding: identity',
        ...Object.entries(init?.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
        `Content-Length: ${body.length}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      secure.write(head);
      if (body.length > 0) secure.write(body);
      const chunks = [];
      secure.on('data', (chunk) => chunks.push(chunk));
      secure.once('end', () => {
        clearTimeout(timer);
        if (settled) return;
        try {
          const parsed = parseHttpResponse(Buffer.concat(chunks));
          settled = true;
          resolve(parsed);
        } catch (error) { fail(error) }
      });
    });
    connect.end();
  });
}

/**
 * Ask fish.audio for one whole clip.
 *
 * `POST /v1/tts` takes the sentence and a voice model id in `reference_id`, and
 * answers with the audio itself — no JSON envelope, no base64. The model rides
 * in a request header (`model: s3-pro-free`), not in the body.
 * @param {{config: object, text: string, voice: string, fetchImpl?: Function,
 *          injected?: boolean, timeoutMs: number}} input
 * @returns {Promise<{ok: boolean, code?: string, reason?: string, bytes?: Buffer, contentType?: string}>}
 */
async function synthesizeFish({ config, text, voice, fetchImpl, injected = false, timeoutMs }) {
  const configured = String(config.baseURL ?? '');
  const base = (configured === '' || configured === SPEECH_DEFAULTS.baseURL ? SPEECH_FISH_BASE_URL : configured)
    .replace(/\/+$/, '');
  const url = base.endsWith('/v1') ? `${base}/tts` : `${base}/v1/tts`;
  const format = typeof config.format === 'string' && config.format !== '' ? config.format : 'mp3';
  const body = {
    text,
    reference_id: resolveVoice(SPEECH_FISH_PROVIDER, voice),
    format,
  };
  const headers = {
    authorization: `Bearer ${config.apiKey}`,
    'content-type': 'application/json',
    model: typeof config.model === 'string' && config.model !== '' && config.model !== SPEECH_DEFAULTS.model
      ? config.model
      : SPEECH_FISH_MODEL,
  };
  /* Direct unless the config names a proxy; `'env'` is the opt-in for reading
     HTTPS_PROXY/NO_PROXY, so a machine-wide setting can never silently hijack
     a voice call. */
  const configuredProxy = typeof config.proxy === 'string' ? config.proxy.trim() : '';
  const proxy = injected === true
    ? ''
    : (configuredProxy === 'env' ? proxyForUrl(url) : configuredProxy);
  const call = proxy === ''
    ? fetchImpl
    : (target, init) => proxyFetch(target, init, proxy, timeoutMs);
  /* The same budget as the direct path; the tunnel and the provider share it. */
  const budget = Math.max(1, timeoutMs);
  let timer = null;
  try {
    const work = call(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'AbortError' })), budget);
      if (typeof timer.unref === 'function') timer.unref();
    });
    const response = await Promise.race([work, timeout]);
    if (response?.ok !== true) {
      const detail = typeof response?.text === 'function'
        ? String(await response.text().catch(() => '')).slice(0, 200)
        : '';
      return { ok: false, code: 'E_SPEAK_HTTP', reason: `HTTP ${response?.status ?? '?'}${detail === '' ? '' : ` ${detail}`}` };
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) return { ok: false, code: 'E_SPEAK_NO_AUDIO', reason: 'the provider returned empty audio' };
    const header = typeof response.headers?.get === 'function' ? response.headers.get('content-type') : '';
    const contentType = typeof header === 'string' && header !== ''
      ? header
      : format === 'wav' ? 'audio/wav' : 'audio/mpeg';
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
