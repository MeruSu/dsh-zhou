/**
 * One reusable path: from "a subagent Session" to "it is gone".
 *
 * `mps_remove` and the 3.1.0 sweep both need the same four steps — find the
 * child's directory, find the parent's ledger, plan the purge, apply it — so
 * the steps live here and both callers pass their own inputs. The gates
 * (who may call, is anything running, is this really a subagent) stay with
 * the callers: a sweep has different gates than a tool.
 *
 * @module dsh-zhou/subagent-removal
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { applyPurge, planPurge } from './purge.js';
import { dshHome } from './memo.js';
import { resolveLedgerPath } from './preset-write.js';

/** The one file inside a Session directory that holds its ledger. */
const LEDGER_FILE = 'session.v4.jsonl.zstd';

/** Environment variable that pins the backup root outright. */
export const BACKUP_ROOT_ENV = 'DSH_MERU_BACKUP_ROOT';

/**
 * Where a purge backs itself up before touching anything.
 *
 * Two tiers and no third: `$DSH_MERU_BACKUP_ROOT`, then
 * `<DSH_HOME>/dsh-zhou/backup`. The historical
 * `%USERPROFILE%\Meru\WorkSpace\Seek\Plugins\cangku\backup` is deliberately
 * **not** a fallback: it is a path from an older workspace layout, and silently
 * writing there means backups land where nobody looks for them. `cwd` is not a
 * fallback either — a deletion's rollback point must not depend on which
 * directory happened to be current.
 *
 * A machine with neither setting is a machine we refuse to delete on: the
 * caller gets `E_BACKUP_ROOT_UNKNOWN` with every location we looked at, and
 * nothing is touched.
 *
 * `$DSH_MERU_BACKUP_ROOT` must be an **absolute** path (3.20.7). A relative one
 * is treated as unset, because `resolve()` would anchor it to whoever's `cwd`
 * started the host — which is the very "drifts with the working directory"
 * problem this setting exists to remove, only harder to spot afterwards: the
 * receipt would show a perfectly ordinary absolute path.
 *
 * @param {Record<string, string | undefined>} [env] - environment to read.
 * @returns {{ok: true, root: string, source: string, tried: string[]}
 *   | {ok: false, code: string, tried: string[], message: string}}
 */
export function resolveBackupRoot(env = process.env) {
  const tried = [];
  const pinned = typeof env[BACKUP_ROOT_ENV] === 'string' ? env[BACKUP_ROOT_ENV].trim() : '';
  const pinnedAbsolute = pinned !== '' && isAbsolute(pinned);
  if (pinnedAbsolute) return { ok: true, root: resolve(pinned), source: BACKUP_ROOT_ENV, tried };
  tried.push(pinned === ''
    ? `$${BACKUP_ROOT_ENV}`
    : `$${BACKUP_ROOT_ENV} (set to "${pinned}", which is relative — an absolute path is required)`);
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (home !== '') {
    return { ok: true, root: join(resolve(home), 'dsh-zhou', 'backup'), source: 'DSH_HOME', tried };
  }
  tried.push('$DSH_HOME');
  const becauseNothing = pinned === ''
    ? `neither $${BACKUP_ROOT_ENV} nor $DSH_HOME is set`
    : `$${BACKUP_ROOT_ENV} is "${pinned}", which is relative, so it cannot be used, and $DSH_HOME is not set`;
  const absoluteNote = pinned === ''
    ? `Set $${BACKUP_ROOT_ENV}=<absolute path> (or $DSH_HOME=<DSH home>) and retry — nothing was deleted.`
    : `$${BACKUP_ROOT_ENV} must be an absolute path (now: "${pinned}"). Set it to an absolute path (or set $DSH_HOME=<DSH home>) and retry — nothing was deleted.`;
  return {
    ok: false,
    code: 'E_BACKUP_ROOT_UNKNOWN',
    tried,
    message: `cannot decide where to back this up: ${becauseNothing}, so there is nowhere to put the rollback point. ${absoluteNote}`,
  };
}

/**
 * The resolved backup root, or a throw for callers that cannot carry a result.
 *
 * Prefer {@link resolveBackupRoot} where the caller can report a code; this
 * exists for the default parameter below.
 *
 * @param {Record<string, string | undefined>} [env] - environment to read.
 * @returns {string} absolute backup directory.
 */
export function defaultBackupRoot(env = process.env) {
  const resolved = resolveBackupRoot(env);
  if (resolved.ok === true) return resolved.root;
  const error = new Error(resolved.message);
  error.code = resolved.code;
  error.tried = resolved.tried;
  throw error;
}

/** The zstd frame magic, little-endian: 28 B5 2F FD. */
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * The first frame of a ledger, so a multi-frame file still yields its header.
 *
 * A ledger is a sequence of frames appended one turn at a time. Node's zstd
 * decoder refuses a buffer with a frame after the first one in some builds, and
 * the header only ever lives in frame one — so cut there instead of hoping.
 *
 * @param {Buffer} bytes - the whole file.
 * @returns {Buffer} frame one, or the input when there is only one frame.
 */
function firstZstdFrame(bytes) {
  const next = bytes.indexOf(FRAME_MAGIC, FRAME_MAGIC.length);
  return next === -1 ? bytes : bytes.subarray(0, next);
}

/**
 * Locate the directory of one Session, whatever its workspace slug is.
 * @param {string} home - DSH home.
 * @param {string} sessionId - the Session.
 * @returns {string} absolute path, or '' when it cannot be found.
 */
export function findSessionDir(home, sessionId) {
  try {
    const base = join(home, 'sessions');
    for (const slug of readdirSync(base, { withFileTypes: true })) {
      if (!slug.isDirectory()) continue;
      const candidate = join(base, slug.name, sessionId);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // A missing sessions directory is "not found", not a crash.
  }
  return '';
}

/**
 * Read the identity facts out of a Session's own ledger (3.9.0).
 *
 * Only the first frame is looked at, and only its `session` header: `origin`
 * and `parentSession` are written when the Session is created and nothing later
 * in the file changes them. A Session that cannot be read answers `null` — the
 * caller then decides, exactly as before, that it has no proof of subagency.
 *
 * @param {string} childDir - the Session directory.
 * @returns {{origin:string,parentSession:string}|null} header facts, or null.
 */
export function readChildIdentity(childDir) {
  if (typeof childDir !== 'string' || childDir === '') return null;
  let bytes;
  try {
    bytes = readFileSync(join(childDir, LEDGER_FILE));
  } catch {
    return null;
  }
  let text;
  try {
    text = zstdDecompressSync(firstZstdFrame(bytes)).toString('utf8');
  } catch {
    return null;
  }
  const firstLine = text.split('\n').find((line) => line.trim() !== '');
  if (firstLine === undefined) return null;
  let header;
  try {
    header = JSON.parse(firstLine);
  } catch {
    return null;
  }
  if (header === null || typeof header !== 'object' || header.type !== 'session') return null;
  return {
    origin: typeof header.origin === 'string' ? header.origin : '',
    parentSession: typeof header.parentSession === 'string' ? header.parentSession : '',
  };
}

/**
 * Plan the removal of one subagent Session.
 *
 * Identity is taken from the parent's `subagent/catalog` row when it exists, and
 * from the child's own header otherwise (3.9.0). The row is the parent's
 * bookkeeping; a parent that never wrote it must not make a real subagent
 * unremovable — that was the field failure: five Sessions failing every ten
 * minutes with `E_RM_NOT_SUBAGENT`.
 *
 * @param {object} input - what the caller already knows.
 * @param {string} [input.home] - DSH home (defaults to the Host's).
 * @param {string} input.childId - the subagent Session.
 * @param {string} input.parentId - its parent Session.
 * @param {string} [input.parentCwd] - the parent's workspace, needed for its ledger.
 * @returns {{ok:boolean,code?:string,reason?:string,plan?:object,childDir?:string,paths?:object}} plan or refusal.
 */
export function planSubagentRemoval({ home = dshHome(), childId, parentId, parentCwd = '' }) {
  const parentLedger = parentCwd === '' ? null : resolveLedgerPath({ home, cwd: parentCwd, sessionId: parentId });
  if (parentLedger === null) {
    return { ok: false, code: 'E_RM_LEDGER_MISSING', reason: '找不到父会话的账本文件（cwd 为空或 slug 对不上）；未做任何改动。' };
  }
  const childDir = findSessionDir(home, childId);
  if (childDir === '') {
    return { ok: false, code: 'E_RM_LEDGER_MISSING', reason: `找不到子会话目录 ${childId}；未做任何改动。` };
  }
  const workspaceJson = join(home, 'storages', 'workspace.json');
  const projcacheDir = join(home, 'storages', 'session_projcache');
  const plan = planPurge({
    parentLedger,
    childDir,
    childId,
    workspaceJson,
    projcacheDir,
    childIdentity: readChildIdentity(childDir),
  });
  if (plan.ok !== true) return { ok: false, code: plan.code, reason: plan.reason, childDir };
  return { ok: true, plan, childDir, paths: { workspaceJson, projcacheDir, parentLedger } };
}

/**
 * Apply a plan produced by {@link planSubagentRemoval}.
 * @param {object} input - plan plus where to back up.
 * @param {object} input.plan - the plan.
 * @param {string} input.childId - the subagent Session.
 * @param {string} [input.home] - DSH home.
 * @param {string} [input.backupRoot] - backup directory.
 * @returns {{ok:boolean,code?:string,reason?:string}} outcome.
 */
export function applySubagentRemoval({ plan, childId, home = dshHome(), backupRoot = defaultBackupRoot() }) {
  const workspaceJson = join(home, 'storages', 'workspace.json');
  const projcacheDir = join(home, 'storages', 'session_projcache');
  const outcome = applyPurge({ plan, backupRoot, childId, workspaceJson, projcacheDir });
  if (outcome.ok !== true) {
    return { ok: false, code: outcome.code, reason: outcome.reason ?? '失败并已回滚。', outcome };
  }
  return { ok: true, outcome };
}
