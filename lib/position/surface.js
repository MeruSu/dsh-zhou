/**
 * The tool surface of one position: what the model can see right now, and what
 * it costs to see more.
 *
 * Four kinds of visibility, and they are not symmetric:
 *
 *   host     — tools the Host itself ships. Always visible, never gated, and a
 *              `disabled` entry naming one of them is ignored: the position
 *              cannot take away the Host's own tools.
 *   always   — `tiers.base`: the schema is mounted from the first token.
 *   gated    — tools belonging to a selected group (`tiers.baseGroups` or a
 *              group under `tiers.more`). Only a catalog line is in the prompt;
 *              the schema appears after `mps_tool_list({open})` and
 *              stays for the rest of the Session.
 *   disabled — `tiers.disabled`: never visible, whichever group also names it.
 *   ungrouped— none of the above: not visible, because nothing selected says so.
 *
 * `more` is two levels and this module keeps that: opening `__more__` lists the
 * groups under it, and only opening one of those groups reveals tools. Opening
 * `__more__` never reveals a tool by itself.
 *
 * Everything here is a pure function over plain data. No file is read, nothing
 * is written, no timer is set, and no argument is mutated.
 */

import { matchingGroups, matches } from './groups.js'
import { groupsFromTable, rowsOf } from './table.js'
import { hostToolSet, hostToolsMode, isHostToolName } from './host-tools.js'

/** The catalog block's stable identifier — one source kind, one renderer. */
export const CATALOG_SOURCE_KIND = 'dsh-position-catalog'

/** The pseudo-group id that stands for the "more" drawer. */
export const MORE_GROUP_ID = '__more__'

/** What the more catalog line calls itself. */
export const MORE_GROUP_NAME = '更多工具组'

const MORE_DESCRIPTION = ''

const MCP_PREFIX = 'mcp__'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const strings = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry !== '') : [])

const dedupe = (list) => [...new Set(list)]

/* --------------------------------------------------------------- host tools */

/**
 * A Host tool is one the Host ships. Those are never gated and never disabled.
 *
 * The judgement lives in `host-tools.js` because it is not derivable from the
 * registry any more: 0.3.0-rc.2 does not report `plugin`, so "not from the MCP
 * client" used to classify every extension tool as Host-made — `disabled` rows
 * then did nothing at all. Callers pass the profile's allowlist; without one the
 * builtin list is used, which is still safe (it never widens to everything).
 */
export function isHostTool(tool, options = {}) {
  if (!isPlainObject(tool)) return false
  return isHostToolName(tool, options)
}

/* ------------------------------------------------------------------ tiers */

/**
 * The four buckets, derived from the position's sheet.
 *
 * The sheet is the only input: a row's `tier` decides where its tool goes, and
 * a row's `group` is the group it belongs to. `baseGroups`/`more` therefore
 * contribute the *group names* their rows carry — those two tiers are group
 * decisions, and the tools of such a row are reached through the group.
 */
function tiersOf(position) {
  // A legacy position carries its tiers directly; folding it here would need
  // the group library to expand the group tiers, and `rowsOf` has none. Read
  // the arrays as they are — they already hold the names this function wants.
  if (!Array.isArray(position?.table) && isPlainObject(position?.tiers)) {
    const legacy = position.tiers
    const list = (value) => (Array.isArray(value) ? value.filter((name) => typeof name === 'string' && name !== '') : [])
    return {
      base: dedupe(list(legacy.base)),
      baseGroups: dedupe(list(legacy.baseGroups)),
      more: dedupe(list(legacy.more)),
      disabled: dedupe(list(legacy.disabled)),
    }
  }
  const rows = rowsOf(position)
  const base = []
  const baseGroups = []
  const more = []
  const disabled = []
  for (const row of rows) {
    if (row.tier === 'base') {
      base.push(row.tool)
      continue
    }
    if (row.tier === 'baseGroups') {
      // A group-resident row with no group name degrades to a resident tool:
      // the caller meant "always on" and there is no group to hang it on.
      if (row.group) baseGroups.push(row.group)
      else base.push(row.tool)
      continue
    }
    if (row.tier === 'more') {
      more.push(row.group)
      continue
    }
    disabled.push(row.tool)
  }
  return {
    base: dedupe(base),
    baseGroups: dedupe(baseGroups),
    more: dedupe(more.filter((name) => name !== '')),
    disabled: dedupe(disabled),
  }
}

/** Look a group up by id first, then by the name a catalog line shows. */
function resolveGroup(groups, key) {
  if (typeof key !== 'string' || key === '') return null
  const list = Array.isArray(groups) ? groups : []
  const byId = list.find((group) => group?.id === key)
  if (byId) return byId
  return list.find((group) => group?.label === key || group?.name === key) ?? null
}

/** The group list a position works with: its own sheet when it has one. */
function groupsFor(position, groups) {
  return Array.isArray(position?.table) ? groupsFromTable(rowsOf(position)) : groups
}

/** Every group the position selected, in tier order, unknown keys dropped. */
function selectedGroups(position, groups) {
  const tiers = tiersOf(position)
  const out = []
  for (const key of dedupe([...tiers.baseGroups, ...tiers.more])) {
    const group = resolveGroup(groups, key)
    if (group) out.push(group)
  }
  return out
}

/* ------------------------------------------------------------ classifying */

/**
 * Sort the Host's whole tool registry into the five buckets above.
 *
 * The result is a partition: every registered tool appears exactly once, so
 * `host ∪ always ∪ gated ∪ disabled ∪ ungrouped` is the input set and the
 * buckets are disjoint. A `tiers` entry naming a tool that is not registered
 * yet is not listed — it takes effect the moment that tool registers, because
 * the classification is recomputed rather than stored.
 *
 * Precedence inside one tool: host → disabled → base → selected group →
 * ungrouped. `disabled` outranks `base` on purpose: a row that contradicts
 * itself must fail closed, not open.
 */
export function classifyTools(tools, position, groups, options = {}) {
  const list = Array.isArray(tools) ? tools : []
  // The Host allowlist is a property of the profile, not of the sheet, so it
  // arrives through `options`. Absent an explicit set, the builtin one applies:
  // a caller that forgets the argument still gets a safe (narrow) Host bucket
  // instead of the old "everything is Host" behaviour.
  const hostOptions = {
    mode: options.mode ?? hostToolsMode(options.config),
    hostNames: options.hostNames instanceof Set ? options.hostNames : hostToolSet(options.config),
  }
  const tiers = tiersOf(position)
  // The sheet carries its own groups (a group is only a name rows share), so it
  // wins over the caller's library. The library is still accepted for callers
  // that pass a legacy position without a sheet.
  const groupList = groupsFor(position, groups)
  const selected = selectedGroups(position, groupList)
  const selectedIds = new Set(selected.map((group) => group.id))
  const base = new Set(tiers.base)
  // Rows already name their tools, so `disabled` needs no group expansion —
  // the sheet writes every disabled tool as a row of its own.
  const disabled = new Set(tiers.disabled)
  const enhanced = surfaceOf(position) === 'meru-enhanced'

  const out = { host: [], always: [], gated: [], disabled: [], ungrouped: [], baseline: [] }
  const seen = new Set()

  for (const tool of list) {
    if (!isPlainObject(tool)) continue
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name === '' || seen.has(name)) continue
    seen.add(name)

    if (isHostTool(tool, hostOptions)) {
      out.host.push(name)
      continue
    }
    if (disabled.has(name)) {
      out.disabled.push(name)
      continue
    }
    if (base.has(name)) {
      out.always.push(name)
      continue
    }
    // Ownership is one label, but gating asks a narrower question: is *any*
    // selected group claiming this tool? The highest-priority such group is
    // the one the catalog will name when the caller loads it.
    const owner = matchingGroups(groupList, tool).find((group) => selectedIds.has(group?.id))
    if (owner) {
      out.gated.push({ name, groupId: owner.id })
      continue
    }
    if (enhanced) {
      // Meru enhanced mode: the baseline *is* the Host's whole registry, so a
      // tool nobody filed away stays visible instead of disappearing. Plain
      // mode keeps it out — that is the whole difference between the two.
      out.baseline.push(name)
      continue
    }
    out.ungrouped.push(name)
  }
  return out
}

/**
 * `meru-enhanced` starts from the whole registry; `plain` starts from `base`.
 * A missing field means `plain`, so an old positions file never widens access
 * on its own.
 */
export function surfaceOf(position) {
  return position?.surface === 'meru-enhanced' ? 'meru-enhanced' : 'plain'
}

/* ------------------------------------------------------------ visibility */

function normaliseLoaded(loaded) {
  return { groups: dedupe(strings(loaded?.groups)), tools: dedupe(strings(loaded?.tools)) }
}

/** Is this group's catalog open, asked by id or by the name the caller typed? */
function isOpen(group, loaded) {
  const open = normaliseLoaded(loaded).groups
  return open.includes(group.id) || (typeof group.label === 'string' && open.includes(group.label))
}

/**
 * What the model can call right now: Host tools, `base`, gate-opened groups,
 * and individually loaded tools. `position` is accepted so a caller can pass the
 * same triple it passed to `classifyTools`; the buckets already carry the answer.
 */
export function visibleToolNames(classified, loaded, position) {
  const set = new Set()
  for (const name of strings(classified?.host)) set.add(name)
  for (const name of strings(classified?.always)) set.add(name)
  // Meru enhanced mode: unfiled tools are part of the baseline, visible
  // without being opened. In plain mode this bucket is always empty.
  if (surfaceOf(position) === 'meru-enhanced') {
    for (const name of strings(classified?.baseline)) set.add(name)
  }

  // What this set is: the tools whose SCHEMA goes into the prompt. It is not
  // the callable set — 2026-12-15 用户定档「不禁用的可以直接调用，不需要 open
  // 或者 get 就应该能调」 governs calling, and `enforce.js` gates that against
  // `state.allowed`. Loading a schema is a different question: 87 always-shown
  // group members cost 23.7K tokens of a 53.8K first turn, so a member stays out
  // of the prompt until its group is opened (`mps_tool_list({open})`) or the
  // tool itself is claimed (`{get:[…]}`).
  //
  // 2026-12-15 用户原话：「不常用组 看一次也是只看到 更多的组描述，而不是全部的
  // 工具的 schema」——the catalog line is the whole surface until the group is
  // asked for.
  const open = new Set(strings(loaded?.groups))
  const claimed = new Set(strings(loaded?.tools))
  const gated = Array.isArray(classified?.gated) ? classified.gated : []
  for (const entry of gated) {
    if (!isPlainObject(entry) || typeof entry.name !== 'string') continue
    if (open.has(entry.groupId) || claimed.has(entry.name)) set.add(entry.name)
  }
  // A tool filed under no group has no line to open, so `get` is its only door.
  for (const name of strings(classified?.ungrouped)) {
    if (claimed.has(name)) set.add(name)
  }
  return set
}

/* --------------------------------------------------------------- catalog */

function describe(group) {
  if (typeof group?.description === 'string') return group.description
  if (typeof group?.label === 'string') return group.label
  return ''
}

function displayName(group) {
  if (typeof group?.label === 'string' && group.label !== '') return group.label
  if (typeof group?.name === 'string' && group.name !== '') return group.name
  return String(group?.id ?? '')
}

/**
 * Tool names a group holds. With a registry (`tools`) this is the honest
 * answer — prefix and plugin groups hold no `members`, so they can only be
 * counted against the registry. Without one we fall back to `members`.
 */
export function groupToolNames(group, tools) {
  const list = Array.isArray(tools) ? tools : []
  if (list.length === 0) return strings(group?.members)
  const names = []
  const seen = new Set()
  for (const tool of list) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name === '') continue
    if (seen.has(tool.name)) continue
    if (!matches(group, tool)) continue
    seen.add(tool.name)
    names.push(tool.name)
  }
  return names
}

function groupEntry(group, tools) {
  return {
    id: group.id,
    name: displayName(group),
    description: describe(group),
    tools: groupToolNames(group, tools),
    level: 'group',
  }
}

/**
 * The catalog: only what is *not* open yet.
 *
 * `baseGroups` groups are listed one line each. `more` contributes a single
 * drawer line until it is opened; after that its groups are listed one line
 * each. Opened groups disappear, because a line for something already open
 * would only invite the model to open it twice.
 *
 * The optional fourth argument is the Host's tool registry; pass it to get real
 * counts on prefix and plugin groups, whose tools live nowhere but the registry.
 */
export function catalogEntries(position, groups, loaded, tools = []) {
  const tiers = tiersOf(position)
  groups = groupsFor(position, groups)
  const entries = []

  for (const key of dedupe(tiers.baseGroups)) {
    const group = resolveGroup(groups, key)
    if (!group || isOpen(group, loaded)) continue
    entries.push(groupEntry(group, tools))
  }

  const moreGroups = []
  for (const key of dedupe(tiers.more)) {
    const group = resolveGroup(groups, key)
    if (group) moreGroups.push(group)
  }

  const moreOpen = normaliseLoaded(loaded).groups.includes(MORE_GROUP_ID)
  if (!moreOpen) {
    if (moreGroups.length > 0) {
      entries.push({
        id: MORE_GROUP_ID,
        name: MORE_GROUP_NAME,
        description: MORE_DESCRIPTION,
        tools: moreGroups.map((group) => displayName(group)),
        level: 'more',
      })
    }
    return entries
  }

  for (const group of moreGroups) {
    if (isOpen(group, loaded)) continue
    entries.push(groupEntry(group, tools))
  }
  return entries
}

/** One catalog line never exceeds this: `- <name> (<n> tools): <description>`. */
export const CATALOG_LINE_MAX = 120

/**
 * What a group line adds after its description: the members' schemas are not in
 * this prompt, so how to see a member's parameters. Fixed text, outside the
 * `CATALOG_LINE_MAX` budget — the budget governs the part that varies (name and
 * description), this part never shrinks, so the model always sees it.
 */
export const CATALOG_HINT = ' · 参数见 mps_tool_list({open} 整组 / {get:[名]} 单个)'

/** `- <name> (<n> tools): <description>` — never the tool names themselves. */
export function renderCatalogLine(entry) {
  const name = typeof entry?.name === 'string' ? entry.name : String(entry?.id ?? '')
  const count = Array.isArray(entry?.tools) ? entry.tools.length : 0
  const unit = entry?.level === 'more' ? 'groups' : 'tools'
  const head = `- ${name} (${count} ${unit})`
  const description = typeof entry?.description === 'string' ? entry.description.trim() : ''
  if (description === '') return head
  // The group name identifies the entry and is never cut; the description is
  // the only part allowed to shrink, and it shrinks with an ellipsis so the
  // model can tell a short note from a truncated one.
  const room = CATALOG_LINE_MAX - head.length - 2
  if (room < 2) return head
  const shown = description.length > room ? `${description.slice(0, room - 1)}…` : description
  return `${head}: ${shown}`
}

/**
 * A catalog line plus the "how to see parameters" hint.
 *
 * Separate from `renderCatalogLine` on purpose: `renderCatalogLine` is the
 * budgeted, testable unit, and the hint is a constant the caller may or may not
 * want (the "more groups" drawer line counts groups, not tools, and its members
 * are groups rather than tools — the hint still applies to the groups inside).
 */
export function renderCatalogLineWithHint(entry) {
  if (entry?.level === 'more') return renderCatalogLine(entry)
  return `${renderCatalogLine(entry)}${CATALOG_HINT}`
}

// 2026-12-15 定档（用户原话：「我们只拦禁用的，不禁用的可以直接调用，不需要
// open 或者 get 就应该能调」）。这段目录文字现在只是分类索引：列出的工具全部
// 直接可调，`open`/`close` 只改这里的分组写法，不再是开关。
const LOAD_HINT = '以上工具都能直接调用；分组只决定这里怎么归类，只有「禁用」的不可调'
const UPDATE_NOTICE = '这是完整替换，之前列过的都作废'
const RESET_NOTICE = '会话被压缩，之前打开的组需重新打开'

/**
 * The whole catalog block, tags included.
 *
 * `update` marks the block as a complete replacement (the model must forget the
 * previous list), `reset` says a compaction happened so anything opened before
 * it has to be opened again. The load hint is always the last line.
 */
export function renderCatalogText(entries, { update = false, reset = false } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const lines = []
  if (update) lines.push(UPDATE_NOTICE)
  for (const entry of list) lines.push(renderCatalogLineWithHint(entry))
  if (reset) lines.push(RESET_NOTICE)
  lines.push(LOAD_HINT)
  return ['<available_tool_groups>', ...lines, '</available_tool_groups>'].join('\n')
}

/* ------------------------------------------------------------- estimation */

const estimateTokens = (text) => Math.ceil(text.length / 4)

/** Schema tokens for one tool: name + description + parameters, /4. */
export function estimateToolTokens(schema) {
  if (!isPlainObject(schema)) return 0
  const text = JSON.stringify({ name: schema.name, description: schema.description, parameters: schema.parameters })
  return estimateTokens(typeof text === 'string' ? text : '')
}

/** Catalog tokens for a set of entries, rendered exactly as the prompt does. */
export function estimateCatalogTokens(entries) {
  return estimateTokens(renderCatalogText(entries))
}

/**
 * What one group costs either way: `schema` is what opening it adds,
 * `catalog` is what leaving it closed costs, `net` is `schema - catalog`.
 */
export function estimateGroupTokens(group, tools, loaded) {
  const members = groupToolNames(group, tools)
  const byName = new Map(
    (Array.isArray(tools) ? tools : [])
      .filter((tool) => isPlainObject(tool) && typeof tool.name === 'string')
      .map((tool) => [tool.name, tool]),
  )
  const opened = isOpen(group ?? {}, loaded)
  const schema = opened
    ? members.reduce((total, name) => total + estimateToolTokens(byName.get(name) ?? {}), 0)
    : 0
  const catalog = opened
    ? 0
    : estimateTokens(renderCatalogLineWithHint({ id: group?.id, name: displayName(group ?? {}), description: describe(group ?? {}), tools: members, level: 'group' }))
  return { schema, catalog, net: schema - catalog }
}

/* ------------------------------------------------------------ load state */

function knownGatedGroups(position, groups) {
  const tiers = tiersOf(position)
  const out = new Map()
  for (const key of dedupe([...tiers.baseGroups, ...tiers.more])) {
    const group = resolveGroup(groups, key)
    if (group) out.set(group.id, group)
  }
  return out
}

function gatedNameSet(context) {
  const gated = context?.gated
  if (gated instanceof Set) return gated
  if (Array.isArray(gated)) return new Set(gated.filter((entry) => typeof entry === 'string'))
  if (Array.isArray(gated?.gated)) return new Set(gated.gated.map((entry) => entry?.name).filter(Boolean))
  return null
}

/**
 * Fold one open/close action into the loaded set.
 *
 * `{ loaded, changed, unknown }`; the argument is never mutated, and `changed`
 * is false when the action was already true (open stays open, closed stays
 * closed). Two refusals are deliberate and go into `unknown` rather than being
 * silently dropped:
 *
 *   - a group outside `baseGroups`/`more` (the position does not select it), and
 *   - an action that names nothing at all.
 *
 * Loading `__more__` is allowed; unloading it is not — the drawer is opened once
 * and its groups are closed individually, so a tool the model loaded through it
 * never vanishes behind a single collapse.
 *
 * `context` is optional and only widens what can be checked, never narrows it:
 *   `{ position, groups, gated }` — with `position`+`groups` the group must be
 *   one the position selected; with `gated` (a Set, an array of names, or the
 *   result of `classifyTools`) a load may name only a gated tool. Called with
 *   two arguments it still works, but cannot tell a stale from a valid name, so
 *   it accepts a well-formed one.
 */
export function nextLoaded(loaded, action, context = {}) {
  const kind = action?.action
  if (kind !== 'load' && kind !== 'unload') {
    throw new TypeError('action.action must be "load" or "unload" (got ' + JSON.stringify(kind) + ')')
  }
  const base = normaliseLoaded(loaded)
  const next = { groups: base.groups.slice(), tools: base.tools.slice() }
  const unknown = []
  let changed = false

  const position = context?.position
  // Opening a group by name has to match the names the sheet uses; the caller's
  // library may be empty now that the sheet is the only group source.
  const groupList = groupsFor(position, context?.groups)
  const groups = groupList
  const restricted = isPlainObject(position)
  const allowedGroups = restricted ? knownGatedGroups(position, groups) : null
  const gated = gatedNameSet(context)

  const group = action.group
  if (group !== undefined) {
    if (typeof group !== 'string' || group.trim() === '') {
      unknown.push(typeof group === 'string' ? group : String(group))
    } else if (group === MORE_GROUP_ID) {
      if (kind === 'unload') {
        unknown.push(group)
      } else if (!next.groups.includes(MORE_GROUP_ID)) {
        next.groups.push(MORE_GROUP_ID)
        changed = true
      }
    } else {
      const resolved = resolveGroup(groups, group)
      const permitted = restricted
        ? Boolean(resolved && allowedGroups.has(resolved.id))
        : (resolved !== null || !Array.isArray(groups))
      const id = resolved ? resolved.id : group
      if (!permitted) {
        unknown.push(group)
      } else if (kind === 'load') {
        if (!next.groups.includes(id)) {
          next.groups.push(id)
          changed = true
        }
      } else if (next.groups.includes(id) || next.groups.includes(group)) {
        next.groups = next.groups.filter((entry) => entry !== id && entry !== group)
        changed = true
      }
    }
  }

  for (const tool of strings(action.tools)) {
    if (kind === 'load') {
      if (gated && !gated.has(tool)) {
        unknown.push(tool)
        continue
      }
      if (!next.tools.includes(tool)) {
        next.tools.push(tool)
        changed = true
      }
    } else if (next.tools.includes(tool)) {
      next.tools = next.tools.filter((entry) => entry !== tool)
      changed = true
    }
  }

  return { loaded: next, changed, unknown }
}

/* ----------------------------------------------------------------- filter */

/** Case-insensitive substring over the group name and its tool names. */
export function matchesToolFilter(entry, query) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (needle === '') return true
  if (!isPlainObject(entry)) return false
  const name = typeof entry.name === 'string' ? entry.name.toLowerCase() : ''
  if (name.includes(needle)) return true
  const tools = Array.isArray(entry.tools) ? entry.tools : []
  return tools.some((tool) => typeof tool === 'string' && tool.toLowerCase().includes(needle))
}
