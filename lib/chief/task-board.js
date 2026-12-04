import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The task board's read-only side: turn `<DSH_HOME>/session-core/state.json`
 * into the flat shape the browser half draws.
 *
 * Why a separate module instead of a second reader inside graph-host.js: the
 * state file is owned by `core.js`/`coordination.js`, and the board must not
 * grow its own idea of where the file lives or what a task looks like. There is
 * exactly one path rule — the same `DSH_HOME` fallback graph-host.js uses for the
 * roster.
 *
 * The board is a view, never a writer: no state file, no cache file, no
 * in-memory copy that could go stale. Every request stats and reads the file.
 */

/** `<DSH_HOME>/session-core/state.json`, the file `core.js` persists into. */
export function tasksStatePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'session-core', 'state.json')
}

const COUNTED = Object.freeze(['open', 'in_progress', 'done', 'dropped'])

function text(value) {
  return typeof value === 'string' ? value : ''
}

function stamp(value) {
  return Number.isFinite(value) ? value : null
}

/** Longest single string the board ships; the rest is ellipsised. */
const TEXT_LIMIT = 4000

/** Most entries taken from one list field; a runaway ledger must not hang the page. */
const LIST_LIMIT = 200

function clip(value) {
  const body = typeof value === 'string' ? value : ''
  return body.length > TEXT_LIMIT ? `${body.slice(0, TEXT_LIMIT)}…` : body
}

/** A list of strings (acceptance, constraints, evidence) with empty entries dropped. */
function lines(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (out.length >= LIST_LIMIT) break
    const body = clip(entry)
    if (body !== '') out.push(body)
  }
  return out
}

/**
 * Notes and other stamped records keep their author and time: the drawer shows
 * who wrote what and when, so a bare string would lose the only structure they
 * have. Unknown shapes are dropped rather than guessed at.
 */
function records(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (out.length >= LIST_LIMIT) break
    if (entry === null || typeof entry !== 'object') continue
    const row = {
      at: stamp(entry.at),
      by: typeof entry.by === 'string' && entry.by !== '' ? text(entry.by) : null,
      text: clip(entry.text),
    }
    if (row.text !== '') out.push(row)
  }
  return out
}

function summary(value) {
  if (value === null || typeof value !== 'object') return null
  const row = {
    at: stamp(value.at),
    from: value.from === undefined || value.from === null ? null : text(value.from),
    kind: text(value.kind),
    messageId: text(value.messageId),
    threadId: text(value.threadId),
    preview: clip(value.preview),
  }
  return row.at === null && row.preview === '' ? null : row
}

/**
 * One persisted task → one row the board can draw.
 *
 * The board is click-to-open, so a row carries everything the drawer shows:
 * acceptance, red lines, evidence, the note bodies and the last message — not
 * just the counts the card needs. Three guards keep a pathological ledger from
 * becoming a pathological response: single strings stop at `TEXT_LIMIT`, list
 * fields stop at `LIST_LIMIT` entries, and `notes` also keeps its old meaning as
 * a count so the card badge stays a badge. Timestamps stay epoch ms — the client
 * formats them.
 */
function project(task) {
  return {
    taskId: task.taskId,
    title: text(task.title),
    status: text(task.status) || 'open',
    owner: task.owner === undefined || task.owner === null ? null : text(task.owner),
    assignee: task.assignee === undefined || task.assignee === null ? null : text(task.assignee),
    notes: Array.isArray(task.notes) ? task.notes.length : 0,
    noteEntries: records(task.notes),
    acceptance: lines(task.acceptance),
    constraints: lines(task.constraints),
    evidence: lines(task.evidence),
    module: text(task.module),
    kind: text(task.kind),
    cwd: clip(task.cwd),
    workspace: clip(task.workspace),
    threadIds: lines(task.threadIds),
    last: summary(task.last),
    timeoutMinutes: Number.isFinite(task.timeoutMinutes) ? task.timeoutMinutes : null,
    timeoutDeadline: stamp(task.timeoutDeadline),
    createdAt: stamp(task.createdAt),
    updatedAt: stamp(task.updatedAt),
    closedAt: stamp(task.closedAt),
  }
}

function countOf(tasks) {
  const counts = { open: 0, in_progress: 0, done: 0, dropped: 0, total: tasks.length }
  for (const task of tasks) if (COUNTED.includes(task.status)) counts[task.status] += 1
  return counts
}

/**
 * Read the task board.
 *
 * Never throws and never answers 500: a missing file, an unreadable file and a
 * broken file are three different answers the board has to draw differently, so
 * each one comes back as `ok:false` with its own `reason`. A valid JSON document
 * whose `tasks.tasks` is not an array is reported as `parse` for the same reason
 * — showing an empty board would hide a corrupted state file instead of
 * announcing it.
 *
 * @param {{path?: string}} [options] - `path` is for tests; the route never passes it.
 * @returns {Promise<object>} the contract shape shared with client.js.
 */
export async function describeTasks(options = {}) {
  const path = typeof options.path === 'string' && options.path !== '' ? options.path : tasksStatePath()

  let info
  try {
    info = await stat(path)
  } catch (error) {
    const code = error && error.code
    return {
      ok: false,
      reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'read',
      path,
      mtimeMs: 0,
      bytes: 0,
      ...(code === 'ENOENT' || code === 'ENOTDIR' ? {} : { error: String(error && error.message || error) }),
    }
  }

  const mtimeMs = Number.isFinite(info.mtimeMs) ? Math.round(info.mtimeMs) : 0
  const bytes = Number.isFinite(info.size) ? info.size : 0

  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    return { ok: false, reason: 'read', path, mtimeMs, bytes, error: String(error && error.message || error) }
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, reason: 'parse', path, mtimeMs, bytes, error: String(error && error.message || error) }
  }

  const stored = parsed?.tasks?.tasks
  if (!Array.isArray(stored)) {
    return {
      ok: false,
      reason: 'parse',
      path,
      mtimeMs,
      bytes,
      error: 'state.json has no tasks.tasks array',
    }
  }

  const tasks = stored
    .filter((task) => task !== null && typeof task === 'object' && typeof task.taskId === 'string' && task.taskId !== '')
    .map(project)

  return {
    ok: true,
    source: 'state.json',
    path,
    mtimeMs,
    bytes,
    counts: countOf(tasks),
    tasks,
  }
}
