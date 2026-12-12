/**
 * Group library persistence: `<DSH_HOME>/dsh-zhou/position/groups.json`.
 *
 * Groups are global (shared by every position) and are the only thing the
 * plugin cannot infer: a tool belongs to exactly one group, and which group
 * that is was decided by a human. Missing file = an empty library, never an
 * error; a corrupt file is reported through `problems` and the caller decides
 * (the runtime keeps running on an empty library rather than failing to load).
 *
 * @module dsh-position/groupstore
 */

import { join } from 'node:path'

import { exists, readJsonFile, writeJsonAtomic } from './fsjson.js'
import { positionDir } from './paths.js'
import { upsertGroup, validateGroup } from './groups.js'

export const GROUPS_FILE = 'groups.json'

export function groupsPath(dir = positionDir()) {
  return join(dir, GROUPS_FILE)
}

/** `{groups: []}` or `{groups, problems}` — never throws on a bad file. */
export function loadGroupsChecked(dir = positionDir()) {
  const file = groupsPath(dir)
  if (!exists(file)) return { groups: [], problems: [] }
  const raw = readJsonFile(file, { groups: [] })
  const list = Array.isArray(raw?.groups) ? raw.groups : []
  const problems = []
  const groups = []
  for (const [index, group] of list.entries()) {
    const invalid = validateGroup(group)
    if (invalid.length > 0) problems.push(`groups[${index}]: ${invalid.join('; ')}`)
    else groups.push(group)
  }
  return { groups, problems }
}

export function loadGroups(dir = positionDir()) {
  return loadGroupsChecked(dir).groups
}

export function saveGroups(dir, groups) {
  writeJsonAtomic(groupsPath(dir), { groups: Array.isArray(groups) ? groups : [] })
}

/** Add or replace one group; returns the new list. Invalid input throws. */
export function putGroup(dir, group) {
  const invalid = validateGroup(group)
  if (invalid.length > 0) throw new Error(`invalid group: ${invalid.join('; ')}`)
  const groups = upsertGroup(loadGroups(dir), group)
  saveGroups(dir, groups)
  return groups
}

/** Drop one group by id; returns `{removed, groups}`. */
export function deleteGroup(dir, groupId) {
  const groups = loadGroups(dir)
  const next = groups.filter((group) => group.id !== groupId)
  const removed = next.length !== groups.length
  if (removed) saveGroups(dir, next)
  return { removed, groups: next }
}
