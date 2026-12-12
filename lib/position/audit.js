/**
 * The automatic audit that runs on every tool-surface write for a position.
 *
 * A write is any tier move — into `base`, into `more`, into `demand`, or into
 * `disabled`. The sample is the position's own 28-day call total, and each
 * tool's share is its own count over that total:
 *
 *   share  > 1%  → the tool may not sit in `more`       (a hot tool is not "rare")
 *   share >= 3%  → the tool must be resident (`base`)   (a hot tool is not "on demand")
 *
 * 3% contains 1%, so a tool at or above 3% is reported once, as `must-base`;
 * it is never also reported as `more-blocked`. Below 1000 calls nothing is
 * blocked — the numbers are too thin to steer a decision — but the result
 * warns instead of staying silent.
 *
 * Everything here is pure: no file reads, no network, no clock, no logging.
 */

/** Below this many calls in the window the audit only warns. */
export const SAMPLE_THRESHOLD = 1000

/** Above this share a tool may not be moved to `more`. */
export const MORE_MAX_SHARE = 0.01

/** At or above this share a tool must be resident (`base`). */
export const BASE_MIN_SHARE = 0.03

/**
 * Bookkeeping tools never counted in the sample, neither the numerator nor the
 * denominator: they manage the surface, they are not work the surface is for.
 */
export const AUDIT_EXCLUDED = ['mps_pos_list', 'mps_tool_status', 'mps_tool_root', 'mps_tool_stats']

const INSUFFICIENT_NOTE = '样本不足，仅供参考'
const BACKFILLING_NOTE = '历史统计还在回填，本次不拦（回填完成后再按 1%/3% 判）'
const PCT_DIGITS = 2

function isFiniteCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** The window total, or 0 when the caller handed us something unusable. */
function totalOf(stats) {
  return isFiniteCount(stats?.total) ? stats.total : 0
}

function countOf(tool, stats) {
  const name = typeof tool === 'string' ? tool : String(tool ?? '')
  if (name === '') return 0
  const tools = Array.isArray(stats?.tools) ? stats.tools : []
  for (const entry of tools) {
    if (entry === null || typeof entry !== 'object') continue
    if (entry.tool !== name) continue
    return isFiniteCount(entry.count) ? entry.count : 0
  }
  return 0
}

/**
 * A tool's share of the position's window, as a raw ratio.
 * 0 when the tool has no row or the window is empty.
 */
export function shareOf(tool, stats) {
  const total = totalOf(stats)
  if (total === 0) return 0
  return countOf(tool, stats) / total
}

/**
 * Turn raw call rows into one position's audit sample.
 *
 * `runs` — `[{ position, tool, count }]`, one row per (position, tool) bucket.
 * `position` — the position the audit is for; other positions' rows are dropped.
 *
 * Bookkeeping tools (`AUDIT_EXCLUDED`) are dropped from both the numerator and
 * the denominator. Assembling a tool surface is not a tool call, so it never
 * appears in `runs` and cannot inflate the sample.
 *
 * Returns `{ total, tools: [{ tool, count }] }`, tools sorted by count
 * descending, ties by name ascending — a stable shape the reviewer can read.
 */
export function auditStats(runs, position) {
  const list = Array.isArray(runs) ? runs : []
  const wanted = typeof position === 'string' ? position : ''
  if (wanted === '') return { total: 0, tools: [] }

  const counts = new Map()
  for (const run of list) {
    if (run === null || typeof run !== 'object') continue
    if (run.position !== wanted) continue
    const tool = typeof run.tool === 'string' ? run.tool.trim() : ''
    if (tool === '' || AUDIT_EXCLUDED.includes(tool)) continue
    if (!isFiniteCount(run.count)) continue
    counts.set(tool, (counts.get(tool) ?? 0) + run.count)
  }

  const tools = Array.from(counts, ([tool, count]) => ({ tool, count }))
  tools.sort((a, b) => (b.count - a.count) || (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0))
  const total = tools.reduce((sum, entry) => sum + entry.count, 0)
  return { total, tools }
}

/**
 * Collapse repeated moves to one per tool, last occurrence winning.
 * The same tool twice is a caller slip, not a second decision.
 */
function movesByTool(change) {
  const raw = Array.isArray(change) ? change : change?.moves
  const list = Array.isArray(raw) ? raw : []
  const byTool = new Map()
  for (const move of list) {
    if (move === null || typeof move !== 'object') continue
    const tool = typeof move.tool === 'string' ? move.tool.trim() : ''
    if (tool === '') continue
    byTool.set(tool, { tool, from: move.from, to: move.to, groupId: move.groupId })
  }
  return byTool
}

function pctOf(share) {
  const factor = 10 ** PCT_DIGITS
  return Math.round(share * 100 * factor) / factor
}

/**
 * Audit one write against the position's 28-day statistics.
 *
 * `change` — `{ position, moves: [{ tool, from, to, groupId? }] }`, where `to`
 * is one of `base | more | demand | disabled`. A bare moves array is still
 * accepted (the pre-0.2 shape) and is treated as `{ moves }`.
 * `stats` — `{ total, tools: [{ tool, count }] }`; `total` is the denominator.
 */
export function auditChange(change, stats, meta = {}) {
  const sample = totalOf(stats)
  const list = movesByTool(change)
  const blocked = []
  const warnings = []
  const forced = []

  // While the historical replay is still writing, the window is short by
  // construction: block nothing, but say why the numbers cannot be trusted yet.
  if (meta?.backfilling === true) {
    const note = BACKFILLING_NOTE
    warnings.push(note)
    return {
      ok: true,
      sample,
      note,
      blocked,
      warnings,
      forced,
      backfilling: true,
      summary: `统计正在回填${typeof meta.startedAt === 'string' && meta.startedAt !== '' ? `（自 ${meta.startedAt}）` : ''}，${note}`,
    }
  }

  if (sample < SAMPLE_THRESHOLD) {
    warnings.push(INSUFFICIENT_NOTE)
    return {
      ok: true,
      sample,
      note: INSUFFICIENT_NOTE,
      blocked,
      warnings,
      forced,
      summary: `样本 ${sample} 次，${INSUFFICIENT_NOTE}`,
    }
  }

  for (const { tool, to } of list.values()) {
    const share = shareOf(tool, stats)
    const count = countOf(tool, stats)
    if (share >= BASE_MIN_SHARE) {
      if (to !== 'base') {
        blocked.push({ tool, reason: 'must-base', pct: pctOf(share), count })
        forced.push({ tool, to: 'base' })
      }
      continue
    }
    if (share > MORE_MAX_SHARE && to === 'more') {
      blocked.push({ tool, reason: 'more-blocked', pct: pctOf(share), count })
    }
  }

  const ok = blocked.length === 0
  if (ok) {
    return {
      ok,
      sample,
      note: null,
      blocked,
      warnings,
      forced,
      summary: `样本 ${sample} 次，本次改动无违规`,
    }
  }

  const clauses = blocked.map((entry) => (
    entry.reason === 'must-base'
      ? `${entry.tool} 占 ${entry.pct}%，必须常驻`
      : `${entry.tool} 占 ${entry.pct}%，不能放 more`
  ))
  return {
    ok,
    sample,
    note: null,
    blocked,
    warnings,
    forced,
    summary: `样本 ${sample} 次：${clauses.join('；')}`,
  }
}
