/**
 * Automatic group assignment for newly seen tools.
 *
 * The group library is shared by every position, but nothing used to file a
 * tool into it: a new tool stayed in whichever row the last sheet-writer gave
 * it (usually `base`, with no group at all). This module is that missing step.
 * It is deliberately pure apart from the two save calls in `syncAutoGroups`:
 * the host process owns the file, and the refresh runs unhurriedly after a
 * registry change — never inside the `tools/change` listener itself.
 *
 * Ownership follows the documented priority: prefix first, then the whole
 * source plugin, then a single-tool global bucket as the last resort.
 *
 * @module dsh-zhou/position/autogroup
 */

import { addToolToGroups, firstPrefix, groupIdFor, ownerGroupFor } from './groups.js'

/** `mst_cut_check` → `mst*`; `mcp__merumem__recall` → `mcp__merumem__*`. */
export function prefixPatternFor(name) {
  const text = typeof name === 'string' ? name : ''
  if (text === '') return null
  if (text.includes('__')) {
    const pattern = firstPrefix(text)
    return pattern.endsWith('*') ? pattern : null
  }
  const match = /^([A-Za-z][A-Za-z0-9]*)_/.exec(text)
  if (!match) return null
  return `${match[1]}*`
}

/**
 * File every tool that has no owner into a group. Returns fresh arrays.
 * `created` lists the ids of groups this call opened.
 */
export function autoAssignGroups(schemas, groups, now = () => new Date().toISOString()) {
  const list = Array.isArray(groups) ? groups : []
  const created = []
  let next = list
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    const name = typeof schema?.name === 'string' ? schema.name : ''
    if (name === '' || ownerGroupFor({ name }, next)) continue
    const pattern = prefixPatternFor(name)
    if (pattern !== null) {
      const id = groupIdFor('prefix', pattern)
      if (!next.some((group) => group?.id === id)) {
        next = next.concat([{
          id,
          kind: 'prefix',
          pattern,
          label: pattern.slice(0, -1).replace(/[^A-Za-z0-9]+/g, ' ').trim() || id,
          members: [],
          createdAt: now(),
        }])
        created.push(id)
      }
      continue
    }
    const plugin = typeof schema?.plugin === 'string' ? schema.plugin : ''
    if (plugin !== '') {
      const id = groupIdFor('plugin', plugin)
      if (!next.some((group) => group?.id === id)) {
        next = next.concat([{
          id,
          kind: 'plugin',
          plugin,
          label: plugin.slice(0, 40),
          members: [],
          createdAt: now(),
        }])
        created.push(id)
      }
      continue
    }
    const filed = addToolToGroups({ name }, next)
    if (filed.created) created.push(filed.groupId)
    next = filed.groups
  }
  return { groups: next, created }
}

/** Management tools stay resident: hiding them would hide the sheet editor. */
const RESIDENT_TOOLS = new Set([
  'mps_pos_list', 'mps_tool_status', 'mps_tool_root', 'mps_tool_stats',
])

/**
 * One-time repair of rows written before assignment existed: a `base` row with
 * no group whose tool now has an owner moves to `不常用组` (tier `more`) and
 * names that owner, so the sheet follows the group instead of pinning the tool.
 */
export function remapUngroupedBaseRows(state, groups) {
  const positions = state?.positions
  if (!positions || typeof positions !== 'object') return { state, moved: [] }
  const moved = []
  const nextPositions = {}
  let changed = false
  for (const [id, position] of Object.entries(positions)) {
    const rows = Array.isArray(position?.table) ? position.table : null
    if (!rows) {
      nextPositions[id] = position
      continue
    }
    let nextRows = rows
    for (const [index, row] of rows.entries()) {
      if (row?.tier !== 'base' || String(row.group ?? '') !== '') continue
      if (RESIDENT_TOOLS.has(row.tool)) continue
      const owner = ownerGroupFor({ name: typeof row.tool === 'string' ? row.tool : '' }, groups)
      if (!owner) continue
      if (nextRows === rows) nextRows = rows.slice()
      nextRows[index] = { ...row, tier: 'more', group: owner.id }
      moved.push(`${id}/${row.tool}→${owner.id}`)
    }
    if (nextRows === rows) nextPositions[id] = position
    else {
      changed = true
      nextPositions[id] = { ...position, table: nextRows }
    }
  }
  return { state: changed ? { ...state, positions: nextPositions } : state, moved }
}

/** Host-side orchestration. Never called from inside `tools/change`. */
export function syncAutoGroups({ dir, schemas, readStore, saveGroups, savePositions, warn = () => {} }) {
  try {
    const state = readStore()
    const filed = autoAssignGroups(schemas, state.groups ?? [])
    if (filed.created.length > 0) saveGroups(dir, filed.groups)
    const repaired = remapUngroupedBaseRows(state.positionsState ?? state.positions, filed.groups)
    if (repaired.moved.length > 0) savePositions(repaired.state)
    return { created: filed.created, moved: repaired.moved, groups: filed.groups }
  } catch (error) {
    warn(`position: auto-group failed: ${error?.message ?? error}`)
    return { created: [], moved: [], groups: [] }
  }
}
