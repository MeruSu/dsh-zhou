/**
 * The mailbox seam behind `mps_mail`.
 *
 * This module ships **no endpoint, no credential and no service name**. A
 * mailbox is whatever answers the small HTTP contract below; where it lives is
 * configuration, not code. Resolution order, first non-empty wins:
 *
 *   1. the caller's `settings` argument (in practice: the plugin row `config`)
 *   2. `<DSH_HOME>/dsh-zhou/mail.json` — the file the host row seeds and the
 *      user edits; this is where a token belongs, never in this repository
 *   3. `MERU_MAIL_BASE` / `MERU_MAIL_TOKEN` in the environment
 *
 * Contract (all responses JSON, all failures `{ ok: false, code, message }`):
 *
 *   GET {base}/inbox?token=<token>&limit=<n>&unread=1
 *       → { ok: true, retentionDays: <n>, messages: [<summary>…] }
 *   GET {base}/message/<id>?token=<token>
 *       → { ok: true, message: { id, from_addr, to_addr, subject, received_at,
 *                                text, html, attachments, read_at } }
 *
 * A summary carries `id`, `from_addr`, `envelope_from`, `to_addr`, `subject`,
 * `received_at`, `snippet`, `size`, `read_at`; this module adds `from` (the
 * header sender), `envelopeFrom` and `forwardedFrom` (which mailbox forwarded
 * the copy, empty when the envelope does not say). A forwarder rewrites the
 * envelope but leaves `From` alone, so the two together are what tells a
 * forwarded message apart from a direct one. Anything speaking that shape
 * works: the Cloudflare Email-Routing + D1 worker in `Cloudflare/meru-mail/`
 * is one implementation, not the definition.
 *
 * @module dsh-zhou/chief/mail
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Shipped defaults; every field can be overridden by configuration. */
export const MAIL_DEFAULTS = Object.freeze({
  base: '',
  token: '',
  retentionDays: 7,
  timeoutMs: 15_000,
});

/** Largest `limit` a single listing may ask for. */
export const MAIL_LIMIT_MAX = 100;

/** Smallest useful `limit`. */
export const MAIL_LIMIT_MIN = 1;

/** Where the editable configuration file lives. */
export function mailConfigPath(home) {
  return join(home || process.cwd(), 'dsh-zhou', 'mail.json');
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Strip a trailing slash so `base + '/inbox'` never doubles it. */
function normalizeBase(value) {
  const base = trimmed(value).replace(/\/+$/, '');
  if (base === '') return '';
  return /^https?:\/\//i.test(base) ? base : `https://${base}`;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
}

/**
 * Coerce anything into a complete settings object.
 * Unknown keys are dropped: a typo in `mail.json` must not silently shadow a
 * real field, and the caller only ever sees this fixed shape.
 */
export function normalizeMailConfig(raw, fallback = MAIL_DEFAULTS) {
  const input = raw !== null && typeof raw === 'object' ? raw : {};
  // An empty string means "this layer says nothing", not "blank the field": a
  // shipped row config carries `base: ''` and must not erase what `mail.json`
  // holds.
  return {
    base: normalizeBase(trimmed(input.base) || fallback.base),
    token: trimmed(input.token) || trimmed(fallback.token),
    retentionDays: positiveInteger(input.retentionDays || fallback.retentionDays, fallback.retentionDays),
    timeoutMs: positiveInteger(input.timeoutMs || fallback.timeoutMs, fallback.timeoutMs),
  };
}

/** Read `mail.json`; a missing or broken file is not an error. */
async function readConfigFile(home) {
  try {
    const text = await readFile(mailConfigPath(home), 'utf8');
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Resolve the live settings.
 *
 * Layer order is deliberate: an explicit `config` from the plugin row wins over
 * the file so a profile can pin an endpoint, while the file stays the place a
 * human puts a secret (a token committed to `cordis.patch.yml` would be a
 * token committed to a public repository).
 *
 * @param {object} [options]
 * @param {string} [options.home] - `<DSH_HOME>`; defaults to `DSH_HOME`/cwd.
 * @param {object} [options.config] - the plugin row config, highest priority.
 * @param {NodeJS.ProcessEnv} [options.env] - defaults to `process.env`.
 * @returns {Promise<{base: string, token: string, retentionDays: number, timeoutMs: number, source: string}>}
 */
export async function readMailConfig(options = {}) {
  const home = trimmed(options.home) || trimmed(process.env.DSH_HOME) || process.cwd();
  const env = options.env ?? process.env;
  const file = await readConfigFile(home);
  const row = options.config !== null && typeof options.config === 'object' ? options.config : {};

  // Each layer fills only what it actually has, so a row carrying just `base`
  // does not blank a token that lives in the file.
  let merged = normalizeMailConfig(MAIL_DEFAULTS, MAIL_DEFAULTS);
  merged = normalizeMailConfig(envMail(env), merged);
  merged = normalizeMailConfig(file, merged);
  merged = normalizeMailConfig(row, merged);
  const source = trimmed(row.base) !== ''
    ? 'config'
    : trimmed(file.base) !== ''
      ? 'file'
      : trimmed(envMail(env).base) !== ''
        ? 'env'
        : 'none';
  return { ...merged, source };
}

function envMail(env) {
  return {
    base: typeof env.MERU_MAIL_BASE === 'string' ? env.MERU_MAIL_BASE : '',
    token: typeof env.MERU_MAIL_TOKEN === 'string' ? env.MERU_MAIL_TOKEN : '',
  };
}

/** True when a base and a token are both present. */
export function mailConfigured(settings) {
  return trimmed(settings?.base) !== '' && trimmed(settings?.token) !== '';
}

/** Stable refusal when the mailbox was never configured. */
function notConfigured() {
  return {
    ok: false,
    code: 'E_MAIL_NOT_CONFIGURED',
    message: 'No mailbox is configured. Set `base` and `token` in the plugin row config '
      + 'or in <DSH_HOME>/dsh-zhou/mail.json ({"base":"https://…","token":"…"}).',
  };
}

/** Build one URL without ever letting the token reach a log or an error. */
function urlOf(settings, path, params) {
  const url = new URL(`${settings.base}${path}`);
  url.searchParams.set('token', settings.token);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  return url;
}

/** Never echo the token back through an exception. */
function redact(text, token) {
  const message = typeof text === 'string' ? text : String(text);
  return token === '' ? message : message.split(token).join('<token>');
}

/**
 * One request against the mailbox, with the timeout and the failure shape the
 * tool contract promises.
 * @returns {Promise<{ok: true, body: object} | {ok: false, code: string, message: string}>}
 */
async function requestJson(settings, path, params, fetchImpl) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const url = urlOf(settings, path, params);
  let response;
  try {
    response = await doFetch(url.toString(), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(settings.timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ok: false,
      code: timeout ? 'E_MAIL_TIMEOUT' : 'E_MAIL_UNREACHABLE',
      message: redact(`The mailbox did not answer: ${reason}`, settings.token),
    };
  }
  const text = await response.text().catch(() => '');
  let body;
  try {
    body = text === '' ? {} : JSON.parse(text);
  } catch {
    return {
      ok: false,
      code: 'E_MAIL_NOT_JSON',
      message: `The mailbox answered ${response.status} with something that is not JSON.`,
    };
  }
  if (!response.ok) {
    const code = trimmed(body?.code) || `E_MAIL_HTTP_${response.status}`;
    const message = trimmed(body?.message) || `The mailbox refused the request with ${response.status}.`;
    return { ok: false, code, message: redact(message, settings.token) };
  }
  return { ok: true, body };
}

/**
 * List the mailbox, newest first.
 *
 * @param {object} settings - as returned by `readMailConfig`.
 * @param {object} [options]
 * @param {number} [options.limit] - 1..100, defaults to 10.
 * @param {boolean} [options.unread] - only messages never read.
 * @param {Function} [options.fetchImpl] - a seam for tests.
 */
/**
 * Which mailbox forwarded this copy, when the envelope says so.
 *
 * A forwarded message keeps the real sender in its `From` header; the envelope
 * carries the forwarder instead — Gmail rewrites it to
 * `user+caf_=dest=domain@gmail.com`, so the account before `+caf_` is the one
 * that forwarded it. Anything else falls back to "the envelope is not the
 * sender", which is the honest answer when we cannot name the box.
 *
 * @param {string} envelopeFrom
 * @param {string} from
 * @returns {string}
 */
export function forwardedFrom(envelopeFrom, from) {
  const sender = trimmed(from);
  // Older rows stored only the envelope in `from_addr`, so the rewrite is
  // looked for in both places before deciding there is no forwarder.
  for (const candidate of [trimmed(envelopeFrom), sender]) {
    if (candidate === '') continue;
    const gmail = candidate.match(/^([^@\s+]+)\+caf_[^@]*@([^@\s>]+)$/i);
    if (gmail) return `${gmail[1]}@${gmail[2]}`.toLowerCase();
  }
  const envelope = trimmed(envelopeFrom);
  if (envelope === '') return '';
  const bare = envelope.match(/[^<>\s]+@[^<>\s]+/);
  if (bare && sender.toLowerCase() !== bare[0].toLowerCase() && !sender.includes(bare[0])) {
    return bare[0].toLowerCase();
  }
  return '';
}

/**
 * @param {any} row
 */
function summaryOf(row) {
  const from = trimmed(row?.from_addr);
  const envelopeFrom = trimmed(row?.envelope_from);
  return {
    id: trimmed(row?.id),
    from,
    forwardedFrom: forwardedFrom(envelopeFrom, from),
    envelopeFrom,
    to: trimmed(row?.to_addr),
    subject: trimmed(row?.subject),
    receivedAt: trimmed(row?.received_at),
    snippet: trimmed(row?.snippet).slice(0, 300),
    size: Number.isFinite(Number(row?.size)) ? Number(row.size) : 0,
    readAt: trimmed(row?.read_at),
  };
}

export async function mailList(settings, options = {}) {
  if (!mailConfigured(settings)) return notConfigured();
  const limit = Math.min(MAIL_LIMIT_MAX, positiveInteger(options.limit, 10));
  const outcome = await requestJson(settings, '/inbox', {
    limit,
    unread: options.unread === true ? 1 : '',
  }, options.fetchImpl);
  if (outcome.ok !== true) return outcome;
  const messages = Array.isArray(outcome.body?.messages) ? outcome.body.messages : [];
  return {
    ok: true,
    count: messages.length,
    retentionDays: positiveInteger(outcome.body?.retentionDays, settings.retentionDays),
    messages: messages.map(summaryOf),
  };
}

/**
 * Read one message by id. Reading is what marks it read on the mailbox side;
 * this module never calls a second endpoint to do that.
 *
 * @param {object} settings
 * @param {string} id
 * @param {object} [options]
 * @param {Function} [options.fetchImpl]
 */
export async function mailRead(settings, id, options = {}) {
  if (!mailConfigured(settings)) return notConfigured();
  const messageId = trimmed(id);
  if (messageId === '') {
    return { ok: false, code: 'E_MAIL_BAD_REQUEST', message: 'An id is required to read one message.' };
  }
  const outcome = await requestJson(settings, `/message/${encodeURIComponent(messageId)}`, {}, options.fetchImpl);
  if (outcome.ok !== true) return outcome;
  const row = outcome.body?.message ?? {};
  const from = trimmed(row?.from_addr);
  const envelopeFrom = trimmed(row?.envelope_from);
  const attachments = Array.isArray(row?.attachments)
    ? row.attachments.map((item) => ({
      filename: trimmed(item?.filename),
      type: trimmed(item?.type),
      size: Number.isFinite(Number(item?.size)) ? Number(item.size) : 0,
    }))
    : [];
  return {
    ok: true,
    message: {
      id: trimmed(row?.id) || messageId,
      from,
      forwardedFrom: forwardedFrom(envelopeFrom, from),
      envelopeFrom,
      to: trimmed(row?.to_addr),
      subject: trimmed(row?.subject),
      receivedAt: trimmed(row?.received_at),
      text: typeof row?.text === 'string' ? row.text : '',
      html: typeof row?.html === 'string' ? row.html : '',
      attachments,
      readAt: trimmed(row?.read_at),
    },
  };
}
