/**
 * `/meru-speak/*` — the nine routes the browser half needs.
 *
 * The Host owns the key, the network and the transcript; the browser owns the
 * queue, the priorities and the interrupt protocol. That split is why these
 * routes are so thin: each one either reports the configuration (never the key),
 * hands over the next queued sentence, answers a question about one Session's
 * ledger (`message`, `hot`), or takes a report on how one clip ended.
 *
 * `GET /meru-speak/pending` is a *mailbox* read, not a queue read: the browser
 * asks "anything for me?" on its own timer, and the item is removed from the
 * Host the moment it is handed over. A lost answer therefore loses that one
 * sentence instead of replaying it an hour later.
 *
 * @module dsh-zhou/speak-host
 */

import { SPEECH_STREAM } from './lib/chief/speech.js';
import { sharedSpeechRuntime } from './lib/chief/speech-runtime.js';
import { readSessionMessages, assistantTextById, findAssistantText, hotnessOf } from './lib/chief/transcript.js';
import { createSessionIndex } from './lib/chief/session-index.js';
import { streamSummary, summaryModeFor, summarySettings } from './lib/chief/summarize.js';

// `sharedSpeechRuntime` is the module-level singleton, so the same runtime that
// `mps_speak` enqueues into is the one these routes drain. Importing it here is
// what makes the two halves one process instead of two memories.
function runtimeOf() {
  const home = process.env.DSH_HOME ?? process.cwd();
  return sharedSpeechRuntime({
    home: () => home,
    warn: (line) => console.warn(line),
    fetchImpl: globalThis.fetch,
  });
}

/** Largest request body the two write routes accept. */
const BODY_LIMIT = 16 * 1024;

/** The home the ledger lives under, or `''` when it is unknown. */
function homeOf() {
  const home = process.env.DSH_HOME;
  return typeof home === 'string' && home !== '' ? home : '';
}

/**
 * One ledger index per process. `mps_speak`'s auto-read and the play button's
 * owner lookup share it, so the second question about a Session costs nothing.
 */
let sharedIndex;
function indexOf() {
  if (sharedIndex !== undefined && sharedIndex.home === homeOf()) return sharedIndex.index;
  const home = homeOf();
  const index = createSessionIndex({ home: () => home });
  sharedIndex = { home, index };
  return index;
}

function queryOf(req) {
  try {
    return new URL(req.url ?? '/', 'http://localhost').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function empty(res, status) {
  res.writeHead(status, { 'cache-control': 'no-store' });
  res.end();
}

/** Read a small JSON body; `null` means "not JSON", never an exception. */
function readJson(req, limit = BODY_LIMIT) {
  return new Promise((done) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        done(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        done(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        done(null);
      }
    });
    req.on('error', () => done(null));
  });
}

export function apply(ctx) {
  // `message`: one assistant message's text, read from the Session's ledger.
  // The play button gets a `messageId` and nothing else, and the Chat snapshot's
  // node shape is not a contract we get to rely on — the ledger is.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/message',
    handler: async (req, res) => {
      try {
        const query = queryOf(req);
        const sessionId = query.get('session') ?? '';
        const messageId = query.get('message') ?? '';
        if (sessionId === '' || messageId === '') {
          json(res, 400, { ok: false, code: 'E_SPEAK_ARGS', text: '', message: 'session and message are required' });
          return;
        }
        const home = homeOf();
        if (home === '') {
          json(res, 200, { ok: false, code: 'E_SPEAK_CONFIG', text: '', message: 'DSH_HOME is unknown' });
          return;
        }
        const read = readSessionMessages(home, sessionId);
        if (read.ok !== true) {
          json(res, 200, { ok: false, code: read.code ?? 'E_TRANSCRIPT_NO_LEDGER', text: '' });
          return;
        }
        /* The tail answers for a recent message and costs 30 ms; a message older
           than the 400-frame window needs the deep walk. This is the difference
           between "the button works after five turns" and "the button works": a
           long Session buries the tail a couple of hours in. */
        const tailText = assistantTextById(read.messages, messageId);
        if (tailText !== '') {
          json(res, 200, { ok: true, text: tailText, deep: false });
          return;
        }
        const deep = findAssistantText(home, sessionId, messageId);
        json(res, 200, { ok: deep.ok === true, text: deep.text, deep: true, frames: deep.frames, code: deep.ok === true ? undefined : deep.code });
      } catch (error) {
        json(res, 200, { ok: false, code: 'E_SPEAK_MESSAGE', text: '', message: String(error?.message ?? error) });
      }
    },
  }), 'speak-host: message')

  // `hot`: is this Session worth speaking unasked? Counted from the ledger, where
  // a human message is the one whose `source.kind` is `user`.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/hot',
    handler: async (req, res) => {
      try {
        const query = queryOf(req);
        const sessionId = query.get('session') ?? '';
        if (sessionId === '') {
          json(res, 400, { ok: false, code: 'E_SPEAK_ARGS', hot: false, message: 'session is required' });
          return;
        }
        const home = homeOf();
        if (home === '') {
          json(res, 200, { ok: false, code: 'E_SPEAK_CONFIG', hot: false, message: 'DSH_HOME is unknown' });
          return;
        }
        const count = Number(query.get('hotCount'));
        const minutes = Number(query.get('hotMinutes'));
        const read = readSessionMessages(home, sessionId);
        if (read.ok !== true) {
          json(res, 200, { ok: false, code: read.code ?? 'E_TRANSCRIPT_NO_LEDGER', hot: false });
          return;
        }
        const verdict = hotnessOf(read.messages, {
          hotCount: Number.isFinite(count) && count >= 1 ? count : 7,
          hotMinutes: Number.isFinite(minutes) && minutes >= 1 ? minutes : 30,
        });
        json(res, 200, { ok: true, ...verdict });
      } catch (error) {
        json(res, 200, { ok: false, code: 'E_SPEAK_HOT', hot: false, message: String(error?.message ?? error) });
      }
    },
  }), 'speak-host: hot')

  // `new`: what did any Session answer since <ts>?
  //
  // Auto-read cannot live on the message component any more: that component only
  // mounts while its Session is open, so a page sitting on the Session list never
  // spoke. The browser now polls this route on a timer and plays the newest
  // answer only — a machine that was closed for an hour gets one sentence, not
  // an hour of backlog. Filtering (speech on, not muted, Session is hot) happens
  // here, where the ledger and the configuration both are.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/new',
    handler: async (req, res) => {
      try {
        const query = queryOf(req);
        const raw = query.get('since');
        const since = raw === null || raw === '' ? 0 : Number(raw);
        if (Number.isFinite(since) !== true || since < 0) {
          json(res, 400, { ok: false, code: 'E_SPEAK_ARGS', items: [], message: 'since must be epoch milliseconds' });
          return;
        }
        const home = homeOf();
        if (home === '') {
          json(res, 200, { ok: false, code: 'E_SPEAK_CONFIG', items: [] });
          return;
        }
        const config = runtimeOf().publicConfig();
        if (config.enabled !== true) {
          json(res, 200, { ok: true, enabled: false, items: [], now: Date.now() });
          return;
        }
        const count = Number(query.get('hotCount'));
        const minutes = Number(query.get('hotMinutes'));
        const items = indexOf().newestSince(since, {
          now: Date.now(),
          hotCount: Number.isFinite(count) && count >= 1 ? count : undefined,
          hotMinutes: Number.isFinite(minutes) && minutes >= 1 ? minutes : undefined,
          muted: Array.isArray(config.mutedSessions) ? config.mutedSessions : [],
        });
        json(res, 200, { ok: true, enabled: true, items, now: Date.now() });
      } catch (error) {
        json(res, 200, { ok: false, code: 'E_SPEAK_NEW', items: [], message: String(error?.message ?? error) });
      }
    },
  }), 'speak-host: new')

  // `owner`: which Session does this assistant message belong to?
  //
  // The play button's slot hands over a `messageId` and nothing else, and the
  // slot's props are not a contract we can extend. So the Host answers "whose is
  // this?" from the ledger index — newest ledger first, stop at the first hit.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/owner',
    handler: async (req, res) => {
      try {
        const query = queryOf(req);
        const messageId = query.get('message') ?? '';
        if (messageId === '') {
          json(res, 400, { ok: false, code: 'E_SPEAK_ARGS', sessionId: '', message: 'message is required' });
          return;
        }
        const home = homeOf();
        if (home === '') {
          json(res, 200, { ok: false, code: 'E_SPEAK_CONFIG', sessionId: '' });
          return;
        }
        const verdict = indexOf().ownerOf(messageId);
        json(res, 200, {
          ok: verdict.sessionId !== '',
          sessionId: verdict.sessionId,
          scanned: verdict.scanned,
          cached: verdict.cached,
        });
      } catch (error) {
        json(res, 200, { ok: false, code: 'E_SPEAK_OWNER', sessionId: '', message: String(error?.message ?? error) });
      }
    },
  }), 'speak-host: owner')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/config',
    handler: async (_req, res) => {
      try { json(res, 200, { ok: true, ...runtimeOf().publicConfig() }) }
      catch (error) { json(res, 200, { ok: false, error: String(error?.message ?? error) }) }
    },
  }), 'speak-host: config')

  // Two callers meet here: the play button sends the sentence it already has, and
  // `mps_speak` never comes through this route at all — it queues on the Host side
  // and the browser picks the item up from /pending.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/synthesize',
    handler: async (req, res) => {
      const body = await readJson(req);
      if (body === null || typeof body.text !== 'string' || body.text.trim() === '') {
        json(res, 400, { ok: false, code: 'E_SPEAK_TEXT', message: 'text is required' });
        return;
      }
      try {
        const audio = await runtimeOf().speak(body.text, body.voice);
        if (audio.ok !== true) {
          // The reason is a code plus a short message; neither can contain the key.
          json(res, 200, { ok: false, code: audio.code, reason: audio.reason ?? '' });
          return;
        }
        res.writeHead(200, {
          'content-type': audio.contentType,
          'content-length': String(audio.bytes.length),
          'cache-control': 'no-store',
          'x-speak-cached': audio.cached === true ? '1' : '0',
        });
        res.end(audio.bytes);
      } catch (error) {
        json(res, 200, { ok: false, code: 'E_SPEAK_INTERNAL', reason: String(error?.message ?? error) });
      }
    },
  }), 'speak-host: synthesize')

  // The streaming twin of /synthesize: the sentence is synthesised as PCM and
  // forwarded chunk by chunk, so the browser can start playing in about a second
  // instead of after the last character (3.3 s for 45 characters, measured
  // 2026-12-06). Opening the SSE by hand keeps the Host out of the audio path.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/stream',
    handler: async (req, res) => {
      const body = await readJson(req);
      if (body === null || typeof body.text !== 'string' || body.text.trim() === '') {
        json(res, 400, { ok: false, code: 'E_SPEAK_TEXT', message: 'text is required' });
        return;
      }
      // A closed page is a cancelled request: stop paying the provider for it.
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const send = (value) => {
        try { res.write(`data: ${JSON.stringify(value)}\n\n`) } catch { /* the page is gone */ }
      };
      try {
        const result = await runtimeOf().streamSpeech(body.text, body.voice, async (bytes) => {
          send({ sampleRate: SPEECH_STREAM.sampleRate, channels: SPEECH_STREAM.channels, audio: bytes.toString('base64') });
        }, abort.signal);
        if (result.ok !== true) send({ error: result.code ?? 'E_SPEAK_INTERNAL', reason: result.reason ?? '' });
        else send({ done: true, chunks: result.chunks });
      } catch (error) {
        send({ error: 'E_SPEAK_INTERNAL', reason: String(error?.message ?? error) });
      } finally {
        try { res.end() } catch { /* already closed */ }
      }
    },
  }), 'speak-host: stream')

  // 3.22.0: "用人话总结" before speaking. One model request, streamed back as
  // whole sentences so the browser can start the first clip while the model is
  // still writing. The model is the Host's own default — no second key, no
  // provider of our own.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/summary',
    handler: async (req, res) => {
      const body = await readJson(req);
      if (body === null || typeof body.text !== 'string' || body.text.trim() === '') {
        json(res, 400, { ok: false, code: 'E_SPEAK_TEXT', message: 'text is required' });
        return;
      }
      const config = runtimeOf().publicConfig();
      const settings = summarySettings(runtimeOf().readConfig());
      const voice = typeof body.voice === 'string' ? body.voice : '';
      const mode = summaryModeFor(voice, runtimeOf().readConfig());
      if (settings.enabled !== true) {
        json(res, 200, { ok: true, enabled: false, sentences: [], mode });
        return;
      }
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      const send = (value) => {
        try { res.write(`data: ${JSON.stringify(value)}\n\n`) } catch { /* the page is gone */ }
      };
      /* The first event names the mode, so the browser knows whether to play
         sentence by sentence or wait for the whole text. */
      send({ mode, enabled: true });
      const llm = typeof ctx.get === 'function' ? ctx.get('llm', false) : undefined;
      const defaultModel = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel', false) : undefined;
      let selection;
      try { selection = defaultModel?.currentSelection?.() } catch (error) { selection = undefined; }
      let index = 0;
      try {
        const result = await streamSummary({
          llm,
          selection,
          text: body.text,
          settings,
          signal: abort.signal,
          onSentence: (sentence) => {
            index += 1;
            send({ sentence, index });
          },
        });
        if (result.ok !== true) send({ error: result.code ?? 'E_SUMMARY_MODEL', ms: result.ms ?? 0, mode, enabled: true });
        else {
          send({
            done: true,
            enabled: true,
            sentences: result.sentences,
            chars: result.chars,
            truncated: result.truncated === true,
            ms: result.ms,
            mode,
            provider: typeof selection?.provider === 'string' ? selection.provider : '',
            model: typeof selection?.model === 'string' ? selection.model : '',
          });
        }
      } catch (error) {
        send({ error: 'E_SUMMARY_INTERNAL', ms: 0, mode, reason: String(error?.message ?? error) });
      } finally {
        try { res.end() } catch { /* already closed */ }
      }
    },
  }), 'speak-host: summary')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/pending',
    handler: async (_req, res) => {
      const item = runtimeOf().takeNext();
      // 204 rather than 200-with-null: the browser polls this on a timer, and a
      // 204 is the cheapest "nothing to do" answer there is.
      if (item === null) { empty(res, 204); return }
      json(res, 200, { ok: true, item });
    },
  }), 'speak-host: pending')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/report',
    handler: async (req, res) => {
      const body = await readJson(req);
      if (body === null) { json(res, 400, { ok: false, code: 'E_SPEAK_BAD_REPORT' }); return }
      const outcome = runtimeOf().report({
        id: body.id,
        status: body.status,
        playedMs: body.playedMs,
        reason: body.reason,
      });
      // An unknown id is not a bad request: a page reload legitimately forgets
      // what it was playing, and the runtime already treats it as "ignored".
      json(res, 200, outcome);
    },
  }), 'speak-host: report')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-speak/mute',
    handler: async (req, res) => {
      const body = await readJson(req);
      if (body === null || typeof body.sessionId !== 'string' || body.sessionId === '') {
        json(res, 400, { ok: false, code: 'E_SPEAK_BAD_SESSION' });
        return;
      }
      const outcome = runtimeOf().setMuted(body.sessionId, body.muted === true);
      json(res, outcome.ok === true ? 200 : 500, outcome);
    },
  }), 'speak-host: mute')
}

export const inject = ['webServer'];
