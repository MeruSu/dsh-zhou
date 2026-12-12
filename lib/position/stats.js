/**
 * Tool-call statistics for positions.
 *
 * One row is `date | session | position | tool | count`, stored as one JSON
 * line per call batch under `<dir>/usage/YYYY-MM-DD.jsonl`. Only aggregates are
 * kept — never tool arguments or outputs.
 *
 * Queries always look at a rolling 28-natural-day window (today counts as day
 * 1), filter by position, and report per-tool totals in descending order with
 * their share of the position's total calls.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import { readJsonFile, writeJsonAtomic } from './fsjson.js'

export const USAGE_WINDOW_DAYS = 28

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

/* ------------------------------------------------------------------ helpers */

function pad2(value) {
  return String(value).padStart(2, '0')
}

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function addDays(date, delta) {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  copy.setDate(copy.getDate() + delta)
  return copy
}

/** `YYYY-MM-DD` in local time. */
export function dayKey(date) {
  const value = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(value.getTime())) return ''
  return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`
}

/** The day a row belongs to: an explicit `YYYY-MM-DD`, a Date, or nothing. */
function dayOf(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
    return dayKey(new Date(trimmed))
  }
  return dayKey(value)
}

function usageDir(dir) {
  return join(dir, 'usage')
}

function usageFile(dir, day) {
  return join(usageDir(dir), `${day}.jsonl`)
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function asCount(value) {
  if (value === undefined || value === null) return 1
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

function cleanRow(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const session = asText(raw.session)
  const position = asText(raw.position)
  const tool = asText(raw.tool)
  const count = asCount(raw.count)
  if (session === '' || position === '' || tool === '' || count === 0) return null
  return { session, position, tool, count }
}

/* ------------------------------------------------------------------- writes */

/**
 * Append one line per row to the matching day file.
 * Rows with a missing session/position/tool, a non-positive count or an
 * unreadable date are skipped; `written` counts lines actually appended.
 */
export function recordCalls(dir, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { written: 0 }
  const byDay = new Map()
  for (const raw of rows) {
    const row = cleanRow(raw)
    if (row === null) continue
    const day = dayOf(raw.date ?? raw.at ?? new Date())
    if (day === '') continue
    const line = JSON.stringify({ session: row.session, position: row.position, tool: row.tool, count: row.count }) + '\n'
    const bucket = byDay.get(day)
    if (bucket === undefined) byDay.set(day, [line])
    else bucket.push(line)
  }
  if (byDay.size === 0) return { written: 0 }
  mkdirSync(usageDir(dir), { recursive: true })
  let written = 0
  for (const [day, lines] of byDay) {
    appendFileSync(usageFile(dir, day), lines.join(''), 'utf8')
    written += lines.length
  }
  return { written }
}

/* -------------------------------------------------------------------- reads */

/** Every well-formed row of one day file; bad lines are skipped. */
export function readDay(dir, day) {
  const file = usageFile(dir, day)
  if (!existsSync(file)) return []
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const row = cleanRow(parsed)
    if (row !== null) rows.push(row)
  }
  return rows
}

/* ------------------------------------------------------------------ queries */

/**
 * Aggregate a rolling window for one position — or for every position at once
 * when `position` is absent (the fleet total `mps_tool_stats()` reports).
 *
 * `from` is the first day inside the window and `to` is today (inclusive),
 * so the window holds exactly `days` natural days.
 */
export function queryStats(dir, { position, days = USAGE_WINDOW_DAYS, now = new Date() } = {}) {
  const count = Math.max(1, Math.floor(Number.isFinite(days) ? days : USAGE_WINDOW_DAYS))
  const today = dayStart(now)
  const to = dayKey(today)
  const fromDate = addDays(today, -(count - 1))
  const from = dayKey(fromDate)
  const wanted = asText(position)
  const all = wanted === ''

  const perTool = new Map()
  let total = 0
  for (let offset = 0; offset < count; offset += 1) {
    const day = dayKey(addDays(fromDate, offset))
    if (day === '') continue
    for (const row of readDay(dir, day)) {
      if (!all && row.position !== wanted) continue
      total += row.count
      perTool.set(row.tool, (perTool.get(row.tool) ?? 0) + row.count)
    }
  }

  const tools = [...perTool.entries()]
    .map(([tool, calls]) => ({
      tool,
      count: calls,
      share: total > 0 ? Math.round((calls / total) * 10000) / 10000 : 0,
    }))
    .sort((a, b) => (b.count - a.count) || (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0))

  return { position: wanted, from, to, total, tools }
}

/* ---------------------------------------------------------------- backfill */

/** Where the backfill gate lives: `<dir>/backfill.json`. */
export const BACKFILL_FILE = 'backfill.json'

const EMPTY_BACKFILL = Object.freeze({
  backfilling: false,
  startedAt: null,
  finishedAt: null,
  backfilledAt: null,
  recorded: 0,
  skipped: 0,
})

/**
 * Read the backfill gate. A missing or unreadable file means "never ran", not
 * "running": the safe default is to look like a fresh install and let the audit
 * treat the sample as thin.
 */
export function readBackfillState(dir) {
  const raw = readJsonFile(join(dir, BACKFILL_FILE), null)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_BACKFILL }
  const state = { ...EMPTY_BACKFILL }
  for (const key of ['startedAt', 'finishedAt', 'backfilledAt']) {
    if (typeof raw[key] === 'string' && raw[key] !== '') state[key] = raw[key]
  }
  state.backfilling = raw.backfilling === true
  for (const key of ['recorded', 'skipped']) {
    const n = Number(raw[key])
    if (Number.isFinite(n) && n >= 0) state[key] = Math.floor(n)
  }
  // A file left behind by a killed process would otherwise stay "running"
  // forever and keep the audit permissive for good.
  if (state.backfilling && state.startedAt === null) state.backfilling = false
  return state
}

export function writeBackfillState(dir, patch) {
  const next = { ...readBackfillState(dir), ...patch }
  writeJsonAtomic(join(dir, BACKFILL_FILE), next)
  return next
}

/**
 * Replay historical call records (e.g. from session ledgers).
 * A run without a session/position/tool or with an unreadable `at` is skipped.
 */
export function backfill(dir, runs) {
  if (!Array.isArray(runs) || runs.length === 0) return { recorded: 0, skipped: 0 }
  const rows = []
  let skipped = 0
  for (const run of runs) {
    if (run === null || typeof run !== 'object'
      || asText(run.session) === '' || asText(run.position) === '' || asText(run.tool) === '') {
      skipped += 1
      continue
    }
    const day = dayOf(run.at)
    if (day === '') {
      skipped += 1
      continue
    }
    rows.push({ date: day, session: run.session, position: run.position, tool: run.tool, count: run.count })
  }
  const { written } = recordCalls(dir, rows)
  return { recorded: written, skipped }
}

/**
 * `backfill()` behind the gate: the switch is on disk while the replay runs, so
 * a reader on the other side of a restart still sees "the numbers are still
 * being written". `backfilledAt` is stamped once the replay finishes — and only
 * then, so a killed run does not look complete.
 */
export function runBackfill(dir, runs, { now = new Date() } = {}) {
  const startedAt = now.toISOString()
  writeBackfillState(dir, { backfilling: true, startedAt, finishedAt: null })
  let result
  try {
    result = backfill(dir, runs)
  } catch (error) {
    writeBackfillState(dir, { backfilling: false, startedAt, finishedAt: new Date().toISOString(), recorded: 0, skipped: 0 })
    throw error
  }
  const finishedAt = new Date().toISOString()
  writeBackfillState(dir, {
    backfilling: false,
    startedAt,
    finishedAt,
    backfilledAt: finishedAt,
    recorded: result.recorded,
    skipped: result.skipped,
  })
  return { ...result, backfilledAt: finishedAt }
}

/* -------------------------------------------------------------------- prune */

/**
 * Delete usage day files older than the retention window (today counts as
 * one of the kept days). Non-day files are left alone.
 */
export function pruneOlderThan(dir, { days = 400, now = new Date() } = {}) {
  const keep = Math.max(1, Math.floor(Number.isFinite(days) ? days : 400))
  const cutoff = dayKey(addDays(dayStart(now), -(keep - 1)))
  const folder = usageDir(dir)
  if (!existsSync(folder)) return { removed: [] }
  const removed = []
  for (const name of readdirSync(folder)) {
    const match = DAY_FILE.exec(name)
    if (match === null) continue
    if (match[1] >= cutoff) continue
    const file = join(folder, name)
    try {
      unlinkSync(file)
      removed.push(file)
    } catch {
      /* a file we cannot delete stays; the next sweep tries again */
    }
  }
  removed.sort()
  return { removed }
}
