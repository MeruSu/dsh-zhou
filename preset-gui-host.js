/**
 * `/meru-preset/*` — the two routes behind the preset chip in the chat header.
 *
 * The browser cannot call an Agent tool, so a user's click has to reach the
 * Host over HTTP. This module is the translation: it only reads the roster and
 * waits for the target to stop running; the actual ledger write is
 * `lib/chief/preset-apply.js`, the same function `mps_set_preset` calls. Two
 * entry points, one write path — that is the whole point of the split.
 *
 * The caller is a human, not an Agent, so the `E_PRESET_SELF` rule (an Agent
 * may not change its own preset) does not apply. The "do not write while a
 * turn is running" rule DOES: instead of refusing, the route polls the target
 * and writes as soon as it is idle, up to 30 seconds; after that it fails with
 * zero bytes written rather than queueing the work silently.
 *
 * @module dsh-zhou/preset-gui-host
 */

import { activeCore } from './lib/chief/index.js';
import { applyPreset } from './lib/chief/preset-apply.js';

/** Largest request body the write route accepts. */
const BODY_LIMIT = 8 * 1024;

/** How long a `POST set` may wait for the target to finish its turn. */
const DEFAULT_WAIT_MS = 30000;

/** How often the target is re-asked while waiting. */
const POLL_MS = 700;

/**
 * Candidates used when the preset registry cannot be read. Kept in the order
 * the shipped presets are usually listed, so the form is never empty.
 *
 * 3.34.7: this list is the set of presets that actually exist on a desktop
 * install — the three the Host ships and the profile enables (`standard`,
 * `ptc`, `minimal`), the Host's registry default (`cordis`), and the one
 * preset this bundle still defines (`temp`). The six 六官 are gone; listing
 * them here only offered a user a preset that no longer exists, and the write
 * would then be refused by the Host's own lookup.
 */
const FALLBACK_PRESETS = [
  'standard',
  'cordis',
  'temp',
  'ptc',
  'minimal',
];

/**
 * Display-name supplements for the presets the Host ships, keyed by id.
 *
 * 3.36.5: the list used to show bare ids (`standard`, `chat`, …), which tells a
 * reader nothing. These names are **display only** — nothing here is ever
 * written back; a write always sends the id, because that is the only thing the
 * Host's own lookup accepts. An id missing from this table is shown as itself
 * rather than given an invented name: a wrong name is worse than a bare id.
 */
const KERNEL_NAMES = Object.freeze({
  standard: '标准模式',
  chat: '聊天模式',
  ptc: 'PTC 模式',
  minimal: '极简模式',
  cordis: '创造模式',
  temp: '临时模式',
});

/**
 * `id` plus a human name when one is known, otherwise just `id`.
 * @param {string} id - the preset id, which is also what a write sends.
 * @param {string} [name] - the registry's own name for it, if it gave one.
 * @returns {string} the label shown in the form.
 */
function presetLabel(id, name) {
  if (typeof name === 'string' && name !== '' && name !== id) return `${id} ${name}`;
  const known = KERNEL_NAMES[id];
  return typeof known === 'string' && known !== '' ? `${id} ${known}` : id;
}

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

function clamp(value, low, high) {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/** `setTimeout` as a promise. Deliberately ref'd: a request is waiting on it. */
function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/** One row of the roster, archived included, or `undefined`. */
async function rowOf(core, sessionId) {
  try {
    const table = await core.listSessions({ limit: 500, includeArchived: true });
    const rows = Array.isArray(table?.entries) ? table.entries : [];
    return rows.find((row) => row?.sessionId === sessionId);
  } catch {
    return undefined;
  }
}

/**
 * `true` / `false` / `null` — `null` means the Host did not answer in time and
 * the caller must treat it as "still running" (fail-closed).
 */
async function busyOf(core, sessionId, row) {
  if (typeof core?.isRunning !== 'function') return null;
  try {
    const answer = await core.isRunning(sessionId, row);
    if (answer === true || answer === false) return answer;
    return null;
  } catch {
    return null;
  }
}

/**
 * The preset registry, as `[{id, label}]`. Falls back to the shipped list and
 * says which answer this is, so the form can be honest about it.
 */
async function presetsOf(ctx) {
  let list = null;
  try {
    const service = ctx.get('agentPresets', false);
    const raw = typeof service?.list === 'function' ? await service.list() : service?.presets;
    if (Array.isArray(raw) && raw.length > 0) list = raw;
  } catch { /* registry unreadable: fall back */ }
  if (list !== null) {
    const presets = list
      .map((item) => {
        if (typeof item === 'string') return { id: item, label: presetLabel(item) };
        const id = typeof item?.id === 'string' ? item.id : '';
        if (id === '') return null;
        const name = typeof item?.name === 'string' && item.name !== ''
          ? item.name
          : (typeof item?.label === 'string' && item.label !== '' ? item.label : '');
        return { id, label: presetLabel(id, name) };
      })
      .filter((item) => item !== null);
    if (presets.length > 0) return { presets, source: 'registry' };
  }
  return { presets: FALLBACK_PRESETS.map((id) => ({ id, label: presetLabel(id) })), source: 'fallback' };
}

export function apply(ctx) {
  // `list`: what the form shows before the user picks anything — the current
  // preset, whether the target is mid-turn, and the candidates.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-preset/list',
    handler: async (req, res) => {
      try {
        const query = queryOf(req);
        const sessionId = (query.get('sessionId') ?? '').trim();
        if (sessionId === '') {
          json(res, 400, { ok: false, code: 'E_PRESET_BAD_REQUEST', message: 'sessionId is required' });
          return;
        }
        const core = activeCore();
        const row = core === undefined ? undefined : await rowOf(core, sessionId);
        const { presets, source } = await presetsOf(ctx);
        const busy = core === undefined ? null : await busyOf(core, sessionId, row);
        json(res, 200, {
          ok: true,
          sessionId,
          title: typeof row?.name === 'string' ? row.name : '',
          current: typeof row?.preset === 'string' ? row.preset : '',
          source,
          busy,
          effective: 'next-open',
          presets,
        });
      } catch (error) {
        json(res, 500, {
          ok: false,
          code: 'E_PRESET_ROUTE_FAILED',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));

  // `set`: the user's click. Waits for the target to leave its turn, then hands
  // the write to `applyPreset` — this route never touches the ledger itself.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-preset/set',
    handler: async (req, res) => {
      try {
        const body = await readJson(req, BODY_LIMIT);
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
        const preset = typeof body?.preset === 'string' ? body.preset.trim() : '';
        if (sessionId === '' || preset === '') {
          json(res, 400, { ok: false, code: 'E_PRESET_BAD_REQUEST', message: 'sessionId and preset are required' });
          return;
        }
        const core = activeCore();
        if (core === undefined) {
          json(res, 503, { ok: false, code: 'E_PRESET_NO_CORE', message: 'chief core is not mounted in this Host yet' });
          return;
        }
        const waitMs = body?.waitMs === undefined ? DEFAULT_WAIT_MS : clamp(Number(body.waitMs), 0, DEFAULT_WAIT_MS);
        const deadline = Date.now() + waitMs;
        const started = Date.now();
        let row;
        let busy;
        for (;;) {
          // The row is re-read every round: `preset`, `state` and `cwd` all
          // change while a turn runs, and a stale row would make the receipt
          // disagree with what is on disk.
          row = await rowOf(core, sessionId);
          busy = await busyOf(core, sessionId, row);
          // Only `false` may proceed; `null` is "the Host did not say", which is
          // treated as running so a switch never lands mid-turn.
          if (busy === false) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            json(res, 200, {
              ok: false,
              code: 'E_PRESET_STILL_RUNNING',
              wrote: false,
              waitedMs: Date.now() - started,
              sessionId,
              from: typeof row?.preset === 'string' ? row.preset : '',
              to: preset,
              via: 'user',
              note: '目标还在跑这一轮，稍后再点。没有写入任何字节。',
            });
            return;
          }
          // Wake on the deadline itself rather than oversleeping it: the last
          // probe lands as close to 30 s as a 700 ms poll allows.
          await sleep(Math.min(POLL_MS, remaining));
        }
        const waitedMs = Date.now() - started;
        const from = typeof row?.preset === 'string' ? row.preset : '';
        if (row?.state === 'archived') {
          json(res, 200, {
            ok: false,
            code: 'E_PRESET_ARCHIVED',
            wrote: false,
            waitedMs,
            sessionId,
            from,
            to: preset,
            via: 'user',
            note: '目标已归档，归档的会话不换预设。',
          });
          return;
        }
        if (from === preset) {
          json(res, 200, {
            ok: true,
            sessionId,
            title: typeof row?.name === 'string' ? row.name : '',
            from,
            to: preset,
            noChange: true,
            applied: false,
            wrote: false,
            waitedMs,
            effective: 'next-open',
            via: 'user',
            note: `记录里本来就是 ${preset}，未写入任何字节。`,
          });
          return;
        }
        const entry = row ?? { sessionId };
        // `applyPreset` is async (a live flush awaits the Host): without this
        // await the receipt would spread a Promise and report `wrote: false`
        // for a write that did land.
        const result = await applyPreset({
          core,
          ctx,
          entry: { ...entry, title: entry.title ?? entry.name },
          sessionId,
          from,
          to: preset,
          dryRun: false,
          callerLabel: 'user',
          home: homeOf() === '' ? undefined : homeOf(),
          running: false,
          warnings: [],
        });
        json(res, 200, { ...result, waitedMs, wrote: result?.applied === true, via: 'user' });
      } catch (error) {
        json(res, 500, {
          ok: false,
          code: 'E_PRESET_ROUTE_FAILED',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));
}

export const inject = ['webServer'];
