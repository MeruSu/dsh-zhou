/**
 * `/meru-temp/*` — the temporary-queue facts the chat header capsule asks for.
 *
 * The capsule used to answer "is this Session temporary?" from a `localStorage`
 * map written by the capsule itself. That map is not the queue: the queue is
 * `storages/temp-pending.json`, which the sweeper reads and `session/created`
 * writes. Two consequences, both wrong: a Session enrolled by the Host (a
 * subagent, a `temp` preset) never showed as temporary, and pressing
 * "permanent" only deleted a local mark while the Host kept the row and swept
 * it anyway. This module is the read/write seam so the browser can stop
 * guessing, and `localStorage` can be demoted to an offline cache.
 *
 * It owns no policy: which Sessions enter the table is decided by
 * `temp-archive.js` (`recordCreated`), and when they leave it by `sweepOnce`.
 *
 * @module dsh-zhou/temp-queue-host
 */

import { addPending, pendingPath, readPending, removePending } from './lib/chief/temp-pending.js';
import { DEFAULT_CONFIG, normalizeConfig, readSweepSettings, sweepConfigPath } from './temp-archive.js';

/** Largest request body the mark route accepts. */
const BODY_LIMIT = 4 * 1024;

/** `<DSH_HOME>`, or `''` when it is unknown — same rule as speak-host.js. */
function homeOf() {
  const home = process.env.DSH_HOME;
  return typeof home === 'string' && home !== '' ? home : '';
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

/** Read a small JSON body; `null` means "not JSON", never an exception. */
function readJson(req, limit = BODY_LIMIT) {
  return new Promise((done) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { done(null); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') { done({}); return; }
      try { done(JSON.parse(text)); } catch { done(null); }
    });
    req.on('error', () => done(null));
  });
}

/** The live sweep settings, or the shipped defaults when the file is unreadable. */
async function settingsOf(home) {
  const defaults = normalizeConfig(DEFAULT_CONFIG);
  try {
    const read = await readSweepSettings({ file: sweepConfigPath('', home || process.cwd()), defaults });
    return read?.settings ?? defaults;
  } catch {
    return defaults;
  }
}

/** One row of the table, or `undefined`. */
async function entryOf(file, sessionId) {
  const table = await readPending(file);
  if (table.ok !== true) return { table, entry: undefined };
  return { table, entry: table.entries.find((row) => row.sessionId === sessionId) };
}

/**
 * The routes live on the host's web server, so the service must be named here.
 *
 * Cordis refuses `ctx.webServer` from a plugin that does not declare it —
 * "cannot get property `webServer` without inject" — and the Host then shows
 * this row as 异常 while every route silently stays unregistered. 3.24.0 shipped
 * without this line; the capsule kept falling back to `localStorage`.
 */
export const inject = ['webServer'];

export function apply(ctx) {
  const home = homeOf();
  const file = pendingPath(home || process.cwd());

  // `state`: one Session's answer. `temp` is the Host's, not the browser's.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-temp/state',
    handler: async (req, res) => {
      try {
        const sessionId = (queryOf(req).get('id') ?? '').trim();
        if (sessionId === '') {
          json(res, 400, { ok: false, code: 'E_TEMP_BAD_REQUEST', message: 'id is required' });
          return;
        }
        const settings = await settingsOf(home);
        const { table, entry } = await entryOf(file, sessionId);
        if (table.ok !== true) {
          json(res, 503, {
            ok: false,
            code: 'E_TEMP_TABLE_UNREADABLE',
            message: table.error ?? table.reason ?? 'the queue could not be read',
            idleHours: settings.idleHours,
            enabled: settings.enabled,
          });
          return;
        }
        json(res, 200, {
          ok: true,
          sessionId,
          temp: entry !== undefined,
          reason: entry?.reason ?? '',
          addedAt: typeof entry?.addedAt === 'number' ? entry.addedAt : 0,
          minutes: typeof entry?.minutes === 'number' ? entry.minutes : 0,
          idleHours: settings.idleHours,
          sweepMinutes: settings.sweepMinutes,
          enabled: settings.enabled,
          source: 'host',
        });
      } catch (error) {
        json(res, 500, {
          ok: false,
          code: 'E_TEMP_ROUTE_FAILED',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));

  // `mark`: the user's click, written to the queue the sweeper actually reads.
  // Marking permanent is a delete from the table, which is the only way to keep
  // the sweeper away — a local-only mark never did that.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-temp/mark',
    handler: async (req, res) => {
      try {
        const body = await readJson(req);
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
        if (sessionId === '' || typeof body?.temp !== 'boolean') {
          json(res, 400, { ok: false, code: 'E_TEMP_BAD_REQUEST', message: 'sessionId and a boolean temp are required' });
          return;
        }
        const minutes = Number.isFinite(Number(body?.minutes)) && Number(body.minutes) > 0
          ? Math.round(Number(body.minutes))
          : undefined;
        const outcome = body.temp
          ? await addPending(file, { sessionId, reason: 'manual', ...(minutes === undefined ? {} : { minutes }) })
          : await removePending(file, sessionId);
        if (outcome.ok !== true) {
          json(res, 503, {
            ok: false,
            code: body.temp ? 'E_TEMP_MARK_FAILED' : 'E_TEMP_UNMARK_FAILED',
            message: outcome.error ?? outcome.reason ?? 'the queue could not be written',
          });
          return;
        }
        const settings = await settingsOf(home);
        json(res, 200, {
          ok: true,
          sessionId,
          temp: body.temp,
          reason: body.temp ? (outcome.entry?.reason ?? 'manual') : '',
          idleHours: settings.idleHours,
          enabled: settings.enabled,
          source: 'host',
        });
      } catch (error) {
        json(res, 500, {
          ok: false,
          code: 'E_TEMP_ROUTE_FAILED',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));
}
