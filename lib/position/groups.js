/**
 * The global, shared tool-group library.
 *
 * A group is a named bucket of tool names. Ownership is a **single label**,
 * not a set of memberships: every tool belongs to exactly one group, decided
 * by this priority order (highest first):
 *
 *   1. identity — the identity-customisation groups, temporary groups included
 *   2. global   — groups we wrote ourselves
 *   3. prefix   — a tool-name prefix (`pattern`, e.g. `mcp__merumem__*`)
 *   4. plugin   — one whole source plugin (`plugin`, e.g. `dsh-merumem`)
 *
 * `matchingGroups()` still returns every match, ordered, for inspection and
 * debugging — but ownership is decided by `ownerGroupFor()` alone. Same-layer
 * ties are broken by the earliest `createdAt`, then by id, so the answer is
 * always deterministic.
 *
 * Everything here is a pure function: inputs are never mutated, and the
 * `groups` arrays returned by the mutating helpers are fresh copies.
 */

export const GROUP_KINDS = ['identity', 'global', 'prefix', 'plugin']

const KIND_RANK = new Map(GROUP_KINDS.map((kind, index) => [kind, index]))
const ID_MAX = 64
const LABEL_MAX = 40
const SLUG_MAX = 40

/** Deterministic id: `kind:key`, slugged. */
export function slug(input) {
  const text = typeof input === 'string' ? input : String(input ?? '')
  const slugged = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
  return slugged === '' ? 'group' : slugged
}

export function groupIdFor(kind, key) {
  return slug(`${kind}:${key}`)
}

/**
 * The leading segment of a tool name, as a prefix pattern. Kept as a display
 * helper — ownership no longer builds groups from names.
 *
 *   firstPrefix('mcp__merumem__recall') === 'mcp__merumem__*'
 *   firstPrefix('bash')                 === 'bash'
 */
export function firstPrefix(name) {
  const text = typeof name === 'string' ? name : String(name ?? '')
  const parts = text.split('__')
  if (parts.length >= 3) return `${parts[0]}__${parts[1]}__*`
  if (parts.length === 2) return `${parts[0]}__*`
  return text
}

function membersOf(group) {
  return Array.isArray(group?.members) ? group.members : []
}

function prefixMatches(group, name) {
  const pattern = group?.pattern
  if (typeof pattern !== 'string' || !pattern.endsWith('*')) return false
  return name.startsWith(pattern.slice(0, -1))
}

/**
 * Does this group own the tool by its own layer's rule?
 * identity and global both read `members` (they differ only in priority and in
 * where they came from); prefix reads `pattern`; plugin reads `plugin`.
 */
export function matches(group, tool) {
  if (group === null || typeof group !== 'object') return false
  const name = typeof tool?.name === 'string' ? tool.name : ''
  if (name === '') return false
  switch (group.kind) {
    case 'identity':
    case 'global':
    case 'table':
      return membersOf(group).includes(name)
    case 'prefix':
      return prefixMatches(group, name)
    case 'plugin': {
      const plugin = typeof tool?.plugin === 'string' ? tool.plugin : ''
      return plugin !== '' && group.plugin === plugin
    }
    default:
      return false
  }
}

/** Epoch millis for createdAt; an absent or unparsable stamp sorts last. */
function createdAtOf(group) {
  const raw = group?.createdAt
  if (typeof raw !== 'string') return Number.POSITIVE_INFINITY
  const at = Date.parse(raw)
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at
}

function compareHits(a, b) {
  const rank = (KIND_RANK.get(a.group?.kind) ?? GROUP_KINDS.length) - (KIND_RANK.get(b.group?.kind) ?? GROUP_KINDS.length)
  if (rank !== 0) return rank
  const left = createdAtOf(a.group)
  const right = createdAtOf(b.group)
  if (left !== right) return left < right ? -1 : 1
  const byId = String(a.group?.id ?? '').localeCompare(String(b.group?.id ?? ''))
  return byId !== 0 ? byId : a.index - b.index
}

/**
 * Every matching group, in priority order (identity → global → prefix →
 * plugin), ties by earliest `createdAt` then id.
 *
 * Ownership is NOT this list's first entry in every caller's mind — use
 * `ownerGroupFor()` for the one group a tool belongs to.
 */
export function matchingGroups(groups, tool) {
  const list = Array.isArray(groups) ? groups : []
  const hits = []
  for (let index = 0; index < list.length; index += 1) {
    const group = list[index]
    if (matches(group, tool)) hits.push({ group, index })
  }
  hits.sort(compareHits)
  return hits.map((hit) => hit.group)
}

/** The one group this tool belongs to, or null. Deterministic. */
export function ownerGroupFor(tool, groups) {
  return matchingGroups(groups, tool)[0] ?? null
}

function cloneGroups(groups) {
  return (Array.isArray(groups) ? groups : []).map((group) => ({
    ...group,
    members: Array.isArray(group?.members) ? group.members.slice() : group?.members,
  }))
}

function requireToolName(tool) {
  const name = typeof tool?.name === 'string' ? tool.name.trim() : ''
  if (name === '') throw new TypeError('a tool needs a non-empty `name`')
  return name
}

/**
 * Add one tool to the library. Every tool belongs to exactly one group:
 *
 * - it already has an owner → merge the name into that group (idempotent);
 * - it has none → open a single-tool `global` group named after the tool.
 *
 * Returns `{ groups, groupId, created, ownedBy }`, where `ownedBy` is the kind
 * of the group that holds the tool (the fresh group's kind when created).
 */
export function addToolToGroups(tool, groups) {
  const name = requireToolName(tool)
  const next = cloneGroups(groups)
  const owner = ownerGroupFor(tool, next)
  if (owner) {
    const target = next.find((group) => group.id === owner.id)
    const members = Array.isArray(target.members) ? target.members : []
    target.members = members.includes(name) ? members : members.concat(name)
    return { groups: next, groupId: target.id, created: false, ownedBy: target.kind }
  }
  const created = {
    kind: 'global',
    id: groupIdFor('global', name),
    label: `未分组：${name}`.slice(0, LABEL_MAX),
    members: [name],
    createdAt: new Date().toISOString(),
  }
  next.push(created)
  return { groups: next, groupId: created.id, created: true, ownedBy: 'global' }
}

/** Every group that lists or prefix-matches this tool, by id (read-only view). */
export function groupsOfTool(toolName, groups) {
  const name = typeof toolName === 'string' ? toolName : ''
  if (name === '') return []
  const list = Array.isArray(groups) ? groups : []
  return list
    .filter((group) => membersOf(group).includes(name) || prefixMatches(group, name))
    .slice()
    .sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
}

/**
 * Drop a tool from every group's members.
 * A group left empty is kept: an empty bucket is still a group, and we never
 * delete a group behind the user's back.
 */
export function removeToolFromAll(toolName, groups) {
  const name = typeof toolName === 'string' ? toolName : ''
  return cloneGroups(groups).map((group) => {
    if (!Array.isArray(group.members)) return group
    group.members = group.members.filter((member) => member !== name)
    return group
  })
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isoOrNull(value) {
  if (typeof value !== 'string') return null
  return Number.isNaN(Date.parse(value)) ? null : value
}

/** Validate one group. Never throws. */
export function validateGroup(group) {
  const errors = []
  if (!isPlainObject(group)) return { ok: false, errors: ['group must be an object'] }

  const { id, label, kind } = group
  if (typeof id !== 'string' || id.trim() === '') errors.push('id must be a non-empty string')
  else if (id.length > ID_MAX) errors.push(`id must be at most ${ID_MAX} characters`)
  if (typeof label !== 'string' || label.trim() === '') errors.push('label must be a non-empty string')
  else if (label.length > LABEL_MAX) errors.push(`label must be at most ${LABEL_MAX} characters`)
  if (!GROUP_KINDS.includes(kind)) errors.push(`kind must be one of ${GROUP_KINDS.join(', ')}`)

  if (kind === 'prefix') {
    if (typeof group.pattern !== 'string' || group.pattern.trim() === '') errors.push('a prefix group needs a pattern')
    else if (!group.pattern.endsWith('*')) errors.push('a prefix pattern must end with *')
  }
  if (kind === 'plugin') {
    if (typeof group.plugin !== 'string' || group.plugin.trim() === '') errors.push('a plugin group needs a plugin name')
  }

  if (group.createdAt !== undefined && isoOrNull(group.createdAt) === null) {
    errors.push('createdAt must be an ISO date string')
  }
  if (group.temp !== undefined) {
    if (typeof group.temp !== 'boolean') errors.push('temp must be a boolean')
    else if (group.temp === true && kind !== 'identity') errors.push('only an identity group can be temp')
  }

  if (group.members !== undefined) {
    if (!Array.isArray(group.members)) {
      errors.push('members must be an array of strings')
    } else {
      const seen = new Set()
      for (const member of group.members) {
        if (typeof member !== 'string' || member.trim() === '') {
          errors.push('every member must be a non-empty string')
          break
        }
        if (seen.has(member)) {
          errors.push(`duplicate member: ${member}`)
          break
        }
        seen.add(member)
      }
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}

/**
 * Insert or replace a group by id, keeping the other groups' order.
 * Throws on an invalid group — a bad group must never be written silently.
 */
export function upsertGroup(groups, group) {
  const verdict = validateGroup(group)
  if (!verdict.ok) throw new Error(`invalid group: ${verdict.errors.join('; ')}`)
  const next = cloneGroups(groups)
  const stored = { ...group, members: Array.isArray(group.members) ? group.members.slice() : group.members }
  const at = next.findIndex((entry) => entry.id === group.id)
  if (at === -1) next.push(stored)
  else next[at] = stored
  return next
}
