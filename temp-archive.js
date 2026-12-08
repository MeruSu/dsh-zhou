/**
 * Pending-cleanup sweep (3.1.0).
 *
 * Two files, one rule each:
 *
 *  - `<DSH_HOME>/storages/temp-pending.json` — **who** may be cleaned. Nothing
 *    is cleaned unless it is in this table; `mps_keep` takes a Session out.
 *  - `<DSH_HOME>/storages/temp-sweep.json` — **when** and **how old**. Read
 *    before every sweep, so an edit takes effect on the next tick without a
 *    restart, and created with defaults on first run so there is something to
 *    edit. The values in `cordis.patch.yml` are only the first-run defaults:
 *    that file belongs to the package and is replaced on upgrade.
 *
 * One timer for the whole profile. It does **not** run at startup: the first
 * sweep lands `sweepMinutes` after the Host is up, which keeps a boot from
 * doing background work while everything else is still mounting.
 *
 * @module dsh-zhou/temp-archive
 */

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { appendDayLine, pruneDays } from './lib/chief/day-files.js';

import { addPending, pendingPath, readPending, recordPendingFailure, removePending } from './lib/chief/temp-pending.js';
import { applySubagentRemoval, planSubagentRemoval } from './lib/chief/subagent-removal.js';

/** Plugin name used by the bundle patch. */
export const name = 'temp-auto-archive';

/** Services needed to list Sessions, inspect them, and archive or remove them. */
export const inject = ['sessionController'];

/** First-run defaults; `temp-sweep.json` overrides all of them. */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  idleHours: 3,
  sweepMinutes: 10,
  logRetentionDays: 7,
  sweepFailureLimit: 3,
  logFile: '',
  configFile: '',
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * How old a Session header may be and still count as "born just now".
 *
 * `session/created` is not a birth notice: it fires every time the Host
 * instantiates a Session (a cold read, a restart, a schedule wake). A header
 * older than this window means the Session already existed, so enrolment is
 * skipped — otherwise a Session the user promoted out of `temp` would be put
 * back in the cleanup table on every boot.
 */
const FRESH_WINDOW_MS = 10 * MINUTE;

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Normalize one config object (either the cordis config or the JSON file).
 * @param {object} [raw] - config.
 * @returns {{enabled:boolean,idleHours:number,sweepMinutes:number,logRetentionDays:number,sweepFailureLimit:number,logFile:string,configFile:string}} settings.
 */
export function normalizeConfig(raw = {}) {
  const value = raw !== null && typeof raw === 'object' ? raw : {};
  return {
    enabled: value.enabled !== false,
    idleHours: positiveNumber(value.idleHours, DEFAULT_CONFIG.idleHours),
    sweepMinutes: Math.max(1, Math.round(positiveNumber(value.sweepMinutes, DEFAULT_CONFIG.sweepMinutes))),
    logRetentionDays: Math.max(1, positiveNumber(value.logRetentionDays, DEFAULT_CONFIG.logRetentionDays)),
    sweepFailureLimit: Math.min(20, Math.max(1, Math.round(positiveNumber(value.sweepFailureLimit, DEFAULT_CONFIG.sweepFailureLimit)))),
    logFile: typeof value.logFile === 'string' ? value.logFile.trim() : '',
    configFile: typeof value.configFile === 'string' ? value.configFile.trim() : '',
  };
}

/**
 * Where the user-editable sweep settings live.
 * @param {string} explicit - an explicit path, or ''.
 * @param {string} [home] - DSH home.
 * @returns {string} absolute path.
 */
export function sweepConfigPath(explicit, home = process.env.DSH_HOME ?? process.cwd()) {
  return explicit !== '' ? explicit : join(home, 'storages', 'temp-sweep.json');
}

/**
 * Resolve the log target for one DSH home.
 *
 * 3.3.0: the default became a DIRECTORY of day files —
 * `<DSH_HOME>/storages/temp-auto-archive/YYYY-MM-DD.log` — because deleting a
 * whole day is cheaper and safer than reading the file, filtering every line
 * and rewriting it (a rewrite that dies halfway loses the day it was
 * rewriting). An explicit `logFile` still means a single file and keeps the
 * old line-by-line behaviour, so nothing that configured it breaks.
 *
 * @param {string} logFile - explicit single file, or empty for the day directory.
 * @param {string} [home] - DSH home.
 * @returns {string} absolute file or directory path.
 */
export function resolveLogPath(logFile, home = process.env.DSH_HOME ?? process.cwd()) {
  // `logFile` reaches here straight from user config, so it can be missing,
  // undefined or blank. Only a real non-empty string means "one explicit file".
  return typeof logFile === 'string' && logFile !== ''
    ? logFile
    : join(home, 'storages', 'temp-auto-archive');
}

/**
 * Read the user-editable settings, creating the file with defaults when it is
 * missing. Never throws.
 *
 * @param {object} input - read input.
 * @param {string} input.file - settings path.
 * @param {object} input.defaults - normalized fallback settings.
 * @returns {Promise<{settings:object,created:boolean,reason:string,error?:string}>} settings plus how they were found.
 */
export async function readSweepSettings({ file, defaults }) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { settings: defaults, created: false, reason: 'read', error: String(error?.message ?? error) };
    }
    const seed = {
      enabled: defaults.enabled,
      sweepMinutes: defaults.sweepMinutes,
      idleHours: defaults.idleHours,
      logRetentionDays: defaults.logRetentionDays,
      sweepFailureLimit: defaults.sweepFailureLimit,
    };
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(seed, null, 2)}\n`, 'utf8');
      return { settings: defaults, created: true, reason: 'seeded' };
    } catch (writeError) {
      return { settings: defaults, created: false, reason: 'seed-failed', error: String(writeError?.message ?? writeError) };
    }
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { settings: defaults, created: false, reason: 'parse', error: String(error?.message ?? error) };
  }
  const normalized = normalizeConfig({ ...defaults, ...(data !== null && typeof data === 'object' ? data : {}) });
  return { settings: normalized, created: false, reason: 'ok' };
}

function oneLine(value, maximum = 200) {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/[\r\n\t]+/gu, ' ').trim();
  return flat.length > maximum ? `${flat.slice(0, maximum)}…` : flat;
}

/** Read one projection value from any of the shapes a list row may take. */
function cellOf(item, key) {
  const cell = item?.projections?.values?.[key]
    ?? item?.record?.rows?.[key]
    ?? item?.[key]
    ?? item?.header?.[key];
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'number') return String(cell);
  if (cell !== null && typeof cell === 'object' && typeof cell.val === 'string') return cell.val;
  return undefined;
}

function presetOf(item) {
  return cellOf(item, 'agentPreset');
}

/**
 * Parent Session of one row, when the row says it is a subagent. Empty string
 * means "not a subagent" — the sweep then archives instead of removing.
 * @param {object} item - list row.
 * @param {object} [agent] - live agent, when there is one.
 * @returns {string} parent session id, or ''.
 */
export function parentOf(item, agent) {
  const direct = cellOf(item, 'parentSession') ?? cellOf(item, 'parentSessionId') ?? '';
  if (direct !== '') return direct;
  const origin = cellOf(item, 'origin') ?? '';
  if (origin === 'subagent') {
    const fromHeader = agent?.session?.header?.parentSession;
    if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader;
  }
  const depth = cellOf(item, 'delegationDepth');
  if (depth !== undefined && Number(depth) > 0) {
    const fromHeader = agent?.session?.header?.parentSession;
    if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader;
  }
  return '';
}

/**
 * Last message time of one Session: the newest `user/message` event, live or
 * cold. Falls back to the list row's `updatedAt`, then reports which source
 * was used.
 * @param {object} ctx - Host context.
 * @param {string} sessionId - Session id.
 * @param {object} row - list row.
 * @returns {Promise<{at:number,source:string}>} timestamp and its origin.
 */
async function lastMessageAt(ctx, sessionId, row) {
  const live = ctx.get?.('sessions')?.get?.(sessionId);
  if (live !== undefined && typeof live.snapshotEvents === 'function') {
    const events = live.snapshotEvents();
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'user/message' && typeof event.time === 'number') {
        return { at: event.time, source: 'live-message' };
      }
    }
  }
  const query = ctx.get?.('sessionQuery');
  if (query !== undefined && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId);
      for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
        const event = snapshot.events[index];
        if (event?.type === 'user/message' && typeof event.time === 'number') {
          return { at: event.time, source: 'stored-message' };
        }
      }
    } catch {
      // A cold read can fail on legacy logs; the list row is still a usable bound.
    }
  }
  if (typeof row.updatedAt === 'number' && row.updatedAt > 0) return { at: row.updatedAt, source: 'list-updatedAt' };
  return { at: 0, source: 'unknown' };
}

/**
 * Append one line to today's log.
 *
 * The signature did not change when the target became a directory: roughly
 * thirty call sites say `await appendLine(logPath, lineFor({...}))` and none of
 * them had to be touched. A directory target means "today's file inside it"; a
 * file target means the old single-file behaviour.
 *
 * @param {string} logPath - directory of day files, or one explicit file.
 * @param {string} line - one line without the trailing newline.
 * @returns {Promise<string>} the file written.
 */
export async function appendLine(logPath, line, options = {}) {
  const target = isDirectoryTarget(logPath)
    ? await appendDayLine(logPath, 'log', line, options)
    : logPath;
  if (target !== logPath) return target;
  await mkdir(dirname(logPath), { recursive: true });
  await appendFile(logPath, `${line}\n`, 'utf8');
  return target;
}

/**
 * Is this log target a directory of day files, or one plain file?
 *
 * The default target has no extension; an explicitly configured `logFile`
 * virtually always has one (`.log`). Rather than guess from the string alone we
 * look at the disk: an existing directory wins, an existing file wins, and
 * anything else is decided by the name — no extension means directory.
 *
 * @param {string} logPath - resolved target.
 * @returns {boolean} true when day files live inside it.
 */
function isDirectoryTarget(logPath) {
  try {
    if (statSync(logPath).isDirectory()) return true;
  } catch { /* not there yet — fall through to the name rule */ }
  const name = basename(logPath);
  return !name.includes('.');
}

function lineFor({ tag, sessionId, preset, title, idleMinutes, rule, reason, final, now }) {
  const fields = [
    new Date(now).toISOString(),
    tag,
    `session=${sessionId}`,
    `preset=${preset ?? 'unknown'}`,
    `title=${oneLine(title) || '-'}`,
    `idleMinutes=${idleMinutes}`,
    `rule=${rule}`,
  ];
  if (reason !== undefined) fields.push(`reason=${reason}`);
  // `final=yes` is the one thing a log reader needs to tell "gave up" from
  // "will try again in ten minutes" (3.9.0): every other failure line means the
  // Session is still in the table and still worth another attempt.
  if (final === true) fields.push('final=yes');
  return fields.join('\t');
}

/**
 * Drop log entries older than the retention window.
 *
 * 3.3.0: a directory target deletes whole day files (see
 * `lib/chief/day-files.js`) and reports how many FILES went; a file target
 * keeps the original line-by-line rewrite and reports how many LINES went. The
 * signature did not change, so the two call sites — `sweepOnce`'s early return
 * and its tail — are untouched.
 *
 * @param {string} logPath - day-file directory, or one explicit log file.
 * @param {number} now - current epoch milliseconds.
 * @param {number} retentionDays - keep entries at least this recent.
 * @returns {Promise<number>} deleted files (directory) or dropped lines (file).
 */
export async function pruneLog(logPath, now, retentionDays) {
  if (isDirectoryTarget(logPath)) {
    const outcome = await pruneDays(logPath, 'log', { now, retentionDays });
    return outcome.deleted.length;
  }
  let text;
  try {
    text = await readFile(logPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  const cutoff = now - retentionDays * DAY;
  const kept = [];
  let dropped = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const at = Date.parse(line.slice(0, 24));
    if (Number.isFinite(at) && at < cutoff) {
      dropped += 1;
      continue;
    }
    kept.push(line);
  }
  if (dropped > 0) {
    const temporary = `${logPath}.tmp`;
    await writeFile(temporary, kept.length === 0 ? '' : `${kept.join('\n')}\n`, 'utf8');
    await rename(temporary, logPath);
  }
  return dropped;
}

/**
 * Count one failed attempt, and give up on a Session that keeps failing (3.9.0).
 *
 * Before 3.9.0 a failing Session was simply left in the table, so the next
 * sweep — ten minutes later — tried the exact same thing again, forever: the
 * field log showed five Sessions failing every round with `E_RM_NOT_SUBAGENT`
 * and no way out. The count lives in the table (`failures`), so a Host restart
 * does not reset it; at `sweepFailureLimit` the sweep writes one terminal line
 * (`final=yes`, reason starts with "gave up after") and takes the entry out.
 * The Session itself is left exactly as it was — giving up is a decision about
 * the table, never about the data.
 *
 * @param {object} input - what the log line needs, plus the failure detail.
 * @param {string} input.tag - `REMOVE-FAIL` or `ARCHIVE-FAIL`.
 * @param {string} input.logPath - log file.
 * @param {string} input.pendingFile - pending table path.
 * @param {object} input.settings - normalized sweep settings.
 * @param {string} input.sessionId - the Session that failed.
 * @param {string} [input.preset] - its preset.
 * @param {string} [input.title] - its title.
 * @param {number} input.idleMinutes - how long it had been idle.
 * @param {string} input.rule - which threshold applied.
 * @param {string} input.detail - the failure message.
 * @param {number} input.now - current epoch milliseconds.
 * @param {object} [input.logger] - Cordis logger.
 * @returns {Promise<{failures:number,givenUp:boolean}>} the count after this attempt.
 */
async function noteFailure({ tag, logPath, pendingFile, settings, sessionId, preset, title, idleMinutes, rule, detail, now, logger }) {
  const counted = await recordPendingFailure(pendingFile, sessionId, now);
  const failures = Number.isInteger(counted.failures) ? counted.failures : 1;
  const limit = settings.sweepFailureLimit;
  const givenUp = counted.listed === true && failures >= limit;
  const reason = givenUp
    ? `gave up after ${failures} attempt(s): ${oneLine(detail)}`
    : `attempt ${failures}/${limit}: ${oneLine(detail)}`;
  await appendLine(logPath, lineFor({ tag, sessionId, preset, title, idleMinutes, rule, reason, final: givenUp, now }));
  if (givenUp) await removePending(pendingFile, sessionId);
  if (typeof logger?.warn === 'function') {
    logger.warn(givenUp
      ? `temp-auto-archive: gave up on ${sessionId} after ${failures} attempt(s): ${oneLine(detail)}`
      : `temp-auto-archive: cannot ${tag === 'REMOVE-FAIL' ? 'remove' : 'archive'} ${sessionId} (attempt ${failures}/${limit}): ${oneLine(detail)}`);
  }
  return { failures, givenUp };
}

/**
 * One sweep: walk the pending table, decide each entry, clean the stale ones.
 *
 * Only entries in the table are considered. A Session that is running, has
 * mail waiting, or is already archived is skipped and left in the table for
 * the next sweep. A failed archive or removal is logged and left for the next
 * sweep — but only up to `sweepFailureLimit` times (3.9.0); after that the
 * failure is terminal, the log line says `final=yes`, and the entry leaves the
 * table so a doomed Session cannot be retried forever.
 *
 * @param {object} input - sweep input.
 * @param {object} input.ctx - Host context.
 * @param {object} input.settings - normalized config.
 * @param {number} input.now - current epoch milliseconds.
 * @param {string} input.logPath - log file.
 * @param {string} input.pendingFile - pending table path.
 * @param {object} [input.logger] - Cordis logger.
 * @returns {Promise<{archived:number,removed:number,skipped:number,failed:number}>} counters.
 */
export async function sweepOnce({ ctx, settings, now, logPath, pendingFile, logger }) {
  const result = { archived: 0, removed: 0, skipped: 0, failed: 0 };
  const table = await readPending(pendingFile);
  if (table.ok !== true) {
    const detail = table.error ?? table.reason;
    if (typeof logger?.error === 'function') logger.error(`temp-auto-archive: unreadable pending table (${table.reason}): ${detail}`);
    else logger?.warn?.(`temp-auto-archive: unreadable pending table (${table.reason}): ${detail}`);
    await appendLine(logPath, `${new Date(now).toISOString()}\tERROR\tsession=-\ttable=${pendingFile}\treason=${oneLine(String(detail))}`);
    return result;
  }
  if (table.entries.length === 0) {
    await pruneLog(logPath, now, settings.logRetentionDays);
    return result;
  }

  const registry = ctx.get?.('workspaceRegistry');
  const archivedIds = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [];
  const agents = ctx.get?.('agents');
  const listed = await ctx.sessionController.list({});
  const byId = new Map();
  for (const item of listed?.items ?? []) {
    if (typeof item?.sessionId === 'string') byId.set(item.sessionId, item);
  }

  for (const entry of table.entries) {
    const sessionId = entry.sessionId;
    const item = byId.get(sessionId);
    const preset = item === undefined ? undefined : presetOf(item);
    const title = typeof item?.title === 'string' ? item.title : undefined;
    const row = { updatedAt: typeof item?.updatedAt === 'number' ? item.updatedAt : 0 };
    const last = await lastMessageAt(ctx, sessionId, row);
    const idleMinutes = last.at === 0 ? 0 : Math.max(0, Math.round((now - last.at) / MINUTE));
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
    // `mps_temp` may give one Session its own idle threshold; everything else
    // follows the file-wide `idleHours`.
    const thresholdMinutes = typeof entry.minutes === 'number' && entry.minutes > 0
      ? entry.minutes
      : settings.idleHours * 60;
    const idleRule = typeof entry.minutes === 'number' && entry.minutes > 0
      ? `idle>${entry.minutes}m`
      : `idle>${settings.idleHours}h`;

    if (item === undefined && agent === undefined) {
      // Already gone: drop the row so the table does not grow forever.
      await removePending(pendingFile, sessionId);
      result.skipped += 1;
      await appendLine(logPath, lineFor({ tag: 'SKIP', sessionId, preset, title, idleMinutes, rule: idleRule, reason: 'unknown-session', now }));
      continue;
    }
    // Enrolment is about what the Session was born as; the sweep is about what it
    // is now. A Session created as `temp` and later given a real preset has been
    // taken into service by someone, so it leaves the table on the next tick and
    // is never archived. `is-temp` and `manual` rows are exempt: those are an
    // explicit request to clean this Session regardless of its preset.
    if (entry.reason === 'preset-temp' && typeof preset === 'string' && preset !== 'temp') {
      await removePending(pendingFile, sessionId);
      result.skipped += 1;
      await appendLine(logPath, lineFor({ tag: 'SKIP', sessionId, preset, title, idleMinutes, rule: idleRule, reason: 'promoted', now }));
      continue;
    }
    if (archivedIds.includes(sessionId)) {
      result.skipped += 1;
      await appendLine(logPath, lineFor({ tag: 'SKIP', sessionId, preset, title, idleMinutes, rule: idleRule, reason: 'archived', now }));
      continue;
    }
    const running = item?.running === true || agent?.status === 'running';
    if (running) {
      result.skipped += 1;
      await appendLine(logPath, lineFor({ tag: 'SKIP', sessionId, preset, title, idleMinutes, rule: idleRule, reason: 'running', now }));
      continue;
    }
    const pending = (agent?.inbox?.nextTurn?.length ?? 0) + (agent?.inbox?.nextStep?.length ?? 0);
    if (pending > 0) {
      result.skipped += 1;
      await appendLine(logPath, lineFor({ tag: 'SKIP', sessionId, preset, title, idleMinutes, rule: idleRule, reason: 'inbox-pending', now }));
      continue;
    }
    if (idleMinutes < thresholdMinutes) {
      result.skipped += 1;
      await appendLine(logPath, lineFor({ tag: 'SKIP', sessionId, preset, title, idleMinutes, rule: idleRule, reason: 'not-idle', now }));
      continue;
    }

    // Two exits, by design (3.1.0, CHANGELOG.md:1306-1325): the queue only says WHO
    // may be cleaned; a plain temporary Session is archived (recoverable), while a
    // subagent goes through the same removal path `mps_remove` uses. Deleting a
    // subagent is the documented rule, not an accident — do not fold it into archive.
    const parentId = entry.reason === 'subagent' || parentOf(item, agent) !== ''
      ? parentOf(item, agent)
      : '';
    if (parentId === '') {
      try {
        if (typeof registry?.archiveSession !== 'function') throw new Error('workspaceRegistry.archiveSession is unavailable');
        await registry.archiveSession(sessionId);
        await removePending(pendingFile, sessionId);
        result.archived += 1;
        await appendLine(logPath, lineFor({ tag: 'ARCHIVED', sessionId, preset, title, idleMinutes, rule: idleRule, now }));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        result.failed += 1;
        await noteFailure({
          tag: 'ARCHIVE-FAIL', logPath, pendingFile, settings, sessionId, preset, title, idleMinutes, rule: idleRule, detail, now, logger,
        });
      }
      continue;
    }

    // Subagent: reuse the removal path that `mps_remove` uses, gates included.
    const parentRow = byId.get(parentId);
    const parentRunning = parentRow?.running === true
      || (typeof agents?.get === 'function' ? agents.get(parentId)?.status === 'running' : false);
    if (parentRunning) {
      result.skipped += 1;
      await appendLine(logPath, lineFor({ tag: 'SKIP', sessionId, preset, title, idleMinutes, rule: idleRule, reason: 'parent-running', now }));
      continue;
    }
    try {
      const planned = planSubagentRemoval({
        childId: sessionId,
        parentId,
        parentCwd: typeof parentRow?.cwd === 'string' ? parentRow.cwd : '',
      });
      if (planned.ok !== true) throw new Error(`${planned.code ?? 'E_RM_PLAN'}: ${planned.reason ?? ''}`.trim());
      const applied = applySubagentRemoval({ plan: planned.plan, childId: sessionId });
      if (applied.ok !== true) throw new Error(`${applied.code ?? 'E_RM_APPLY'}: ${applied.reason ?? ''}`.trim());
      await removePending(pendingFile, sessionId);
      result.removed += 1;
      await appendLine(logPath, lineFor({ tag: 'REMOVED', sessionId, preset, title, idleMinutes, rule: idleRule, now }));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      result.failed += 1;
      await noteFailure({
        tag: 'REMOVE-FAIL', logPath, pendingFile, settings, sessionId, preset, title, idleMinutes, rule: idleRule, detail, now, logger,
      });
    }
  }
  await pruneLog(logPath, now, settings.logRetentionDays);
  return result;
}

/**
 * Record a freshly created Session in the pending table.
 *
 * Three ways in: the `temp` preset, an explicit `is_temp`, or being a
 * subagent (a subagent is in the table by default — that is the decision, not
 * an option).
 *
 * @param {object} input - hook input.
 * @param {string} input.file - pending table path.
 * @param {object} input.payload - the `session/created` payload.
 * @param {number} [input.now] - clock override for tests; defaults to `Date.now()`.
 * @param {object} [input.logger] - Cordis logger.
 * @returns {Promise<string>} the reason written, or '' when nothing was written.
 */
export async function recordCreated({ file, payload, now, logger }) {
  // `session/created` hands the listener a Session instance: the id is
  // `session.id` and origin/parent/preset live on `session.header`. The flat
  // shape below is kept for `mps_new`, which calls this hook by hand and knows
  // those values before a header exists. Reading only the flat shape is what
  // made "a subagent is in the table by default" dead code until 3.24.x: the
  // rule was right, the input it matched against was never sent.
  const header = payload?.header !== null && typeof payload?.header === 'object'
    ? payload.header
    : payload?.session?.header !== null && typeof payload?.session?.header === 'object'
      ? payload.session.header
      : {};
  const sessionId = typeof payload?.sessionId === 'string'
    ? payload.sessionId
    : typeof payload?.session?.id === 'string'
      ? payload.session.id
      : typeof payload?.id === 'string'
        ? payload.id
        : typeof header.id === 'string' ? header.id : '';
  if (sessionId === '') return '';
  const preset = typeof payload?.agentPreset === 'string'
    ? payload.agentPreset
    : typeof header.agentPreset === 'string' ? header.agentPreset : '';
  const parent = typeof payload?.parentSession === 'string'
    ? payload.parentSession
    : typeof header.parentSession === 'string' ? header.parentSession : '';
  const origin = typeof payload?.origin === 'string'
    ? payload.origin
    : typeof header.origin === 'string' ? header.origin : '';
  const reason = origin === 'subagent' || parent !== ''
    ? 'subagent'
    : preset === 'temp' ? 'preset-temp' : '';
  if (reason === '') return '';
  // 3.28.0: enrolment is a birth notice, not an instantiation notice. The Host
  // raises `session/created` again for every cold read, restart and schedule
  // wake; without this check a Session that was promoted out of `temp` would be
  // re-enrolled on each of them and would eventually be archived anyway. A
  // header with no `createdAt` is the flat `mps_new` shape, which is a birth by
  // construction, so it still enrols.
  const createdAt = typeof header.createdAt === 'number' ? header.createdAt : undefined;
  const at = typeof now === 'number' ? now : Date.now();
  if (createdAt !== undefined && at - createdAt > FRESH_WINDOW_MS) {
    logger?.info?.(`temp-auto-archive: ${sessionId} is not newly created (header is ${Math.round((at - createdAt) / MINUTE)}m old); not enrolling`);
    return '';
  }
  const written = await addPending(file, { sessionId, reason });
  if (written.ok !== true) {
    const detail = written.error ?? written.reason;
    logger?.warn?.(`temp-auto-archive: cannot record ${sessionId} as ${reason}: ${detail}`);
    return '';
  }
  return reason;
}

/**
 * Mount the scanner. One timer for the profile, unref'd, cleared on dispose.
 *
 * No sweep at startup: the first one lands `sweepMinutes` after boot, so a
 * Host that is still mounting plugins does no background cleanup.
 *
 * @param {object} ctx - Host context.
 * @param {object} [rawConfig] - cordis config, used only as first-run defaults.
 */
export function apply(ctx, rawConfig = {}) {
  const defaults = normalizeConfig(rawConfig);
  const logger = ctx.logger;
  const home = process.env.DSH_HOME ?? process.cwd();
  const logPath = resolveLogPath(defaults.logFile, home);
  const settingsFile = sweepConfigPath(defaults.configFile, home);
  const tableFile = pendingPath(home);

  let disposed = false;
  let busy = false;
  let timer;
  let periodMinutes = defaults.sweepMinutes;

  const arm = (minutes) => {
    if (timer !== undefined) clearInterval(timer);
    periodMinutes = minutes;
    timer = setInterval(() => { void run(); }, minutes * MINUTE);
    if (typeof timer.unref === 'function') timer.unref();
  };

  const run = async () => {
    if (disposed || busy) return;
    busy = true;
    try {
      const read = await readSweepSettings({ file: settingsFile, defaults });
      if (read.reason === 'parse' || read.reason === 'read' || read.reason === 'seed-failed') {
        logger?.warn?.(`temp-auto-archive: ${settingsFile} ${read.reason}: ${read.error ?? ''}; using defaults`);
      }
      const settings = read.settings;
      if (settings.sweepMinutes !== periodMinutes) {
        // The user edited the interval: re-arm so the new value takes effect
        // on the next tick instead of after a restart.
        logger?.info?.(`temp-auto-archive: sweep interval ${periodMinutes} -> ${settings.sweepMinutes} min`);
        arm(settings.sweepMinutes);
      }
      if (!settings.enabled) return;
      const now = Date.now();
      const outcome = await sweepOnce({ ctx, settings, now, logPath, pendingFile: tableFile, logger });
      if (outcome.archived > 0 || outcome.removed > 0 || outcome.failed > 0) {
        logger?.info?.(`temp-auto-archive: archived ${outcome.archived}, removed ${outcome.removed}, skipped ${outcome.skipped}, failed ${outcome.failed}`);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger?.warn?.(`temp-auto-archive: sweep failed: ${detail}`);
    } finally {
      busy = false;
    }
  };

  ctx.on?.('session/created', (payload) => {
    void recordCreated({ file: tableFile, payload, logger }).catch((error) => {
      logger?.warn?.(`temp-auto-archive: session/created handler failed: ${String(error?.message ?? error)}`);
    });
  });

  logger?.info?.(`temp-auto-archive: scanning every ${periodMinutes} min (settings ${settingsFile}); idle>${defaults.idleHours}h, log=${logPath}`);
  arm(periodMinutes);
  ctx.on?.('dispose', () => {
    disposed = true;
    if (timer !== undefined) clearInterval(timer);
    logger?.info?.('temp-auto-archive: stopped');
  });
}
