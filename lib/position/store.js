/**
 * Positions and their session bindings — the two global files this plugin owns.
 *
 * `positions.json` — position definitions. Global, not per-session. A position is
 * a thin mount shell: `preset` names the composition it hangs on, `persona`
 * overrides the prompt prefix, and `tiers` says what the tool surface looks like.
 *
 * `bindings.json`  — session → position. The relation is one-to-one: a position
 * is bound to at most one Session, and a Session has at most one position.
 *
 * The tiers are four buckets:
 *   base       — tool names that are always loaded
 *   baseGroups — group ids whose tools all join the base layer
 *   more       — group ids only (a group is mounted on demand, a tool is not)
 *   disabled   — tool names AND group ids this position cannot see
 * A name lives in exactly one bucket. `disabled` is the one bucket that takes
 * both kinds, because "ban this group" is one decision and the user asked for it
 * to live in the one place they already look for bans — no parallel field.
 *
 * Telling the two kinds apart is the caller's job, not the store's: the store
 * only sees names. The rule (`lib/tools.js`, `kindOf`) is "a name that resolves
 * to a group in the group library is a group; anything else is a tool name; a
 * name that resolves to both is refused" — so one name never means two things.
 *
 * Every mutation returns a new state and leaves its argument untouched, so a
 * caller can keep the previous state as a rollback point without copying first.
 * A malformed file never crashes a load: it degrades to an empty state and the
 * `*Checked` variants carry `problems` describing what was wrong.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, writeJsonAtomic } from './fsjson.js'
import {
  TIERS,
  groupsFromTable,
  migrateTiers,
  normaliseTable,
  rowsOf,
  validateTable,
  withRowTier,
} from './table.js'

/** The four tier keys, kept for callers that talk about tiers as a set. */
export const TIERS_LIST = TIERS

export const STATE_VERSION = 1

const PRESET_TOOLS = ['ignore', 'merge']

const POSITION_ID = /^[a-z][a-z0-9-]{1,31}$/
const PRESET_ID = /^[a-z][a-z0-9-]{0,31}$/
const NAME = /^[A-Za-z0-9_.:-]+$/
const LABEL_MAX = 40

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const file = (dir, name) => join(dir, name)

const clone = (value) => structuredClone(value)

const isoNow = () => new Date().toISOString()

/** A fresh, empty positions document. */
export function emptyPositions() {
  return { version: STATE_VERSION, positions: {} }
}

/** A fresh, empty bindings document. */
export function emptyBindings() {
  return { version: STATE_VERSION, bindings: {} }
}

/* ------------------------------------------------------------------ loading */

function keepPositions(raw) {
  const out = {}
  for (const [key, value] of Object.entries(raw.positions)) {
    if (!isPlainObject(value)) continue
    // The map key is authoritative: a row whose own `id` drifted must not make
    // the whole document unreachable through the key it is filed under.
    out[key] = { ...value, id: key }
  }
  return { version: STATE_VERSION, positions: out }
}

function keepBindings(raw) {
  const out = {}
  for (const [sessionId, positionId] of Object.entries(raw.bindings)) {
    if (typeof positionId !== 'string' || positionId.trim() === '') continue
    const key = sessionId.trim()
    if (key === '') continue
    out[key] = positionId
  }
  return { version: STATE_VERSION, bindings: out }
}

function loadChecked(dir, name, empty, keep, shapeOk) {
  const target = file(dir, name)
  if (!existsSync(target)) return { state: empty(), problems: [] }
  try {
    const text = readFileSync(target, 'utf8')
    if (text.trim() === '') return { state: empty(), problems: [{ file: target, error: 'file is empty' }] }
    const raw = JSON.parse(text)
    if (!isPlainObject(raw) || !shapeOk(raw)) {
      return { state: empty(), problems: [{ file: target, error: 'unexpected shape (expected an object holding ' + name + ')' }] }
    }
    return { state: keep(raw), problems: [] }
  } catch (error) {
    return { state: empty(), problems: [{ file: target, error: error instanceof Error ? error.message : String(error) }] }
  }
}

/** Positions plus whatever went wrong reading them. */
export function loadPositionsChecked(dir) {
  return loadChecked(dir, 'positions.json', emptyPositions, keepPositions, (raw) => isPlainObject(raw.positions))
}

/** Bindings plus whatever went wrong reading them. */
export function loadBindingsChecked(dir) {
  return loadChecked(dir, 'bindings.json', emptyBindings, keepBindings, (raw) => isPlainObject(raw.bindings))
}

export function loadPositions(dir) {
  return loadPositionsChecked(dir).state
}

export function loadBindings(dir) {
  return loadBindingsChecked(dir).state
}

/* ------------------------------------------------------------------- saving */

export function savePositions(dir, state) {
  ensureDir(dir)
  writeJsonAtomic(file(dir, 'positions.json'), state)
  return state
}

export function saveBindings(dir, state) {
  ensureDir(dir)
  writeJsonAtomic(file(dir, 'bindings.json'), state)
  return state
}

/* --------------------------------------------------------------- validation */

/**
 * `{ ok: true }` or `{ ok: false, errors }`.
 *
 * The cross-bucket rules are errors too: a tool may not be in `base` and
 * `disabled` at once, and a group may not be in `baseGroups` and `more` at once.
 */
export function validatePosition(position) {
  const errors = []
  if (!isPlainObject(position)) return { ok: false, errors: ['position must be an object'] }

  if (typeof position.id !== 'string' || !POSITION_ID.test(position.id)) {
    errors.push('id must match /^[a-z][a-z0-9-]{1,31}$/ (got ' + JSON.stringify(position.id) + ')')
  }

  const label = position.label
  if (typeof label !== 'string' || label.trim() === '') {
    errors.push('label must be a non-empty string')
  } else if ([...label].length > LABEL_MAX) {
    errors.push('label must be at most ' + LABEL_MAX + ' characters (got ' + [...label].length + ')')
  }

  const preset = position.preset
  if (preset !== null && preset !== undefined) {
    if (typeof preset !== 'string' || !PRESET_ID.test(preset)) {
      errors.push('preset must be null or match /^[a-z][a-z0-9-]{0,31}$/ (got ' + JSON.stringify(preset) + ')')
    }
  }

  const presetTools = position.presetTools
  if (presetTools !== undefined && !PRESET_TOOLS.includes(presetTools)) {
    errors.push('presetTools must be one of ' + PRESET_TOOLS.join('/') + ' (got ' + JSON.stringify(presetTools) + ')')
  }
  // Two ways to describe one tool surface: hang on a preset and take its tools,
  // or hang on a preset and keep our own. Writing both is a contradiction, not
  // a preference — refuse it instead of silently picking one.
  if (preset !== null && preset !== undefined && presetTools !== undefined && presetTools !== 'ignore') {
    errors.push('preset 与 presetTools 互斥：设了 preset（' + JSON.stringify(preset) + '）就不能再设 presetTools=' + JSON.stringify(presetTools) + '，只留 preset 并决定是否 merge 由 SPEC 的 preset 语义决定')
  }

  const persona = position.persona
  if (persona !== null && persona !== undefined) {
    if (!isPlainObject(persona)) {
      errors.push('persona must be null or an object')
    } else {
      if (typeof persona.prefix !== 'string' || persona.prefix.trim() === '') {
        errors.push('persona.prefix must be a non-empty string')
      }
      if (persona.complete !== undefined && typeof persona.complete !== 'boolean') {
        errors.push('persona.complete must be a boolean when present')
      }
    }
  }

  if (position.builtin !== undefined && typeof position.builtin !== 'boolean') {
    errors.push('builtin must be a boolean when present')
  }

  if (position.surface !== undefined && position.surface !== 'meru-enhanced' && position.surface !== 'plain') {
    errors.push("surface must be 'meru-enhanced' or 'plain' when present")
  }

  const table = position.table
  if (table === undefined && isPlainObject(position.tiers)) {
    // A row written before the sheet existed: valid, and `rowsOf` folds it on
    // read. It is not rejected — an old file must stay loadable — but nothing
    // writes that shape any more.
    errors.push('tiers is the pre-table shape; replace it with `table` (see lib/table.js)')
  } else {
    const verdict = validateTable(table)
    for (const error of verdict.ok ? [] : verdict.errors) errors.push(error)
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}

/* -------------------------------------------------------------- mutations */

/**
 * Create or replace one position. The stored row is normalised: the sheet is
 * deduped and shaped, the optional fields get their defaults, `createdAt`
 * survives a replacement and `updatedAt` is stamped now.
 */
export function upsertPosition(state, position) {
  if (!isPlainObject(position)) throw new Error('invalid position: position must be an object')
  // A pre-table position must be folded with its group library in hand
  // (`migratePosition`); folding it here would silently drop every group whose
  // members only the library knows.
  if (!Array.isArray(position.table) && isPlainObject(position.tiers)) {
    throw new Error('invalid position: tiers is the pre-table shape, fold it with migratePosition(position, groups) first')
  }
  const normalised = {
    ...clone(position),
    builtin: position.builtin === true,
    preset: position.preset ?? null,
    presetTools: position.presetTools ?? 'ignore',
    surface: position.surface === 'meru-enhanced' ? 'meru-enhanced' : 'plain',
    persona: position.persona ?? null,
    table: normaliseTable(rowsOf(position)),
  }
  delete normalised.tiers
  const verdict = validatePosition(normalised)
  if (!verdict.ok) throw new Error('invalid position: ' + verdict.errors.join('; '))

  const next = clone(state)
  if (!isPlainObject(next.positions)) next.positions = {}
  const previous = isPlainObject(next.positions[position.id]) ? next.positions[position.id] : null
  // A built-in card's identity is frozen: its id is a preset id and a binding
  // may point at it, so renaming it would silently relabel other people's
  // sessions. The layout is still free to change.
  if (previous?.builtin === true && previous.label !== position.label) {
    throw new Error('invalid position: ' + JSON.stringify(position.id) + ' is a built-in card; its label is fixed')
  }
  const now = isoNow()
  next.version = STATE_VERSION
  next.positions[position.id] = {
    id: normalised.id,
    label: normalised.label,
    builtin: previous?.builtin === true || normalised.builtin === true,
    preset: normalised.preset,
    presetTools: normalised.presetTools,
    surface: normalised.surface,
    persona: normalised.persona,
    table: normalised.table,
    stats: isPlainObject(position.stats)
      ? { ...clone(position.stats), backfilledAt: position.stats.backfilledAt ?? null }
      : { backfilledAt: previous?.stats?.backfilledAt ?? null },
    createdAt: typeof previous?.createdAt === 'string' ? previous.createdAt : now,
    updatedAt: now,
  }
  return next
}

/** Delete a position. A bound position refuses: the session(s) must be moved first. */
export function removePosition(state, positionId) {
  if (state?.positions?.[positionId]?.builtin === true) {
    throw new Error('position ' + JSON.stringify(positionId) + ' is a built-in card and cannot be deleted')
  }
  const sessions = Object.keys(state.bindings ?? {}).filter((sessionId) => state.bindings[sessionId] === positionId)
  if (sessions.length > 0) {
    throw new Error(
      'position ' + JSON.stringify(positionId) + ' is still bound to session(s) ' + sessions.join(', ') + '; unbind them first',
    )
  }
  const next = clone(state)
  if (isPlainObject(next.positions)) delete next.positions[positionId]
  return next
}

/* ------------------------------------------------------------ table setters */

function requirePosition(state, positionId) {
  const row = state?.positions?.[positionId]
  if (!isPlainObject(row)) throw new Error('unknown position: ' + JSON.stringify(positionId))
  return row
}

function withRows(state, positionId, mutate) {
  const row = requirePosition(state, positionId)
  const next = clone(state)
  const table = normaliseTable(mutate(rowsOf(row)))
  next.positions[positionId] = { ...clone(row), table, updatedAt: isoNow() }
  delete next.positions[positionId].tiers
  const verdict = validatePosition(next.positions[positionId])
  if (!verdict.ok) throw new Error('invalid position: ' + verdict.errors.join('; '))
  return next
}

function checkMember(kind, value, pattern) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(kind + ' must be a non-empty string (got ' + JSON.stringify(value) + ')')
  }
  if (!pattern.test(value)) throw new Error(kind + ' ' + JSON.stringify(value) + ' must match ' + pattern)
  return value
}

/**
 * Move one tool's row to another tier (`base`, `baseGroups`, `more`).
 *
 * Disabling is not a per-row operation any more: the sheet is written whole
 * (`mps_tool_root`), so a single row has no switch of its own.
 */
export function setRowTier(state, positionId, tool, tier) {
  if (tier === 'disabled') {
    throw new Error('a row goes to base/baseGroups/more; write the whole sheet to disable a tool')
  }
  const name = checkMember('tool', tool, NAME)
  return withRows(state, positionId, (rows) => withRowTier(rows, name, tier))
}

/** The groups a position's sheet implies — for gating and for printing. */
export function groupsOfPosition(position) {
  return groupsFromTable(rowsOf(position))
}

/** Fold an old `tiers` row (plus the old group library) into a table, in place. */
export function migratePosition(position, groups = []) {
  if (!isPlainObject(position) || Array.isArray(position.table) || !isPlainObject(position.tiers)) return position
  const { tiers, ...rest } = position
  void tiers
  return { ...rest, table: migrateTiers(position.tiers, groups) }
}

/** Record that this position's 28-day statistics were backfilled at `at`. */
export function markStatsBackfilled(state, positionId, at = isoNow()) {
  requirePosition(state, positionId)
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) {
    throw new Error('stats backfill time must be an ISO timestamp (got ' + JSON.stringify(at) + ')')
  }
  const next = clone(state)
  const row = next.positions[positionId]
  next.positions[positionId] = {
    ...row,
    stats: { ...(isPlainObject(row.stats) ? row.stats : {}), backfilledAt: at },
    updatedAt: isoNow(),
  }
  return next
}

/* --------------------------------------------------------------- bindings */

/**
 * Bind a Session to a position.
 *
 * Rebinding the same Session to another position is allowed and simply rewrites
 * its row (the old position is released). Binding a position that another
 * Session already holds is refused, and the message names both sides so the
 * caller can report a real conflict instead of silently stealing the row.
 */
export function bind(state, { sessionId, positionId } = {}, { maxSessions = Number.POSITIVE_INFINITY } = {}) {
  const session = typeof sessionId === 'string' ? sessionId.trim() : ''
  const position = typeof positionId === 'string' ? positionId.trim() : ''
  if (session === '') throw new Error('bind: sessionId must be a non-empty string')
  if (position === '') throw new Error('bind: positionId must be a non-empty string')

  const holders = Object.keys(state.bindings ?? {}).filter(
    (other) => other !== session && state.bindings[other] === position,
  )
  const limit = Number.isFinite(maxSessions) ? Math.max(1, Math.trunc(maxSessions)) : Number.POSITIVE_INFINITY
  if (holders.length >= limit) {
    throw new Error(
      'position ' + JSON.stringify(position) + ' already holds ' + holders.length + ' session(s)'
        + (limit === Number.POSITIVE_INFINITY ? '' : ' (limit ' + limit + ')')
        + '; unbind one of them first, or raise the limit',
    )
  }

  const next = clone(state)
  if (!isPlainObject(next.bindings)) next.bindings = {}
  next.version = STATE_VERSION
  next.bindings[session] = position
  return next
}

export function unbind(state, sessionId) {
  const next = clone(state)
  if (isPlainObject(next.bindings)) delete next.bindings[sessionId]
  return next
}

export function positionOfSession(state, sessionId) {
  const bindings = state?.bindings
  if (!isPlainObject(bindings)) return null
  const value = bindings[sessionId]
  return typeof value === 'string' && value !== '' ? value : null
}

export function sessionOfPosition(state, positionId) {
  const bindings = state?.bindings
  if (!isPlainObject(bindings)) return null
  for (const [sessionId, bound] of Object.entries(bindings)) {
    if (bound === positionId) return sessionId
  }
  return null
}

/**
 * Every Session bound to one position, oldest binding first.
 *
 * A position may hold several Sessions (one position, many conversations); the
 * order is the insertion order of `bindings.json`, which is the order they were
 * bound in. An unknown position is an empty list, never `null`.
 */
export function sessionsOfPosition(state, positionId) {
  const bindings = state?.bindings
  if (!isPlainObject(bindings)) return []
  const id = typeof positionId === 'string' ? positionId : ''
  if (id === '') return []
  return Object.keys(bindings).filter((sessionId) => bindings[sessionId] === id)
}

/**
 * Check the one-to-one invariant across a whole bindings document.
 * `{ ok: true }` or `{ ok: false, duplicates: [{ positionId, sessions }] }`.
 */
export function assertOneToOne(state) {
  const byPosition = new Map()
  for (const [sessionId, positionId] of Object.entries(state?.bindings ?? {})) {
    if (!byPosition.has(positionId)) byPosition.set(positionId, [])
    byPosition.get(positionId).push(sessionId)
  }
  const duplicates = []
  for (const [positionId, sessions] of byPosition) {
    if (sessions.length > 1) duplicates.push({ positionId, sessions })
  }
  return duplicates.length === 0 ? { ok: true } : { ok: false, duplicates }
}
