/**
 * Purge one subagent Session out of a parent Session.
 *
 * Removing a subagent takes three steps and all three are required:
 *   1. the child Session directory is MOVED into a backup tree — never deleted,
 *      because rolling back is moving it back;
 *   2. every `{"type":"subagent/catalog", ... "data":{"childId": childId, ...}}`
 *      event in the parent ledger `session.v4.jsonl.zstd` is replaced in place
 *      by `{"type":"plugin:x-removed/subagent-catalog","ignorable":true, ...}`
 *      with the original `seq` / `time` / `data` kept verbatim. No event is
 *      removed (a missing seq makes the whole log unloadable) and no second
 *      catalog entry is appended;
 *   3. `storages/workspace.json` loses the id from `sessionIds`,
 *      `pinnedSessionIds` and `archivedSessionIds` (top level and inside
 *      `tables.workspaces.<workspaceId>`), and
 *      `storages/session_projcache/{sessions,_ghost}/<id>.json` are removed.
 *
 * Ledger format: several zstd frames concatenated, each starting with the magic
 * `28 B5 2F FD`; a frame decompresses to whole JSONL lines. A rewrite always
 * rebuilds the WHOLE file frame by frame and only recompresses frames it
 * touched, so no frame and no line can be lost. The rewritten file must keep
 * the same frame count, the same event count and the same seq run; that is
 * checked on the `.tmp` copy BEFORE the atomic rename, and again on the final
 * file afterwards. Any failure rolls everything back.
 *
 * Every path is a caller-supplied absolute path; nothing is discovered here.
 * No third-party dependency, no network, no batching.
 *
 * @module dsh-zhou/chief/purge
 */

import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

/** zstd frame magic. */
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** Event type that carries one subagent catalog row. */
const CATALOG_TYPE = 'subagent/catalog';
/** Replacement type: ignored by replay, keeps seq / time / data. */
const NEUTRALIZED_TYPE = 'plugin:x-removed/subagent-catalog';
/** Registry arrays that may hold a Session id. */
const REGISTRY_KEYS = ['sessionIds', 'pinnedSessionIds', 'archivedSessionIds'];
/** Projection-cache subdirectories keyed by Session id. */
const PROJCACHE_SUBDIRS = ['sessions', '_ghost'];
/** Suffix of one backup directory. */
const BACKUP_SUFFIX = '_subagent-purge';

/**
 * Ledger size at which a removal says out loud what it is about to cost (3.20.4).
 *
 * Hard-coded on purpose: this is a sentence in a receipt, not a policy, and a
 * config key would invite someone to "tune" it into a refusal line. Measured
 * 2026-12-04 (see `C:\Meru\Shared\ledger\mps-remove-cost.md`): 14.4 MB rebuilds
 * at ~414 MB peak, 28.2 MB at ~600 MB. 8 MB is the "worth mentioning" line, not
 * a danger line — nothing is blocked at any size.
 */
export const REMOVE_LEDGER_WARN_BYTES = 8 * 1024 * 1024;

/**
 * Peak memory during the rebuild, as a multiple of ledger bytes (3.20.4).
 *
 * Four copies live at once: the raw bytes kept for rollback, the decoded
 * frames (text + parsed events), the recompressed output, and the read-back
 * verification. Measured 2026-12-04 at ~20x on both a 14.4 MB and a 28.2 MB
 * ledger. It is an estimate for a sentence, not a budget.
 */
export const REMOVE_PEAK_MULTIPLIER = 20;

/** Measured rebuild throughput, ledger MB per second (3.20.4). */
const REMOVE_MB_PER_SECOND = 3.5;

/**
 * What one removal is about to cost, for the receipt (3.20.4).
 *
 * @param {number} ledgerBytes - size of the parent ledger on disk.
 * @returns {{ledgerBytes:number, estimatedPeakBytes:number, estimatedSeconds:number, heavy:boolean, sentence:string}}
 *   `heavy` is true at or above {@link REMOVE_LEDGER_WARN_BYTES}; it only
 *   decides whether `sentence` is filled in, never whether the removal
 *   proceeds. Below the line `sentence` is empty and the two numbers are still
 *   reported.
 */
export function removalCost(ledgerBytes) {
  const bytes = Number.isFinite(ledgerBytes) && ledgerBytes > 0 ? Math.round(ledgerBytes) : 0;
  const mb = bytes / 1024 / 1024;
  const peak = bytes * REMOVE_PEAK_MULTIPLIER;
  const seconds = bytes === 0 ? 0 : Math.max(1, Math.round(mb / REMOVE_MB_PER_SECOND));
  const heavy = bytes >= REMOVE_LEDGER_WARN_BYTES;
  const sentence = heavy === false
    ? ''
    : `这本账本 ${mb.toFixed(1)} MB，重建预计峰值约 ${Math.round(peak / 1024 / 1024)} MB、耗时 ${seconds} 秒左右。`;
  return { ledgerBytes: bytes, estimatedPeakBytes: peak, estimatedSeconds: seconds, heavy, sentence };
}
/** Failure codes `planPurge` may return. */
const PLAN_CODES = Object.freeze({
  missing: 'E_RM_LEDGER_MISSING',
  corrupt: 'E_RM_CORRUPT',
  notSubagent: 'E_RM_NOT_SUBAGENT',
});
/** Failure code `applyPurge` returns after rolling back. */
const ABORTED = 'E_RM_ABORTED_ROLLED_BACK';

class PurgeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PurgeError';
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function fail(code, reason) {
  return { ok: false, code, reason };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Split a ledger buffer into zstd frames and decompress each one.
 *
 * The magic can also appear inside compressed payload, so a slice counts as a
 * frame only when it decodes to non-empty text; a slice that does not decode is
 * merged into the next candidate (i.e. the magic was a false positive) and the
 * slice is retried against the boundary after it. Node's `zstdDecompressSync`
 * returns an empty string for a truncated frame instead of throwing, which is
 * exactly what makes that test work.
 *
 * @param {Buffer} buffer - whole ledger file.
 * @returns {Array<{start:number,text:string}>} frames in file order.
 */
function decodeFrames(buffer) {
  if (buffer.length === 0) throw new PurgeError('ledger is empty');
  const starts = [];
  let from = 0;
  for (;;) {
    const at = buffer.indexOf(FRAME_MAGIC, from);
    if (at === -1) break;
    starts.push(at);
    from = at + FRAME_MAGIC.length;
  }
  if (starts.length === 0) throw new PurgeError('ledger holds no zstd frame');
  if (starts[0] !== 0) throw new PurgeError(`ledger starts with ${starts[0]} byte(s) outside any zstd frame`);

  const frames = [];
  let index = 0;
  while (index < starts.length) {
    let text = null;
    let next = index + 1;
    for (; next <= starts.length; next += 1) {
      const end = next < starts.length ? starts[next] : buffer.length;
      let candidate = '';
      try {
        candidate = zstdDecompressSync(buffer.subarray(starts[index], end)).toString('utf8');
      } catch {
        candidate = '';
      }
      if (candidate.length > 0) {
        text = candidate;
        break;
      }
    }
    if (text === null) throw new PurgeError(`frame@${starts[index]} does not decode`);
    frames.push({ start: starts[index], text });
    index = next;
  }
  return frames;
}

/**
 * Decode a ledger into per-frame line arrays (kept verbatim for the rewrite)
 * and one flat event list.
 * @param {Buffer} buffer - whole ledger file.
 * @returns {{frames:Array<{start:number,lines:string[],events:Array<{event:object,lineIndex:number}>}>,events:object[]}} decoded ledger.
 */
function decodeLedger(buffer) {
  const frames = decodeFrames(buffer).map(({ start, text }) => {
    const lines = text.split('\n');
    const events = [];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      if (line.trim() === '') continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        throw new PurgeError(`frame@${start} line ${lineIndex + 1} is not JSON`);
      }
      if (event === null || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string') {
        throw new PurgeError(`frame@${start} line ${lineIndex + 1} is not an event`);
      }
      events.push({ event, lineIndex });
    }
    return { start, lines, events };
  });
  const events = [];
  for (const frame of frames) {
    for (const entry of frame.events) events.push(entry.event);
  }
  return { frames, events };
}

/**
 * Structural gate: first event is the `session` header, seq is a gapless run.
 * @param {{events:object[]}} decoded - decoded ledger.
 * @returns {object} the session header event.
 */
function checkHealthy(decoded) {
  const [header] = decoded.events;
  if (header === undefined || header.type !== 'session') {
    throw new PurgeError('the first event is not the session header');
  }
  let previous = Number.isInteger(header.seq) ? header.seq : null;
  for (let index = 1; index < decoded.events.length; index += 1) {
    const { seq } = decoded.events[index];
    if (!Number.isInteger(seq) || seq < 0) throw new PurgeError(`event #${index + 1} has no integer seq`);
    if (previous !== null && seq !== previous + 1) {
      throw new PurgeError(`seq hole at event #${index + 1}: ${previous} -> ${seq}`);
    }
    previous = seq;
  }
  return header;
}

function eventId(event) {
  const data = event?.data;
  if (data === null || typeof data !== 'object') return undefined;
  // v3 catalog rows carry the child id as `childId`; older rows may use `id`.
  // Reading only `id` made every lookup miss and `mps_remove` refuse every
  // subagent with E_RM_NOT_SUBAGENT (fixed 2026-11-30).
  return data.childId ?? data.id;
}

/**
 * Count the catalog rows of one child.
 * @param {{events:object[]}} decoded - decoded ledger.
 * @param {string} childId - child Session id.
 * @returns {{catalog:number,neutralized:number,maxSeq:number|null}} counters.
 */
function catalogFacts(decoded, childId) {
  let catalog = 0;
  let neutralized = 0;
  let maxSeq = null;
  for (const event of decoded.events) {
    if (Number.isInteger(event.seq)) maxSeq = maxSeq === null ? event.seq : Math.max(maxSeq, event.seq);
    if (event.type === CATALOG_TYPE && eventId(event) === childId) catalog += 1;
    if (event.type === NEUTRALIZED_TYPE && eventId(event) === childId) neutralized += 1;
  }
  return { catalog, neutralized, maxSeq };
}

/**
 * Rebuild the whole ledger with the child's catalog rows neutralized.
 * Untouched frames are recompressed from their own decoded text, so every frame
 * keeps its own content; the line layout inside a frame is preserved by
 * splitting and joining on `\n` (lossless even without a trailing newline).
 *
 * @param {Buffer} buffer - current ledger bytes.
 * @param {string} childId - child Session id.
 * @returns {{bytes:Buffer,replaced:number,frames:number}} rewritten ledger.
 */
function neutralizeLedger(buffer, childId) {
  const decoded = decodeLedger(buffer);
  checkHealthy(decoded);
  let replaced = 0;
  const frames = decoded.frames.map((frame) => {
    for (const entry of frame.events) {
      const { event } = entry;
      if (event.type !== CATALOG_TYPE || eventId(event) !== childId) continue;
      const rest = { ...event };
      delete rest.type;
      frame.lines[entry.lineIndex] = JSON.stringify({ type: NEUTRALIZED_TYPE, ignorable: true, ...rest });
      replaced += 1;
    }
    return zstdCompressSync(Buffer.from(frame.lines.join('\n'), 'utf8'));
  });
  return { bytes: Buffer.concat(frames), replaced, frames: frames.length };
}

/**
 * Read and decode one ledger file, asserting the post-purge invariants.
 * @param {string} file - ledger path to read back.
 * @param {string} childId - child Session id.
 * @param {{frames?:number,events?:number,catalog?:number}} expected - counts from the plan.
 * @returns {{header:object,facts:object,frames:number,events:number}} measured shape.
 */
function checkLedgerFile(file, childId, expected) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    throw new PurgeError(`cannot read back ${file}: ${messageOf(error)}`);
  }
  const decoded = decodeLedger(bytes);
  const header = checkHealthy(decoded);
  if (expected.frames !== undefined && decoded.frames.length !== expected.frames) {
    throw new PurgeError(`frame count ${decoded.frames.length} !== ${expected.frames} (a frame was lost)`);
  }
  if (expected.events !== undefined && decoded.events.length !== expected.events) {
    throw new PurgeError(`event count ${decoded.events.length} !== ${expected.events} (a line was lost)`);
  }
  const facts = catalogFacts(decoded, childId);
  if (facts.catalog !== 0) {
    throw new PurgeError(`${facts.catalog} ${CATALOG_TYPE} event(s) for ${childId} survive`);
  }
  if (expected.catalog !== undefined && facts.neutralized !== expected.catalog) {
    throw new PurgeError(`${facts.neutralized} neutralized event(s), expected ${expected.catalog}`);
  }
  return { header, facts, frames: decoded.frames.length, events: decoded.events.length };
}

/**
 * Read one JSON file.
 * @param {string} file - path, may be empty.
 * @returns {{bytes:Buffer,document:object}|null} parsed file, null when absent.
 */
function readJsonFile(file) {
  if (typeof file !== 'string' || file === '') return null;
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new PurgeError(`cannot read ${file}: ${messageOf(error)}`);
  }
  let document;
  try {
    document = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new PurgeError(`${file} is not valid JSON`);
  }
  return { bytes, document };
}

/**
 * Drop every registry reference to the id, in place.
 *
 * Both shapes are handled: a top-level `sessionIds` and the real nested store
 * `tables.workspaces.<workspaceId>.{sessionIds,pinnedSessionIds,archivedSessionIds}`.
 *
 * @param {object} node - parsed workspace.json (mutated).
 * @param {string} childId - child Session id.
 * @returns {number} references removed.
 */
function stripRegistry(node, childId) {
  let hits = 0;
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const key of REGISTRY_KEYS) {
      const list = value[key];
      if (!Array.isArray(list)) continue;
      const kept = list.filter((item) => item !== childId);
      if (kept.length !== list.length) {
        hits += list.length - kept.length;
        value[key] = kept;
      }
    }
    for (const key of Object.keys(value)) {
      if (REGISTRY_KEYS.includes(key)) continue;
      visit(value[key]);
    }
  };
  visit(node);
  return hits;
}

/**
 * Projection-cache files of one Session that actually exist.
 * @param {string} projcacheDir - `<storages>/session_projcache`.
 * @param {string} childId - child Session id.
 * @returns {string[]} existing file paths.
 */
function projcacheFiles(projcacheDir, childId) {
  if (typeof projcacheDir !== 'string' || projcacheDir === '') return [];
  return PROJCACHE_SUBDIRS
    .map((sub) => join(projcacheDir, sub, `${childId}.json`))
    .filter((file) => existsSync(file));
}

function writeJsonAtomic(file, document) {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  renameSync(temporary, file);
}

function moveDir(source, target) {
  try {
    renameSync(source, target);
  } catch (error) {
    // A backup root on another volume cannot be renamed into; copy and drop.
    if (error?.code !== 'EXDEV') throw error;
    cpSync(source, target, { recursive: true, force: true, preserveTimestamps: true });
    rmSync(source, { recursive: true, force: true });
  }
}

/**
 * Post-write verification: ledger shape, child directory gone, registry clean.
 * @param {object} input - paths and expected counts.
 * @returns {object} measured ledger shape.
 */
function verifyApplied({ parentLedger, childId, expectedCatalog, expectedEvents, expectedFrames, childDir, workspaceJson }) {
  const measured = checkLedgerFile(parentLedger, childId, {
    frames: expectedFrames,
    events: expectedEvents,
    catalog: expectedCatalog,
  });
  if (typeof childDir === 'string' && childDir !== '' && existsSync(childDir)) {
    throw new PurgeError(`child directory is still at ${childDir}`);
  }
  const workspace = readJsonFile(workspaceJson);
  if (workspace !== null) {
    const hits = stripRegistry(workspace.document, childId);
    if (hits !== 0) throw new PurgeError(`workspace.json still lists ${childId} (${hits} reference(s))`);
  }
  return measured;
}

/**
 * Put back everything the failed apply touched: child directory, ledger bytes,
 * workspace.json bytes and the projection-cache files held in memory.
 * @param {object} state - what was already mutated.
 * @param {{parentLedger:string,childDir:string,workspaceJson:string}} paths - targets.
 * @returns {string[]} rollback problems (empty when clean).
 */
function rollback(state, paths) {
  const notes = [];
  const attempt = (label, run) => {
    try {
      run();
    } catch (error) {
      notes.push(`${label}: ${messageOf(error)}`);
    }
  };
  if (state.childMoved) {
    attempt('child', () => {
      if (!existsSync(state.childBackup)) throw new Error(`backup ${state.childBackup} is missing`);
      if (existsSync(paths.childDir)) rmSync(paths.childDir, { recursive: true, force: true });
      mkdirSync(dirname(paths.childDir), { recursive: true });
      moveDir(state.childBackup, paths.childDir);
    });
  }
  if (state.ledger !== null) {
    attempt('ledger', () => writeFileSync(paths.parentLedger, state.ledger));
  }
  if (state.workspace !== null && state.workspaceWritten) {
    attempt('workspace', () => writeFileSync(paths.workspaceJson, state.workspace));
  }
  for (const entry of state.projcache) {
    attempt(`projcache:${basename(entry.path)}`, () => {
      mkdirSync(dirname(entry.path), { recursive: true });
      writeFileSync(entry.path, entry.bytes);
    });
  }
  attempt('tmp', () => {
    const leftover = `${paths.parentLedger}.tmp`;
    if (existsSync(leftover)) rmSync(leftover, { force: true });
  });
  try {
    if (state.ledger !== null && sha256(readFileSync(paths.parentLedger)) !== state.ledgerSha) {
      notes.push('ledger bytes differ from the pre-apply copy');
    }
  } catch (error) {
    notes.push(`ledger re-read failed: ${messageOf(error)}`);
  }
  return notes;
}

function backupFiles(root) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(root);
  return files.sort();
}

function backupRelativePath(root, file) {
  return relative(root, file).split(sep).join('/');
}

function writeSums(backupPath) {
  const skipped = new Set([join(backupPath, 'SHA256SUMS.txt'), join(backupPath, 'REPORT.txt')]);
  const lines = backupFiles(backupPath)
    .filter((file) => !skipped.has(file))
    .map((file) => `${sha256(readFileSync(file))}  ${backupRelativePath(backupPath, file)}`);
  writeFileSync(join(backupPath, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8');
}

function writeReport(backupPath, data) {
  const lines = [
    'subagent purge report',
    `time: ${data.iso}`,
    `childId: ${data.childId}`,
    `parentSessionId: ${data.parentSessionId ?? '-'}`,
    `parentLedger: ${data.parentLedger}`,
    `childDir: ${data.childDir === '' ? '-' : data.childDir}`,
    `dirMovedTo: ${data.dirMovedTo === null ? '(absent, nothing moved)' : data.dirMovedTo}`,
    `frames: ${data.verified.frames}; events: ${data.verified.events}; seq: contiguous; header: session`,
    `catalogEntries: ${data.catalogEntries}; neutralized: ${data.neutralized}`,
    `workspace.json: removed ${data.workspaceHits} reference(s)`,
    `projcache: removed ${data.projcacheRemoved} file(s)`,
    'verification: residual subagent/catalog=0, neutralized count matches, childDir absent, registry clean',
    '',
    'rollback:',
    `  1. mv ${data.childBackup} -> ${data.childDir === '' ? '(none)' : data.childDir}`,
    `  2. cp ${data.ledgerBackup} -> ${data.parentLedger}`,
    `  3. cp ${data.workspaceBackup} -> ${data.workspaceJson}`,
  ];
  writeFileSync(join(backupPath, 'REPORT.txt'), `${lines.join('\n')}\n`, 'utf8');
}

/**
 * Backup directory name: `<yymmdd-HHmmss>_subagent-purge` in local time.
 * A second purge in the same second gets a `-2`, `-3`… suffix before the
 * marker instead of overwriting the first backup.
 *
 * @param {string} root - backup root the name will be used under.
 * @param {Date} [now] - injection point for tests.
 * @returns {string} directory name (not a path).
 */
export function stampDir(root, now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new TypeError('stampDir: `now` is not a valid date');
  const pad = (value) => String(value).padStart(2, '0');
  const stem = `${String(date.getFullYear()).slice(-2)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  if (typeof root !== 'string' || root === '') return `${stem}${BACKUP_SUFFIX}`;
  let name = `${stem}${BACKUP_SUFFIX}`;
  for (let index = 2; existsSync(join(root, name)); index += 1) {
    name = `${stem}-${index}${BACKUP_SUFFIX}`;
  }
  return name;
}

/**
 * Whether a Session's own ledger header says it is somebody's subagent (3.9.0).
 *
 * The parent's `subagent/catalog` row is a notebook entry, not the identity: a
 * child created by an older Host (or by a path that never wrote the row) still
 * carries `origin: "subagent"` and `parentSession` in its own first frame. This
 * check is what lets those children be removed instead of being refused with
 * `E_RM_NOT_SUBAGENT` forever.
 *
 * @param {object|null|undefined} identity - header facts, when the caller has them.
 * @param {string} parentId - the parent this removal is about.
 * @returns {boolean} true when the header alone proves the relationship.
 */
function identityFromHeader(identity, parentId) {
  if (identity === null || typeof identity !== 'object') return false;
  if (identity.origin !== 'subagent') return false;
  const parent = typeof identity.parentSession === 'string' ? identity.parentSession.trim() : '';
  return parent !== '' && (parentId === '' || parent === parentId);
}

/**
 * Read-only pre-check. Writes nothing, so it doubles as the dry-run report.
 *
 * `events` counts every event line of the ledger, session header included;
 * `maxSeq` is the last seq (null when the ledger has no seq at all).
 * `registryHits.workspace` counts id references across the three registry
 * arrays (top level and nested), `registryHits.projcache` counts existing
 * projection-cache files.
 *
 * `parentLedger` and `childDir` are carried in the result because `applyPurge`
 * receives no ledger/child path of its own.
 *
 * `childIdentity` is the child's own header (`origin`, `parentSession`). It is
 * only consulted when the parent ledger has no catalog row for the child: the
 * header is the authority, the catalog row is the parent's own bookkeeping, and
 * a missing bookkeeping row must not turn a real subagent into "not a subagent".
 *
 * @param {{parentLedger:string,childDir:string,childId:string,workspaceJson:string,projcacheDir:string,childIdentity?:{origin?:string,parentSession?:string}}} input - absolute paths, the child id and optional header facts.
 * @returns {{ok:true,childId:string,parentSessionId:string|null,identity:'catalog'|'header',catalogEntries:number,alreadyRemoved:boolean,childDirExists:boolean,registryHits:{workspace:number,projcache:number},frames:number,events:number,ledgerBytes:number,maxSeq:number|null,parentLedger:string,childDir:string}|{ok:false,code:string,reason:string}} plan.
 */
export function planPurge({ parentLedger, childDir, childId, workspaceJson, projcacheDir, childIdentity = null }) {
  const id = typeof childId === 'string' ? childId.trim() : '';
  if (id === '') return fail(PLAN_CODES.notSubagent, 'childId is required');
  if (typeof parentLedger !== 'string' || parentLedger === '') {
    return fail(PLAN_CODES.missing, 'parentLedger is required');
  }

  let bytes;
  let ledgerBytes = 0;
  try {
    bytes = readFileSync(parentLedger);
    ledgerBytes = statSync(parentLedger).size;
  } catch (error) {
    if (error?.code === 'ENOENT') return fail(PLAN_CODES.missing, `no ledger at ${parentLedger}`);
    return fail(PLAN_CODES.corrupt, `cannot read ${parentLedger}: ${messageOf(error)}`);
  }

  let decoded;
  let header;
  try {
    decoded = decodeLedger(bytes);
    header = checkHealthy(decoded);
  } catch (error) {
    return fail(PLAN_CODES.corrupt, messageOf(error));
  }

  const facts = catalogFacts(decoded, id);
  const parentSessionId = typeof header.id === 'string' ? header.id : null;
  const identity = facts.catalog > 0 || facts.neutralized > 0
    ? 'catalog'
    : (identityFromHeader(childIdentity, parentSessionId ?? '') ? 'header' : '');
  if (identity === '') {
    return fail(PLAN_CODES.notSubagent, `no ${CATALOG_TYPE} event for ${id} in ${parentLedger}, and the child's own header does not say it is a subagent`);
  }

  let workspaceHits = 0;
  try {
    const workspace = readJsonFile(workspaceJson);
    if (workspace !== null) workspaceHits = stripRegistry(workspace.document, id);
  } catch (error) {
    return fail(PLAN_CODES.corrupt, messageOf(error));
  }

  return {
    ok: true,
    childId: id,
    parentSessionId,
    identity,
    catalogEntries: facts.catalog,
    // A child whose catalog row was already neutralized is done. A child that
    // never had one (identity 'header') is not: its directory and registry
    // entries are still there and must still go.
    alreadyRemoved: identity === 'catalog' && facts.catalog === 0,
    childIdentity,
    childDirExists: typeof childDir === 'string' && childDir !== '' ? existsSync(childDir) : false,
    registryHits: { workspace: workspaceHits, projcache: projcacheFiles(projcacheDir, id).length },
    frames: decoded.frames.length,
    events: decoded.events.length,
    // 3.20.4: what the receipt needs to say the cost out loud. Metadata only —
    // the file is not read a second time to get it.
    ledgerBytes,
    maxSeq: facts.maxSeq,
    parentLedger,
    childDir: typeof childDir === 'string' ? childDir : '',
  };
}

/**
 * Execute one purge. The plan is re-derived from disk first, so a stale or
 * hand-made plan cannot drive the writes. Any failure — including a failed
 * post-write verification — restores the ledger bytes, the child directory and
 * workspace.json, and returns `E_RM_ABORTED_ROLLED_BACK`.
 *
 * An already-neutralized child is a no-op: no backup directory, no write.
 *
 * @param {{plan:object,backupRoot:string,childId:string,workspaceJson:string,projcacheDir:string}} input - plan plus absolute paths.
 * @returns {{ok:boolean,alreadyRemoved?:boolean,catalogNeutralized?:number,backupPath?:string,dirMovedTo?:string|null,verified?:boolean,registry?:{workspace:boolean,projcache:number},code?:string,reason?:string}} outcome.
 */
export function applyPurge({ plan, backupRoot, childId, workspaceJson, projcacheDir }) {
  const abort = (reason) => ({ ok: false, code: ABORTED, reason });

  const id = typeof childId === 'string' ? childId.trim() : '';
  if (plan === null || typeof plan !== 'object' || plan.ok !== true) {
    return abort('planPurge() did not return a successful plan');
  }
  if (id === '' || plan.childId !== id) return abort('childId does not match the plan');
  if (typeof plan.parentLedger !== 'string' || plan.parentLedger === '') {
    return abort('the plan carries no parentLedger');
  }
  if (typeof backupRoot !== 'string' || backupRoot.trim() === '') return abort('backupRoot is required');

  const parentLedger = plan.parentLedger;
  const childDir = typeof plan.childDir === 'string' ? plan.childDir : '';

  // Re-check from disk; the caller's plan is only a hint. The header facts are
  // the one thing the plan must carry forward: they came from the child's own
  // ledger, which this function never reads.
  const fresh = planPurge({
    parentLedger,
    childDir,
    childId: id,
    workspaceJson,
    projcacheDir,
    childIdentity: plan.childIdentity ?? null,
  });
  if (fresh.ok !== true) return abort(`re-check before writing failed: ${fresh.reason}`);
  if (fresh.alreadyRemoved === true) return { ok: true, alreadyRemoved: true, catalogNeutralized: 0 };

  const backupPath = join(backupRoot, stampDir(backupRoot));
  const ledgerBackup = join(backupPath, 'ledgers', basename(parentLedger));
  const childBackup = join(backupPath, 'child', id);
  const workspaceBackup = join(backupPath, 'workspace.json');

  const state = {
    ledger: null,
    ledgerSha: '',
    childMoved: false,
    childBackup,
    workspace: null,
    workspaceWritten: false,
    projcache: [],
  };
  let neutralized = 0;
  let workspaceHits = 0;
  let verified;

  try {
    mkdirSync(join(backupPath, 'ledgers'), { recursive: true });
    const ledgerBytes = readFileSync(parentLedger);
    state.ledger = ledgerBytes;
    state.ledgerSha = sha256(ledgerBytes);
    writeFileSync(ledgerBackup, ledgerBytes);

    const workspace = readJsonFile(workspaceJson);
    if (workspace !== null) {
      state.workspace = workspace.bytes;
      writeFileSync(workspaceBackup, workspace.bytes);
    }

    // Step 1 — ledger: whole-file rewrite, validated on the `.tmp` copy first.
    // A child identified by its own header has no catalog row to neutralize, so
    // the parent ledger is not opened for writing at all (3.9.0): no event is
    // rewritten, nothing is invented to stand in for the missing row.
    if (fresh.catalogEntries > 0) {
      const rewritten = neutralizeLedger(ledgerBytes, id);
      if (rewritten.replaced !== fresh.catalogEntries) {
        throw new PurgeError(`neutralized ${rewritten.replaced} of ${fresh.catalogEntries} catalog entries`);
      }
      const temporary = `${parentLedger}.tmp`;
      writeFileSync(temporary, rewritten.bytes);
      checkLedgerFile(temporary, id, {
        frames: fresh.frames,
        events: fresh.events,
        catalog: fresh.catalogEntries,
      });
      neutralized = rewritten.replaced;
      renameSync(temporary, parentLedger);
    }

    // Step 2 — child Session directory: moved into the backup, never deleted.
    if (fresh.childDirExists === true) {
      mkdirSync(dirname(childBackup), { recursive: true });
      moveDir(childDir, childBackup);
      state.childMoved = true;
    }

    // Step 3 — registry and projection cache.
    if (workspace !== null) {
      workspaceHits = stripRegistry(workspace.document, id);
      if (workspaceHits > 0) {
        writeJsonAtomic(workspaceJson, workspace.document);
        state.workspaceWritten = true;
      }
    }
    for (const file of projcacheFiles(projcacheDir, id)) {
      state.projcache.push({ path: file, bytes: readFileSync(file) });
      rmSync(file, { force: true });
    }

    // Step 4 — read everything back, then write the manifest.
    verified = verifyApplied({
      parentLedger,
      childId: id,
      expectedCatalog: fresh.catalogEntries,
      expectedEvents: fresh.events,
      expectedFrames: fresh.frames,
      childDir,
      workspaceJson,
    });
    writeSums(backupPath);
    writeReport(backupPath, {
      iso: new Date().toISOString(),
      childId: id,
      parentSessionId: fresh.parentSessionId,
      parentLedger,
      childDir,
      dirMovedTo: state.childMoved ? childBackup : null,
      verified,
      catalogEntries: fresh.catalogEntries,
      neutralized,
      workspaceHits,
      projcacheRemoved: state.projcache.length,
      ledgerBackup,
      childBackup,
      workspaceBackup,
      workspaceJson,
    });
  } catch (error) {
    const notes = rollback(state, { parentLedger, childDir, workspaceJson });
    const suffix = notes.length === 0 ? '' : `; rollback notes: ${notes.join('; ')}`;
    return abort(`${messageOf(error)}${suffix}`);
  }

  return {
    ok: true,
    backupPath,
    catalogNeutralized: neutralized,
    dirMovedTo: state.childMoved ? childBackup : null,
    verified: true,
    registry: { workspace: state.workspaceWritten, projcache: state.projcache.length },
  };
}
