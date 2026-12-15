/**
 * The four management tools a position grants (SPEC §2).
 *
 * The model keeps them: `mps_pos_list` (who exists), `mps_tool_list` (the
 * sheet, four tiers), `mps_tool_root` (write the whole sheet at once — the one
 * writer), `mps_tool_stats` (28-day counts by tool).
 *
 * Three shapes follow from the sheet and are easy to get backwards:
 *
 *  - **Write first, statistics second.** A reply that changed something says so
 *    first; counts are `mps_tool_stats`, a separate call, never appended to the
 *    write receipt (SPEC §5).
 *  - **Every write passes the audit.** `mps_tool_root` asks `auditChange()`
 *    before touching the file (SPEC §6); a refusal writes nothing. A refused
 *    write names the file to edit by hand (SPEC §9).
 *  - **`mps_tool_list` is read-only unless `open`/`close` is given.** Those
 *    two knock the caller's own gate: they change what the *calling* Session
 *    loads on its next message, never the sheet on disk.
 *
 * @module dsh-position/tools
 */

import { join } from 'node:path'

import { defineTool } from '../chief/toolkit.js'
import { toolDefinitions } from '../chief/tool-registry.js'
import { AUDIT_EXCLUDED, auditChange, auditStats } from './audit.js'
import { readBackfillState } from './stats.js'
import { MORE_GROUP_ID } from './surface.js'
import { STATE_VERSION, migratePosition, upsertPosition } from './store.js'
import { TIER_LABELS, TIERS, makeRow, rowsOf } from './table.js'
import {
  MODES,
  TIER_BY_WRITE_NAME,
  TIER_WRITE_NAMES,
  planFor,
  readRootArgs,
  sheetCounts,
} from './root.js'

/** The four tool names, in the order the sheet documents them. */
export const TOOL_NAMES = ['mps_pos_list', 'mps_tool_list', 'mps_tool_root', 'mps_tool_stats']

/**
 * The tier names a caller writes, and the keys the file stores.
 *
 * The sheet is read by a model, so the four tiers are named in the language the
 * sheet prints them in; the file keeps the keys. One table, two spellings, and
 * `mps_tool_list({json:true})` hands back exactly what `mps_tool_root` takes.
 * The table itself lives in `lib/root.js`, next to the code that reads it.
 */
export { TIER_WRITE_NAMES }

/** How many statistics rows a reply carries. */
export const TOP_STATS = 10

const FALLBACK_DIR = '$DSH_HOME/dsh-zhou/position'

/* --------------------------------------------------------------- schemas */

const rowItem = {
  type: 'object',
  additionalProperties: false,
  required: ['tier'],
  properties: {
    tool: { type: 'string', description: '单个工具：改这一行。' },
    group: { type: 'string', description: '整组：该组所有工具一起改（只在 mode "row" 下合法）。' },
    tier: { type: 'string', enum: ['常驻', '常驻组', '不常用组', '禁用'] },
  },
}

const groupItem = {
  type: 'object',
  additionalProperties: false,
  required: ['group', 'tier', 'tools'],
  properties: {
    group: { type: 'string' },
    tier: { type: 'string' },
    tools: { type: 'array', items: { type: 'string' } },
  },
}

const positionItem = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'label', 'description'],
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    description: { type: 'string' },
  },
}

const statsItem = {
  type: 'object',
  additionalProperties: false,
  required: ['tool', 'count', 'share'],
  properties: {
    tool: { type: 'string' },
    count: { type: 'integer' },
    share: { type: 'number' },
  },
}

const blockedItem = {
  type: 'object',
  additionalProperties: false,
  required: ['tool', 'reason', 'pct', 'count'],
  properties: {
    tool: { type: 'string' },
    reason: { type: 'string' },
    pct: { type: 'number' },
    count: { type: 'integer' },
  },
}

/** `mps_pos_list` output. */
export const POS_LIST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'summary'],
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    positions: { type: 'array', items: positionItem },
  },
}

/** `mps_tool_list` output. */
export const STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'summary'],
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    position: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    writing: { type: 'boolean' },
    base: { type: 'array', items: { type: 'string' } },
    groups: { type: 'array', items: groupItem },
    rows: { type: 'array', items: rowItem },
  },
}

/** One position's line in a `mps_tool_root` receipt. */
const rootResultItem = {
  type: 'object',
  additionalProperties: false,
  required: ['position', 'ok', 'written', 'removed', 'groups', 'warnings'],
  properties: {
    position: { type: 'string' },
    ok: { type: 'boolean' },
    written: { type: 'integer' },
    removed: { type: 'integer' },
    groups: { type: 'integer' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
}

/** `mps_tool_root` output. */
export const ROOT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'summary'],
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    mode: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    position: { type: 'string' },
    written: { type: 'integer' },
    removed: { type: 'integer' },
    groups: { type: 'integer' },
    results: { type: 'array', items: rootResultItem },
    warnings: { type: 'array', items: { type: 'string' } },
    errors: { type: 'array', items: { type: 'string' } },
    blocked: { type: 'array', items: blockedItem },
    hint: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  },
}

/** `mps_tool_stats` output. */
export const STATS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'summary'],
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    position: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    total: { type: 'integer' },
    stats: { type: 'array', items: statsItem },
  },
}

/* ------------------------------------------------------------------ input */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** A `Map` or a plain object, as a plain object. */
function toObject(value) {
  if (value instanceof Map) return Object.fromEntries(value)
  if (isPlainObject(value)) return { ...value }
  return {}
}

/** The session a tool call came from: `exec.agent` is the DSH Agent. */
function sessionIdOf(exec) {
  const agent = exec?.agent
  const id = agent?.id ?? agent?.session?.id ?? exec?.sessionId
  return typeof id === 'string' && id !== '' ? id : null
}

/**
 * Load the documents, then fold any pre-table row into a sheet.
 *
 * A file written before the sheet existed must still load: `migratePosition()`
 * turns its four tier arrays (and the old group library) into rows, so nothing
 * downstream has to know two shapes.
 */
function readDocs(ctx) {
  const store = (typeof ctx?.loadStore === 'function' ? ctx.loadStore() : ctx?.store) ?? {}
  const groups = Array.isArray(store.groups)
    ? store.groups
    : Array.isArray(store.groups?.groups) ? store.groups.groups : []
  const positions = {}
  for (const [key, row] of Object.entries(toObject(store.positions))) {
    if (!isPlainObject(row)) continue
    positions[key] = migratePosition({ ...row, id: typeof row.id === 'string' && row.id !== '' ? row.id : key }, groups)
  }
  const bindings = {}
  for (const [key, value] of Object.entries(toObject(store.bindings))) {
    if (typeof value === 'string' && value !== '') bindings[key] = value
  }
  return {
    positions: { version: STATE_VERSION, positions },
    bindings: { version: STATE_VERSION, bindings },
    groups,
  }
}

/** The position a session is bound to, or null. */
function positionForSession(docs, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const positionId = docs.bindings.bindings[sessionId]
  if (typeof positionId !== 'string') return null
  const row = docs.positions.positions[positionId]
  return isPlainObject(row) ? row : null
}

/** A position by id, or null. */
function positionById(docs, positionId) {
  const row = docs.positions.positions[positionId]
  return isPlainObject(row) ? row : null
}

/** The backfill gate, read from the data directory; never throws into a tool. */
function backfillOf(ctx) {
  try {
    if (typeof ctx?.readBackfillState === 'function') return ctx.readBackfillState()
    const dir = typeof ctx?.dir === 'string' && ctx.dir !== '' ? ctx.dir : FALLBACK_DIR
    return readBackfillState(dir)
  } catch {
    return null
  }
}

/** The one file a caller can edit by hand when an audit refuses a write. */
function fallbackHint(ctx, name) {
  const dir = typeof ctx?.dir === 'string' && ctx.dir !== '' ? ctx.dir : FALLBACK_DIR
  return `改文件兜底：${join(dir, name)}`
}

/**
 * One position's 28-day table, with the four bookkeeping tools kept out of both
 * the numerator and the denominator (SPEC §5). `null` means "every position".
 */
function statsOf(ctx, positionId) {
  const raw = typeof ctx?.queryStats === 'function' ? ctx.queryStats(positionId ?? undefined) : null
  const rows = Array.isArray(raw?.tools)
    ? raw.tools.filter((row) => isPlainObject(row) && typeof row.tool === 'string')
    : []
  const total = Number(raw?.total)
  const baseTotal = Number.isFinite(total) && total > 0 ? total : 0
  const shareOf = (count, from) => (from > 0 ? count / from : 0)

  const keep = (row) => !AUDIT_EXCLUDED.includes(row.tool)
  if (rows.every(keep)) {
    return {
      total: baseTotal,
      tools: rows.map((row) => ({
        tool: row.tool,
        count: Math.max(0, Number(row.count) || 0),
        share: Number.isFinite(Number(row.share)) ? Number(row.share) : shareOf(Number(row.count) || 0, baseTotal),
      })),
    }
  }

  const kept = rows.filter(keep).map((row) => ({ position: positionId ?? '', tool: row.tool, count: Math.max(0, Number(row.count) || 0) }))
  // `auditStats` filters by position and treats an empty id as "nothing"; an
  // all-position read has no id to match, so it sums the kept rows itself.
  const clean = positionId === null
    ? { total: kept.reduce((sum, row) => sum + row.count, 0), tools: kept }
    : auditStats(kept, positionId)
  const tools = clean.tools
    .slice()
    .sort((a, b) => (b.count - a.count) || (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0))
  return {
    total: clean.total,
    tools: tools.map((row) => ({ tool: row.tool, count: row.count, share: shareOf(row.count, clean.total) })),
  }
}

/* ------------------------------------------------------------ formatting */

const pct = (share) => `${Math.round(share * 1000) / 10}%`

/** The four tiers as lines: a resident tool is a line of its own, a group is a
 * header plus its tools — the sheet's shape, printed. */
function statusLines(rows) {
  const lines = []
  for (const tier of TIERS) {
    const inTier = rows.filter((row) => row.tier === tier)
    lines.push(`${TIER_LABELS[tier]}（${inTier.length}）`)
    if (inTier.length === 0) {
      lines.push('  —')
      continue
    }
    const loose = inTier.filter((row) => row.group === '')
    for (const row of loose) lines.push(`  ${row.tool}`)
    const groups = new Map()
    for (const row of inTier) {
      if (row.group === '') continue
      if (!groups.has(row.group)) groups.set(row.group, [])
      groups.get(row.group).push(row.tool)
    }
    for (const [group, tools] of groups) {
      lines.push(`  ${group}`)
      for (const tool of tools) lines.push(`    ${tool}`)
    }
  }
  return lines.join('\n')
}

/* --------------------------------------------------------------- actions */

function posListOf(ctx) {
  const docs = readDocs(ctx)
  const positions = Object.values(docs.positions.positions)
    .map((position) => {
    
  const rows = rowsOf(position)
      const groups = new Set(rows.map((row) => row.group).filter((name) => name !== ''))
      const preset = typeof position.preset === 'string' && position.preset !== '' ? position.preset : '无'
      const description = `${rows.length} 个工具 · ${groups.size} 个组 · preset ${preset}`
      return { id: position.id, label: position.label, description }
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const summary = positions.length === 0
    ? '还没有任何职位。'
    : `${positions.length} 个职位：\n` + positions.map((p) => `- ${p.id} · ${p.label} · ${p.description}`).join('\n')
  return { ok: true, summary, positions }
}

/**
 * `all:true`：直接报注册表，以及表里有行但此刻不在注册表里的离线项。
 * 离线只做标记，不删行、不改档。
 */
function registryListing(ctx, position) {
  // The Host keeps the registry behind `ctx.get('tools')` — asking `ctx.schemas`
  // returns nothing at all (that mistake shipped in 3.34.5: every row showed
  // as offline because the reader was always empty).
  // The tool context here is our own adapter, not the Cordis context: the
  // registry normally arrives as availableSchemas(), and the fallback below is
  // only for a context that carries the service itself. Either way the entries
  // come from `lib/chief/tool-registry.js`, which knows whether this kernel
  // answers `getAll(scope)` (0.3.x) or the deleted `definitions()`; reading
  // `schemas()` here is what once marked every row offline.
  const reader =
    (typeof ctx?.availableSchemas === 'function' ? ctx.availableSchemas : null)
    ?? (typeof ctx?.get === 'function'
      ? (() => {
          const service = ctx.get('tools')
          return service === undefined || service === null ? null : () => toolDefinitions(service)
        })()
      : null)
  let list = []
  try {
    const raw = reader ? reader() : []
    list = Array.isArray(raw) ? raw : []
  } catch {
    list = []
  }
  const online = list
    .filter((one) => typeof one?.name === 'string' && one.name !== '')
    .map((one) => ({ name: one.name, plugin: typeof one.plugin === 'string' ? one.plugin : '' }))
  const known = new Set(online.map((one) => one.name))
  const offline = rowsOf(position)
    .map((row) => (typeof row?.tool === 'string' ? row.tool : ''))
    .filter((name) => name !== '' && !known.has(name))
  const lines = [
    `注册表 ${online.length} 件`,
    ...online.map((one) => (one.plugin === '' ? one.name : `${one.name} — ${one.plugin}`)),
  ]
  if (offline.length > 0) {
    lines.push('', `离线 ${offline.length} 件（表里有行、注册表里没有；行保留，档位不变）：`)
    lines.push(...offline.map((name) => `${name} — 离线`))
  }
  return {
    ok: true,
    writing: false,
    position: position.id,
    base: [],
    groups: [],
    rows: [],
    registry: online,
    offline,
    summary: lines.join('\n'),
  }
}

/**
 * The live Agent behind a Session id.
 *
 * `applyLoad` ends in `refresh`, and `refresh` asks `deps.schemasOf(agent)` for
 * the tool set this Agent is admitted to. The Agent scope is where a preset
 * mounts its own kernel tools, so a stand-in `{ id }` cannot answer it: 3.37.0
 * passed exactly that, the refresh bailed out with `no-tools-service`, and
 * `state.loaded` moved while `state.allowed` — the set `enforce.js` gates
 * dispatch on — did not. A group could then be opened (the reply said so) and
 * its members still answered `unknown tool`.
 *
 * A context that cannot reach the roster is not an error: the id-shaped
 * stand-in comes back and `refresh` reports its own refusal.
 */
function liveAgentOf(ctx, sessionId) {
  try {
    const roster = typeof ctx?.agents === 'function' ? ctx.agents() : ctx?.get?.('agents')
    const found = roster?.list?.()?.find?.((entry) => entry?.id === sessionId)
    if (found !== undefined && found !== null) return found
  } catch {
    /* a missing or throwing roster means "no live Agent", not a failed call */
  }
  return { id: sessionId }
}

/**
 * The dependency bundle `refresh` needs for one Agent.
 *
 * The position context is not that bundle: it carries the store and the runtime,
 * not `schemasOf` / `registrySchemas` / `restrict`. Passing it was the other half
 * of the same defect, so the wiring that can build the real thing is asked for
 * it (`depsFor` on the context); a caller that cannot build one still gets the
 * old argument and `refresh` says why it refused.
 */
function depsForLoad(ctx, agent) {
  try {
    if (typeof ctx?.depsFor === 'function') return ctx.depsFor(agent)
  } catch {
    /* fall through: an unusable bundle is a refused refresh, not a failed call */
  }
  return ctx
}

function statusOf(ctx, docs, sessionId, args) {
  const owned = positionForSession(docs, sessionId)
  const requested = typeof args?.position === 'string' ? args.position.trim() : ''
  const position = requested === ''
    ? owned
    : positionById(docs, requested) ?? (owned && owned.id === requested ? owned : null)

  if (!position) {
    return {
      ok: false,
      writing: false,
      position: null,
      base: [],
      groups: [],
      rows: [],
      summary: requested === ''
        ? (owned === null ? '当前会话没有绑定职位，请给出职位 id。' : '没有可读的职位。')
        : `没有这个职位：${requested}`,
    }
  }

  if (args?.all === true) return registryListing(ctx, position)

  const rows = rowsOf(position)
  const open = typeof args?.open === 'string' ? args.open.trim() : ''
  const close = typeof args?.close === 'string' ? args.close.trim() : ''
  const rawGet = args?.get
  const get = (Array.isArray(rawGet) ? rawGet : typeof rawGet === 'string' ? [rawGet] : [])
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry !== '')
  let writing = false
  const notes = []
  const mine = Boolean(owned && owned.id === position.id)

  if (open !== '' || close !== '') {
    const action = close !== '' ? 'unload' : 'load'
    const group = close !== '' ? close : open
    // The gate belongs to a Session, so only the caller's own position can be
    // opened: nether the sheet nor another Session's gate may be touched here.
    if (!mine) {
      notes.push(`开闸是会话自己的事：只有调用者所在职位（当前：${owned?.id ?? '无'}）能开/关，${position.id} 不改动。`)
    } else if (typeof ctx?.runtime?.applyLoad !== 'function') {
      notes.push('运行时不可用，没有改动开闸状态。')
    } else {
      try {
        const agent = liveAgentOf(ctx, sessionId)
        ctx.runtime.applyLoad(
          agent,
          { action, group: group === MORE_GROUP_ID ? MORE_GROUP_ID : group },
          depsForLoad(ctx, agent),
        )
        writing = true
        // Nothing else will mark this stale: the sheet did not move and the
        // registry did not change, and `flush` only recomputes when it is dirty.
        // Marking is safe from here (`refresh` itself is not: it calls
        // `restrict`, which re-enters `tools/change`).
        ctx.runtime?.markDirty?.()
        if (action === 'load') ctx.recent?.markOpened?.(sessionId, group)
        notes.push(`已${action === 'load' ? '打开' : '关闭'}组 ${group}，下一条消息生效。`)
      } catch (error) {
        notes.push(`开闸失败：${error?.message ?? error}`)
      }
    }
  }

  if (get.length > 0) {
    if (!mine) {
      notes.push(`按名领取同样是会话自己的事：只有调用者所在职位（当前：${owned?.id ?? '无'}）能领，${position.id} 不改动。`)
    } else if (typeof ctx?.runtime?.applyLoad !== 'function') {
      notes.push('运行时不可用，没有改动工具面。')
    } else {
      try {
        const agent = liveAgentOf(ctx, sessionId)
        ctx.runtime.applyLoad(agent, { action: 'load', tools: get }, depsForLoad(ctx, agent))
        ctx.runtime?.markDirty?.()
        ctx.recent?.markHeld?.(sessionId, get)
        writing = true
        notes.push(`已领取 ${get.length} 个工具：${get.join(', ')}，下一条消息生效。`)
      } catch (error) {
        notes.push(`领取失败：${error?.message ?? error}`)
      }
    }
  }
  const note = notes.join('\n')

  const lines = [`职位 ${position.id} · ${position.label}`, statusLines(rows)]
  // An empty sheet is not "no tools" — it is no restriction at all, and saying
  // nothing here lets a caller read the blank table as "everything is off".
  if (rows.length === 0) lines.push('本卡未铺表：不限制任何工具（要收窄就铺表；要全禁就给每行写 `禁用`）')
  if (note !== '') lines.push(note)
  return {
    ok: true,
    summary: lines.join('\n'),
    position: position.id,
    writing,
    base: rows.filter((row) => row.tier === 'base').map((row) => row.tool),
    groups: groupsFrom(rows),
    // The same shape `mps_tool_root` takes, so a read can be edited and written
    // back without translation: `group` is present only where it is legal.
    rows: rows.map((row) => ({
      tool: row.tool,
      tier: TIER_WRITE_NAMES[row.tier],
      ...(row.group !== '' && (row.tier === 'baseGroups' || row.tier === 'more') ? { group: row.group } : {}),
    })),
  }
}

function groupsFrom(rows) {
  const seen = new Map()
  for (const row of rows) {
    if (row.group === '' || row.tier === 'base') continue
    if (!seen.has(row.group)) seen.set(row.group, { group: row.group, tier: row.tier, tools: [] })
    const entry = seen.get(row.group)
    // One banned member bans the group: `disabled` outranks any live tier.
    if (entry.tier !== 'disabled' && row.tier === 'disabled') entry.tier = 'disabled'
    entry.tools.push(row.tool)
  }
  return [...seen.values()]
}

/* ------------------------------------------------------------ audit gate */

/**
 * Ask the audit about one whole-sheet write, then write.
 *
 * The sheet is replaced, so every row that changes tier is a move the 1%/3%
 * rules see; rows that keep their tier are not moves and are not looked at.
 * A refusal writes nothing at all.
 */
function writeThroughAudit(ctx, position, table) {
  const before = new Map(rowsOf(position).map((row) => [row.tool, row.tier]))
  const moves = []
  for (const row of table) {
    const was = before.get(row.tool)
    if (was === undefined || was === row.tier) continue
    moves.push({ tool: row.tool, from: was, to: row.tier, groupId: row.group })
  }
  if (moves.length === 0) return { ok: true, audit: null, moves }
  const gate = backfillOf(ctx)
  const audit = auditChange(
    { position: position.id, moves },
    statsOf(ctx, position.id),
    gate === null ? {} : { backfilling: gate.backfilling, startedAt: gate.startedAt },
  )
  if (!audit.ok) {
    return { ok: false, blocked: audit.blocked, moves, hint: fallbackHint(ctx, 'positions.json') }
  }
  return { ok: true, audit, moves }
}

const TOOL_NAME = /^[A-Za-z0-9_.:@/-]+$/
const GROUP_NAME = /^[^\s\u0000-\u001f\u007f]{1,40}$/u

/**
 * Check a whole sheet before anything is written, and shape it for the file.
 *
 * Every problem is collected rather than thrown on the first one: a caller
 * fixing ten rows should learn about all ten problems in one reply, and the
 * file must not move unless the whole sheet is good.
 */
function rootOf(ctx, docs, sessionId, args) {
  const parsed = readRootArgs(docs, sessionId, args)
  const errors = [...parsed.errors]
  const warnings = [...parsed.warnings]

  const targets = []
  if (parsed.targets.length === 0 && parsed.errors.length === 0) {
    const owned = positionForSession(docs, sessionId)
    if (owned) targets.push(owned)
    else {
      const available = Object.keys(docs.positions.positions).sort()
      errors.push('当前会话没有绑定职位，请给出 position 或 positions。'
        + (available.length > 0 ? '可用职位：' + available.join(' / ') : ''))
    }
  } else {
    for (const id of parsed.targets) {
      const position = positionById(docs, id)
      if (position) targets.push(position)
      else {
        const available = Object.keys(docs.positions.positions).sort()
        errors.push('没有这个职位：' + id + '。可用职位：' + (available.join(' / ') || '（一个也没有）'))
      }
    }
  }

  if (errors.length > 0 || parsed.mode === '') {
    return {
      ok: false,
      mode: parsed.mode === '' ? null : parsed.mode,
      results: [],
      summary: '没有写入：' + errors.length + ' 处不合法。\n' + errors.map((line) => '  ' + line).join('\n'),
      errors,
      warnings,
    }
  }

  // Plan every position before touching the file: one bad target refuses the
  // whole call, which is what "write the same sheet to five positions" means.
  const plans = []
  for (const position of targets) {
    const plan = planFor(ctx, docs, position, parsed.mode, parsed.entries)
    if (!plan.ok) errors.push(...plan.errors.map((line) => position.id + ': ' + line))
    // An empty sheet means "narrow nothing" (that is what makes the Temp card
    // usable), so it must only ever come from a card that was never laid out —
    // never from a write. A wipe that lands here would silently widen a card to
    // the whole registry, which is exactly the accident this refuses.
    else if (plan.table.length === 0) {
      errors.push(position.id + ': 表不能写空——要全部放开就别铺表（空表 = 不限制），要全部禁就给每行写 `禁用`')
    } else plans.push({ position, plan })
    for (const warning of plan.warnings) if (!warnings.includes(warning)) warnings.push(warning)
  }
  if (errors.length > 0) {
    return {
      ok: false,
      mode: parsed.mode,
      results: [],
      summary: '没有写入：' + errors.length + ' 处不合法，一个职位都没改。\n' + errors.map((line) => '  ' + line).join('\n'),
      errors,
      warnings,
    }
  }

  // Audit every position's moves before writing any of them.
  const audits = new Map()
  const blocked = []
  for (const { position, plan } of plans) {
    const gate = writeThroughAudit(ctx, position, plan.table)
    if (!gate.ok) blocked.push(...(gate.blocked ?? []))
    audits.set(position.id, gate)
  }
  if (blocked.length > 0) {
    const first = plans[0] ? audits.get(plans[0].position.id) : null
    return {
      ok: false,
      mode: parsed.mode,
      results: [],
      blocked,
      hint: first?.hint ?? null,
      summary: '审核拦下了这次写入，没有改动任何文件。'
        + blocked.map((item) => '\n  ' + item.tool + '：' + item.reason).join(''),
      errors,
      warnings,
    }
  }

  let next = docs.positions
  const results = []
  const lines = []
  for (const { position, plan } of plans) {
    const before = rowsOf(position)
    next = upsertPosition(next, { ...position, table: plan.table })
    const counts = sheetCounts(before, plan.table)
    const gate = audits.get(position.id)
    results.push({ position: position.id, ok: true, ...counts, warnings: plan.warnings })
    const count = (tier) => plan.table.filter((row) => row.tier === tier).length
    lines.push('职位 ' + position.id + '：整表 ' + counts.written + ' 行（常驻 ' + count('base')
      + ' / 常驻组 ' + count('baseGroups') + ' / 不常用组 ' + count('more') + ' / 禁用 ' + count('disabled')
      + '），删去 ' + counts.removed + ' 行，' + counts.groups + ' 行带组。')
    if (gate?.audit) lines.push('  审核：' + gate.audit.summary)
    for (const warning of plan.warnings) lines.push('  注意：' + warning)
  }
  ctx.savePositions(next)
  // The sheet is not the registry: rewriting a row changes no visible name, so
  // no `tools/change` fires and `flush` would never recompute. The next step
  // must, or a `more` → `base` move stays invisible until the Host restarts.
  ctx.runtime?.markDirty?.()

  const head = results.length === 1
    ? '已写入 positions.json：职位 ' + results[0].position + '。'
    : '已写入 positions.json：' + results.length + ' 个职位。'
  // One position is the common case, so it also answers at the top level;
  // `results` is still the shape to read for a batch.
  const single = results.length === 1 ? results[0] : null
  return {
    ok: true,
    mode: parsed.mode,
    ...(single ? { position: single.position, written: single.written, removed: single.removed, groups: single.groups } : {}),
    results,
    summary: [head, ...lines].join('\n'),
    errors: [],
    warnings,
  }
}

function statsOfAction(ctx, docs, args) {
  const requested = typeof args?.position === 'string' ? args.position.trim() : ''
  const position = requested === '' ? null : positionById(docs, requested)
  if (requested !== '' && !position) {
    return { ok: false, position: requested, total: 0, stats: [], summary: `没有这个职位：${requested}` }
  }
  const stats = statsOf(ctx, position ? position.id : null)
  const rows = stats.tools.slice(0, TOP_STATS)
  const scope = position ? `职位 ${position.id}` : '所有职位'
  const head = `统计（${scope}，28 天，共 ${stats.total} 次调用）`
  const body = rows.length === 0
    ? '  —'
    : rows.map((row) => `  ${row.tool}  ${row.count}  ${pct(row.share)}`).join('\n')
  return { ok: true, position: position ? position.id : null, total: stats.total, stats: rows, summary: `${head}\n${body}` }
}

/* ---------------------------------------------------------------- render */

export function renderPosList(_args, value) {
  return [{ type: 'text', text: value?.summary ?? '' }]
}

export function renderStatus(args, value) {
  if (args?.json === true) {
    try {
      return [{ type: 'text', text: JSON.stringify(Array.isArray(value?.registry) && value.registry.length > 0 ? value.registry : (value?.rows ?? []), null, 2) }]
    } catch {
      return [{ type: 'text', text: value?.summary ?? '' }]
    }
  }
  return [{ type: 'text', text: value?.summary ?? '' }]
}

export function renderRoot(_args, value) {
  return [{ type: 'text', text: value?.summary ?? '' }]
}

export function renderStats(_args, value) {
  return [{ type: 'text', text: value?.summary ?? '' }]
}

/* ------------------------------------------------------------------ tools */

const positionParam = {
  type: 'string',
  description: '职位 id；省略时用当前会话绑定的职位。',
}

export function createTools({ getContext } = {}) {
  const ctxFor = (exec) => (typeof getContext === 'function' ? getContext(sessionIdOf(exec)) : {})

  const posList = defineTool({
    name: 'mps_pos_list',
    description: '列出全部职位：id、名称与一句描述。只读，无参数。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: POS_LIST_SCHEMA, render: renderPosList },
    async execute(_args, exec) {
      return posListOf(ctxFor(exec))
    },
  })

  const toolStatus = defineTool({
    name: 'mps_tool_list',
    description:
      '按四档打印一个职位的工具表：常驻 / 常驻组 / 不常用组 / 禁用，每档下列组名与组里的工具名（不打印描述与 schema）。'
      + '只读；给出 open 或 close（组名）时打开/关闭调用者自己职位的按需组，改动下一条消息生效；'
      + 'get 给出工具名时只打开那几个工具，不是整组。打开的组 7 次调用没再碰到就会自己关上，'
      + '按名领取的工具 28 次没用到就收回。'
      + '给 json:true 时改为输出可直接回写 mps_tool_root 的 rows 数组。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        position: positionParam,
        open: { type: 'string', description: '要打开的组名（写动作，只作用于调用者自己的职位）。' },
        close: { type: 'string', description: '要关闭的组名（写动作，只作用于调用者自己的职位）。' },
        get: {
          type: 'array',
          items: { type: 'string' },
          description: '按名字打开几个单个工具，而不是整组（写动作，只作用于调用者自己的职位）。28 次调用没再用到就自动收回。',
        },
        json: { type: 'boolean', description: 'true 时输出 rows 数组（与 mps_tool_root 的入参同形）。' },
        all: {
          type: 'boolean',
          description: 'true 时改为列注册表：每个工具的名字与来源插件，并把「表里有行、注册表里没有」的离线项单列。只读。',
        },
      },
    },
    output: { schema: STATUS_SCHEMA, render: renderStatus },
    async execute(args, exec) {
      const ctx = ctxFor(exec)
      return statusOf(ctx, readDocs(ctx), sessionIdOf(exec), args)
    },
  })

  const toolRoot = defineTool({
    name: 'mps_tool_root',
    description:
      '改一个或几个职位的工具表。mode 必填：'
      + '"all" = 整表覆盖，没写进 rows 的工具就从表里消失（回到默认状态）；'
      + '"row" = 增量改，rows 只是要改的行，没提的行保持原样。'
      + '每行 {tool, tier} 改单个工具，或 {group, tier} 把一个组里的所有工具一起改（组条目只在 mode "row" 下合法）。'
      + 'tier 只能是 常驻 / 常驻组 / 不常用组 / 禁用；常驻组与不常用组必须带 group，常驻与禁用不能带 group。'
      + 'positions 数组可一次改多个职位（同一份 rows 依次应用），任一职位不存在整次拒绝。'
      + '先全量校验再写：未知工具、未知组、非法 tier、组名非法、同一 tool 两次、同一个组两次、单行与组条目撞同一工具——任一条整次拒绝，一个字都不写。'
      + '写入前过 28 天调用量审核，被拦时同样不写。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['mode', 'rows'],
      properties: {
        position: positionParam,
        positions: {
          type: 'array',
          items: { type: 'string' },
          description: '批量：同一份 rows 依次应用到这些职位。与 position 二选一。',
        },
        mode: {
          type: 'string',
          enum: ['row', 'all'],
          description: '"all" 整表覆盖；"row" 增量改（可含整组条目）。',
        },
        rows: { type: 'array', items: rowItem },
      },
    },
    output: { schema: ROOT_SCHEMA, render: renderRoot },
    async execute(args, exec) {
      const ctx = ctxFor(exec)
      return rootOf(ctx, readDocs(ctx), sessionIdOf(exec), args)
    },
  })

  const toolStats = defineTool({
    name: 'mps_tool_stats',
    description: '28 天调用次数，只按工具列，降序。不给职位＝所有职位合计。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { position: positionParam },
    },
    output: { schema: STATS_SCHEMA, render: renderStats },
    async execute(args, exec) {
      const ctx = ctxFor(exec)
      return statsOfAction(ctx, readDocs(ctx), args)
    },
  })

  return [posList, toolStatus, toolRoot, toolStats]
}
