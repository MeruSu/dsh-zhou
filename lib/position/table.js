/**
 * The position table: one flat sheet per position, one row per tool.
 *
 * A row is `{ tool, description, group, groupDescription, tier }`. Nothing else
 * describes a tool surface — there is no second group library beside it, and no
 * separate ban list: a ban *is* the `disabled` tier, and the rows of a banned
 * group sit there like any other row.
 *
 * `tier` has exactly four values and they mean what the sheet says:
 *   base       — 常驻工具: the tool is always on.
 *   baseGroups — 常驻组: the tool's group is always on.
 *   more       — 按需: the group is available, not loaded.
 *   disabled   — 禁用: the group (or the lone tool) is off.
 *
 * A banned row remembers where it came from in `restoreTier`, which exists only
 * while the row is disabled — that is the one extra field on the sheet, and it
 * is what makes "ban again to put it back" mean "back where it was" instead of
 * "back to `more`".
 *
 * Everything here is pure: no file reads, no clock, no logging.
 */

import { slug } from './groups.js'

/** The four tiers, in the order the sheet prints them. */
export const TIERS = ['base', 'baseGroups', 'more', 'disabled']

/** The human names used on the printed sheet. */
export const TIER_LABELS = {
  base: '常驻工具',
  baseGroups: '常驻组',
  more: 'more',
  disabled: '禁用',
}

/** Tiers a row may be moved to that are not `disabled`. */
const OPEN_TIERS = ['base', 'baseGroups', 'more']

const NAME = /^[A-Za-z0-9_.:-]+$/

/**
 * A group name reaches the model as a label in the sheet and comes back as a
 * name, so it is free text: `文件`, `fs`, `mcp-github` all name a group. What it
 * may not be is empty, padded with spaces, or carry a control character.
 */
export const GROUP_NAME = /^[^\s\u0000-\u001f\u007f]{1,40}$/u

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => (typeof value === 'string' ? value : '')

/** A row with every field present and no `restoreTier`. */
export function makeRow({ tool, description = '', group = '', groupDescription = '', tier = 'more' } = {}) {
  return { tool, description, group, groupDescription, tier }
}

/**
 * Fold one legacy position row (four tier arrays + the old group library) into
 * the flat sheet. Used once, when a file written before the sheet existed is
 * read: the sheet wins from then on.
 */
export function migrateTiers(tiers, groups = []) {
  const row = [
    ['base', []],
    ['baseGroups', []],
    ['more', []],
    ['disabled', []],
  ].map(([key]) => [key, Array.isArray(tiers?.[key]) ? tiers[key] : []])

  const t = Object.fromEntries(row)
  const byId = new Map()
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!isPlainObject(group) || typeof group.id !== 'string' || group.id === '') continue
    byId.set(group.id, group)
  }
  const describeGroup = (key) => {
    const group = byId.get(key)
    if (!group) return { name: key, description: '' }
    return { name: text(group.label) || text(group.name) || key, description: text(group.description) }
  }

  const out = []
  const seen = new Set()
  const put = (tool, tier, groupKey) => {
    if (typeof tool !== 'string' || tool === '' || seen.has(tool)) return
    seen.add(tool)
    if (groupKey === '') {
      out.push({ tool, description: '', group: '', groupDescription: '', tier })
      return
    }
    const group = describeGroup(groupKey)
    out.push({ tool, description: '', group: group.name, groupDescription: group.description, tier })
  }

  for (const tool of t.base) put(tool, 'base', '')
  for (const tool of t.disabled) put(tool, 'disabled', '')
  for (const key of t.baseGroups) {
    for (const tool of membersOf(byId.get(key))) put(tool, 'baseGroups', key)
  }
  for (const key of t.more) {
    for (const tool of membersOf(byId.get(key))) put(tool, 'more', key)
  }
  return out
}

function membersOf(group) {
  return Array.isArray(group?.members) ? group.members.filter((name) => typeof name === 'string' && name !== '') : []
}

/** Dedupe and shape rows; junk is dropped rather than thrown at a caller. */
export function normaliseTable(rows) {
  const list = Array.isArray(rows) ? rows : []
  const out = []
  const seen = new Set()
  for (const row of list) {
    if (!isPlainObject(row)) continue
    const tool = text(row.tool).trim()
    if (tool === '' || !NAME.test(tool) || seen.has(tool)) continue
    seen.add(tool)
    const tier = TIERS.includes(row.tier) ? row.tier : 'more'
    const next = {
      tool,
      description: text(row.description),
      group: text(row.group).trim(),
      groupDescription: text(row.groupDescription),
      tier,
    }
    if (tier === 'disabled' && OPEN_TIERS.includes(row.restoreTier)) next.restoreTier = row.restoreTier
    out.push(next)
  }
  return out
}

/** `{ok:true}` or `{ok:false,errors}` — the same shape the store uses. */
export function validateTable(table) {
  const errors = []
  if (!Array.isArray(table)) {
    errors.push('table must be an array of rows')
    return { ok: false, errors }
  }
  const seen = new Set()
  for (const [index, row] of table.entries()) {
    const where = 'table[' + index + ']'
    if (!isPlainObject(row)) {
      errors.push(where + ' must be an object')
      continue
    }
    if (!NAME.test(text(row.tool))) {
      errors.push(where + '.tool must match ' + NAME + ' (got ' + JSON.stringify(row.tool) + ')')
      continue
    }
    if (seen.has(row.tool)) errors.push('tool ' + JSON.stringify(row.tool) + ' appears twice in the table')
    seen.add(row.tool)
    for (const key of ['description', 'group', 'groupDescription']) {
      if (typeof row[key] !== 'string') errors.push(where + '.' + key + ' must be a string')
    }
    if (typeof row.group === 'string' && row.group !== '' && !GROUP_NAME.test(row.group)) {
      errors.push(where + '.group must be empty or a name of 1–40 characters with no spaces or control characters (got ' + JSON.stringify(row.group) + ')')
    }
    if (!TIERS.includes(row.tier)) {
      errors.push(where + '.tier must be one of ' + TIERS.join('/') + ' (got ' + JSON.stringify(row.tier) + ')')
    }
    if (row.tier === 'disabled' && row.restoreTier !== undefined && !OPEN_TIERS.includes(row.restoreTier)) {
      errors.push(where + '.restoreTier must be one of ' + OPEN_TIERS.join('/') + ' when present')
    }
    if (row.tier !== 'disabled' && row.restoreTier !== undefined) {
      errors.push(where + '.restoreTier only exists while the row is disabled')
    }
    if ((row.tier === 'baseGroups' || row.tier === 'more') && row.group === '') {
      errors.push(where + ': tier ' + row.tier + ' needs a group name')
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}

/** The rows of one position, always an array. */
export function rowsOf(position) {
  if (Array.isArray(position?.table)) return position.table
  if (isPlainObject(position?.tiers)) return migrateTiers(position.tiers, [])
  return []
}

/** The group name a caller typed, matched against the sheet (name or slug). */
function sameGroup(row, wanted) {
  if (row.group === '') return false
  if (row.group === wanted) return true
  return slug(row.group) === slug(wanted)
}

/** Does `key` name a group on this sheet? */
export function groupExists(rows, key) {
  const wanted = text(key).trim()
  if (wanted === '') return false
  return rows.some((row) => sameGroup(row, wanted))
}

/** Rows belonging to a group, in sheet order. */
export function groupRows(rows, key) {
  const wanted = text(key).trim()
  return wanted === '' ? [] : rows.filter((row) => sameGroup(row, wanted))
}

/** Set one row's tier; `restoreTier` is dropped unless the row is now disabled. */
export function withRowTier(rows, tool, tier) {
  if (!TIERS.includes(tier)) throw new Error('tier must be one of ' + TIERS.join('/') + ' (got ' + JSON.stringify(tier) + ')')
  return normaliseTable(rows.map((row) => (row.tool === tool ? { ...row, tier } : row)))
}

/**
 * The group list the gating layer wants, derived from the sheet.
 *
 * A group is nothing but a name shared by rows, so this is the only place that
 * has to know how to turn the sheet back into one. Ids are slugs of the name,
 * except for names a slug cannot carry (any non-Latin script): those keep the
 * name itself, which is why ids are made unique by hand below — two groups must
 * never share one, or opening one would open both.
 */
export function groupsFromTable(rows) {
  const byName = new Map()
  for (const row of rows) {
    // A hand-edited `positions.json` is a documented escape hatch, so a row may
    // arrive without the fields `makeRow` would have filled in; a missing group
    // is an ungrouped row, not a crash.
    const name = typeof row?.group === 'string' ? row.group.trim() : ''
    if (name === '') continue
    // Names that differ only in case are one group (that is what `sameGroup()`
    // says when it decides which rows a group command touches), so the sheet
    // must not show them as two.
    const key = name.toLowerCase()
    let group = byName.get(key)
    if (!group) {
      group = { id: '', name, label: name, description: row.groupDescription, members: [], kind: 'table' }
      byName.set(key, group)
    }
    group.members.push(row.tool)
  }
  const used = new Set()
  for (const group of byName.values()) {
    const slugged = slug(group.name)
    const base = slugged === 'group' ? group.name : slugged
    let id = base
    for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`
    used.add(id)
    group.id = id
  }
  return [...byName.values()]
}

