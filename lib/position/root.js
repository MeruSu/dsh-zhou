/**
 * The writer behind `mps_tool_root` (SPEC §3).
 *
 * Two modes, because "set this row" and "this is the whole sheet" are different
 * promises and a caller that means the first must not silently lose the second:
 *
 *  - `mode: "all"` — the sheet becomes exactly `rows`. A tool that is not named
 *    falls back to "no row", i.e. it is neither filed nor disables.
 *  - `mode: "row"` — `rows` are edits. Untouched rows stay exactly as they are,
 *    and a row may name a whole group (`{group, tier}`), which rewrites every
 *    member of that group at once.
 *
 * Everything is planned before anything is written: validation of every entry,
 * resolution of every group, and the conflict checks (one tool from two
 * entries) all happen here, so a refusal leaves the file untouched.
 *
 * @module dsh-position/root
 */

import { GROUP_NAME, TIERS, makeRow, rowsOf } from './table.js'
import { groupToolNames } from './surface.js'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The two modes, as written by the caller. */
export const MODES = ['row', 'all']

/** The four tier spellings a caller writes, and the keys the file stores. */
export const TIER_WRITE_NAMES = { base: '常驻', baseGroups: '常驻组', more: '不常用组', disabled: '禁用' }
export const TIER_BY_WRITE_NAME = Object.fromEntries(
  Object.entries(TIER_WRITE_NAMES).map(([key, name]) => [name, key]),
)

/** Group tiers carry a group name; the other two must not. */
export function tierCarriesGroup(tier) {
  return tier === 'baseGroups' || tier === 'more'
}

/**
 * Turn the call arguments into a mode, a list of target positions and the raw
 * entries. Nothing here touches the disk; every problem is collected.
 */
export function readRootArgs(docs, sessionId, args) {
  const errors = []
  const warnings = []

  const modeRaw = typeof args?.mode === 'string' ? args.mode.trim() : ''
  if (!MODES.includes(modeRaw)) {
    errors.push(`mode 必须是 ${MODES.map((m) => `"${m}"`).join(' 或 ')}（收到 ${JSON.stringify(args?.mode)}）`)
  }
  const mode = MODES.includes(modeRaw) ? modeRaw : ''

  const single = typeof args?.position === 'string' ? args.position.trim() : ''
  const many = args?.positions
  if (single !== '' && many !== undefined) {
    errors.push('position 与 positions 只能给一个：给一个职位用 position，批量用 positions。')
  }

  const targets = []
  if (Array.isArray(many)) {
    const seen = new Set()
    for (const [index, raw] of many.entries()) {
      const id = typeof raw === 'string' ? raw.trim() : ''
      if (id === '') {
        errors.push(`positions[${index}] 不是职位 id（收到 ${JSON.stringify(raw)}）`)
        continue
      }
      if (seen.has(id)) continue
      seen.add(id)
      targets.push(id)
    }
  } else if (many !== undefined) {
    errors.push(`positions 必须是数组（收到 ${JSON.stringify(many)}）`)
  } else if (single !== '') {
    targets.push(single)
  }

  const entries = []
  if (!Array.isArray(args?.rows)) {
    errors.push(`rows 必须是数组（收到 ${JSON.stringify(args?.rows)}）`)
  } else {
    for (const [index, raw] of args.rows.entries()) {
      const where = `rows[${index}]`
      if (!isPlainObject(raw)) {
        errors.push(`${where} 不是对象`)
        continue
      }
      const tool = typeof raw.tool === 'string' ? raw.tool.trim() : ''
      const group = typeof raw.group === 'string' ? raw.group.trim() : ''
      if (tool === '' && group === '') {
        errors.push(`${where} 要么给 tool（单个工具），要么给 group（整组），两个都没给`)
        continue
      }

      const tierName = typeof raw.tier === 'string' ? raw.tier.trim() : ''
      const tier = TIER_BY_WRITE_NAME[tierName]
      if (tier === undefined) {
        errors.push(`${where}.tier 只能是 ${Object.values(TIER_WRITE_NAMES).join(' / ')}（收到 ${JSON.stringify(raw.tier)}）`)
        continue
      }

      // A row that names a tool is a tool row (its `group` is the group the tool
      // joins, checked below); a row with only `group` addresses the whole group.
      if (tool !== '') {
        entries.push({ kind: 'tool', tool, tier, group, where })
        continue
      }
      if (mode === 'all') {
        errors.push(`${where}：mode "all" 不能用组条目——整表覆盖要逐行写工具，组条目只属于 mode "row"`)
        continue
      }
      if (!GROUP_NAME.test(group)) {
        errors.push(`${where}.group 不合法：${JSON.stringify(raw.group)}（1–40 个字符，不能有空格或控制字符）`)
        continue
      }
      entries.push({ kind: 'group', group, tier, where })
    }
  }

  return { mode, targets, entries, errors, warnings }
}

/**
 * The tools a group holds in one position: the sheet first (that is the
 * position's own idea of the group), then the group library against the Host
 * registry. `null` means the name is not a group anywhere we can see.
 */
export function groupMembers(ctx, docs, position, name) {
  const fromSheet = rowsOf(position)
    .filter((row) => row.group === name)
    .map((row) => row.tool)
  if (fromSheet.length > 0) return fromSheet

  const groups = Array.isArray(docs?.groups) ? docs.groups : []
  const match = groups.find((group) => group?.name === name || group?.id === name)
  if (!match) return null
  const tools = typeof ctx?.availableSchemas === 'function' ? ctx.availableSchemas() : []
  return groupToolNames(match, tools)
}

/**
 * Plan one position's new sheet. `entries` are the parsed rows from
 * `readRootArgs`; every error carries the `rows[i]` it came from.
 */
export function planFor(ctx, docs, position, mode, entries) {
  const errors = []
  const warnings = []

  const knownRaw = typeof ctx?.availableTools === 'function' ? ctx.availableTools() : null
  const known = Array.isArray(knownRaw) && knownRaw.length > 0 ? new Set(knownRaw) : null
  if (known === null) warnings.push('读不到工具清单，这次没有校验工具名是否已注册。')

  /** tool → the entry that claimed it, so a tool cannot be written twice. */
  const claimed = new Map()
  const claim = (tool, entry) => {
    const first = claimed.get(tool)
    if (first === undefined) {
      claimed.set(tool, entry.where)
      return true
    }
    errors.push(`${entry.where}：工具 ${tool} 与 ${first} 冲突（同一个工具只能被一个条目改）`)
    return false
  }

  if (mode === 'all') {
    const table = []
    const before = new Map(rowsOf(position).map((row) => [row.tool, row]))
    for (const entry of entries) {
      if (!claim(entry.tool, entry)) continue
      const old = before.get(entry.tool)
      if (known !== null && !known.has(entry.tool) && old === undefined) {
        errors.push(`${entry.where}.tool 不在当前工具清单里：${entry.tool}`)
        continue
      }
      const group = entry.group
      if (tierCarriesGroup(entry.tier)) {
        if (group === '') {
          errors.push(`${entry.where}：${TIER_WRITE_NAMES[entry.tier]} 需要 group`)
          continue
        }
        if (!GROUP_NAME.test(group)) {
          errors.push(`${entry.where}.group 不合法：${JSON.stringify(entry.group)}（1–40 个字符，不能有空格或控制字符）`)
          continue
        }
      } else if (group !== '') {
        errors.push(`${entry.where}：${TIER_WRITE_NAMES[entry.tier]} 不能带 group（收到 ${JSON.stringify(entry.group)}）`)
        continue
      }
      table.push(makeRow({
        tool: entry.tool,
        description: typeof old?.description === 'string' ? old.description : '',
        group,
        groupDescription: typeof old?.groupDescription === 'string' ? old.groupDescription : '',
        tier: entry.tier,
      }))
    }
    if (errors.length > 0) return { ok: false, errors, warnings }
    // An empty sheet means "narrow nothing", so a write must never produce one:
    // the only empty sheets are the cards that were never laid out (Temp, and
    // the other built-ins on a fresh install).
    if (table.length === 0) {
      errors.push('表不能写空——要全部放开就别铺表（空表 = 不限制），要全部禁就给每行写 `禁用`')
      return { ok: false, errors, warnings }
    }
    return { ok: true, table, errors, warnings }
  }

  // mode "row": edits over the sheet that is already on disk.
  const rows = rowsOf(position).map((row) => ({ ...row }))
  const index = new Map(rows.map((row, at) => [row.tool, at]))
  const put = (tool, tier, group, old) => {
    const at = index.get(tool)
    if (at === undefined) {
      rows.push(makeRow({
        tool,
        description: typeof old?.description === 'string' ? old.description : '',
        group,
        tier,
      }))
      index.set(tool, rows.length - 1)
      return
    }
    const row = rows[at]
    rows[at] = makeRow({
      tool,
      description: typeof row.description === 'string' ? row.description : '',
      group,
      groupDescription: typeof row.groupDescription === 'string' ? row.groupDescription : '',
      tier,
    })
  }

  for (const entry of entries) {
    if (entry.kind === 'tool') {
      const at = index.get(entry.tool)
      if (known !== null && !known.has(entry.tool) && at === undefined) {
        errors.push(`${entry.where}.tool 不在当前工具清单里：${entry.tool}（mode "row" 不会悄悄追加不存在的工具）`)
        continue
      }
      if (!claim(entry.tool, entry)) continue
      const group = entry.group
      if (tierCarriesGroup(entry.tier)) {
        if (group === '') {
          errors.push(`${entry.where}：${TIER_WRITE_NAMES[entry.tier]} 需要 group`)
          continue
        }
        if (!GROUP_NAME.test(group)) {
          errors.push(`${entry.where}.group 不合法：${JSON.stringify(entry.group)}（1–40 个字符，不能有空格或控制字符）`)
          continue
        }
      } else if (group !== '') {
        errors.push(`${entry.where}：${TIER_WRITE_NAMES[entry.tier]} 不能带 group（收到 ${JSON.stringify(entry.group)}）`)
        continue
      }
      put(entry.tool, entry.tier, tierCarriesGroup(entry.tier) ? group : '', rows[index.get(entry.tool)])
      continue
    }

    const members = groupMembers(ctx, docs, position, entry.group)
    if (members === null) {
      errors.push(`${entry.where}：未知组名 ${JSON.stringify(entry.group)}（这张表里没有，组库里也找不到）`)
      continue
    }
    if (members.length === 0) {
      errors.push(`${entry.where}：组 ${JSON.stringify(entry.group)} 里一个工具都没有`)
      continue
    }
    const group = tierCarriesGroup(entry.tier) ? entry.group : ''
    for (const tool of members) {
      if (!claim(tool, entry)) continue
      put(tool, entry.tier, group, rows[index.get(tool)])
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings }
  return { ok: true, table: rows, errors, warnings }
}

/** Counts the receipt reports, computed from before/after rather than intent. */
export function sheetCounts(before, table) {
  const kept = new Set(table.map((row) => row.tool))
  return {
    written: table.length,
    removed: before.filter((row) => !kept.has(row.tool)).length,
    groups: table.filter((row) => row.group !== '').length,
  }
}

export { TIERS }
