import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  GROUP_KINDS,
  groupIdFor,
  firstPrefix,
  matches,
  matchingGroups,
  ownerGroupFor,
  addToolToGroups,
  groupsOfTool,
  removeToolFromAll,
  validateGroup,
  upsertGroup,
  slug,
} from '../../lib/position/groups.js'

const DAY = 24 * 60 * 60 * 1000
const AT = (daysAgo) => new Date(Date.parse('2026-12-12T00:00:00.000Z') - daysAgo * DAY).toISOString()

/** A group of any layer; `extra` wins over the defaults. */
const group = (kind, id, extra = {}) => ({
  id,
  label: id,
  kind,
  ...(kind === 'identity' || kind === 'global' ? { members: [] } : {}),
  ...(kind === 'prefix' ? { pattern: 'x__*' } : {}),
  ...(kind === 'plugin' ? { plugin: 'dsh-x' } : {}),
  ...extra,
})

const identity = (id, extra) => group('identity', id, extra)
const global = (id, extra) => group('global', id, extra)
const prefix = (id, extra) => group('prefix', id, extra)
const plugin = (id, extra) => group('plugin', id, extra)

test('GROUP_KINDS is the priority order, identity first', () => {
  assert.deepEqual(GROUP_KINDS, ['identity', 'global', 'prefix', 'plugin'])
})

test('slug lowercases, collapses non-alphanumerics, trims dashes and caps at 40', () => {
  assert.equal(slug('Manual:My Docs'), 'manual-my-docs')
  assert.equal(slug('  ---a___b--  '), 'a-b')
  assert.equal(slug('!!!'), 'group')
  assert.equal(slug(''), 'group')
  assert.equal(slug('x'.repeat(80)).length, 40)
})

test('groupIdFor is deterministic and slugged', () => {
  assert.equal(groupIdFor('global', 'mcp__merumem__*'), 'global-mcp-merumem')
  assert.equal(groupIdFor('identity', 'writer'), 'identity-writer')
  assert.equal(groupIdFor('manual', 'abc'), groupIdFor('manual', 'ABC'))
  assert.equal(groupIdFor('global', '!!'), 'global')
})

test('firstPrefix is a display helper for both documented shapes', () => {
  assert.equal(firstPrefix('mcp__merumem__recall'), 'mcp__merumem__*')
  assert.equal(firstPrefix('bash'), 'bash')
  assert.equal(firstPrefix('a__b'), 'a__*')
})

test('matches reads the rule of its own layer, and identity/global read members alike', () => {
  assert.equal(matches(identity('i', { members: ['bash'] }), { name: 'bash' }), true)
  assert.equal(matches(global('g', { members: ['bash'] }), { name: 'bash' }), true)
  assert.equal(matches(global('g', { members: ['bash'] }), { name: 'read', plugin: 'dsh-fs' }), false)
  assert.equal(matches(prefix('p', { pattern: 'mcp__merumem__*' }), { name: 'mcp__merumem__recall' }), true)
  assert.equal(matches(prefix('p', { pattern: 'mcp__merumem__*' }), { name: 'mcp__other__recall' }), false)
  assert.equal(matches(plugin('q', { plugin: 'dsh-merumem' }), { name: 'whatever', plugin: 'dsh-merumem' }), true)
  assert.equal(matches(plugin('q', { plugin: 'dsh-merumem' }), { name: 'mcp__merumem__recall' }), false)
  assert.equal(matches(null, { name: 'bash' }), false)
  assert.equal(matches(global('g', { members: ['bash'] }), {}), false)
  assert.equal(matches(prefix('p', { pattern: 'no-star' }), { name: 'no-star-x' }), false)
})

test('four-layer priority: identity > global > prefix > plugin', () => {
  const groups = [
    plugin('plugin-merumem', { plugin: 'dsh-merumem' }),
    prefix('prefix-mcp', { pattern: 'mcp__merumem__*' }),
    global('global-recall', { members: ['mcp__merumem__recall'] }),
    identity('identity-writer', { members: ['mcp__merumem__recall'] }),
  ]
  const tool = { name: 'mcp__merumem__recall', plugin: 'dsh-merumem' }
  assert.deepEqual(matchingGroups(groups, tool).map((g) => g.id), [
    'identity-writer',
    'global-recall',
    'prefix-mcp',
    'plugin-merumem',
  ])
  assert.equal(ownerGroupFor(tool, groups).id, 'identity-writer')
})

test('ownerGroupFor falls through the layers one at a time', () => {
  const tool = { name: 'mcp__merumem__recall', plugin: 'dsh-merumem' }
  assert.equal(ownerGroupFor(tool, [global('g', { members: ['mcp__merumem__recall'] }), prefix('p', { pattern: 'mcp__merumem__*' })]).id, 'g')
  assert.equal(ownerGroupFor(tool, [prefix('p', { pattern: 'mcp__merumem__*' }), plugin('q', { plugin: 'dsh-merumem' })]).id, 'p')
  assert.equal(ownerGroupFor(tool, [plugin('q', { plugin: 'dsh-merumem' })]).id, 'q')
  assert.equal(ownerGroupFor({ name: 'lonely' }, []), null)
})

test('same-layer ties go to the earliest createdAt, then to the id', () => {
  const tool = { name: 'bash' }
  const early = global('b-early', { members: ['bash'], createdAt: AT(9) })
  const late = global('a-late', { members: ['bash'], createdAt: AT(1) })
  assert.equal(ownerGroupFor(tool, [late, early]).id, 'b-early', 'earlier stamp wins even with a later id')

  const sameA = global('z-same', { members: ['bash'], createdAt: AT(4) })
  const sameB = global('a-same', { members: ['bash'], createdAt: AT(4) })
  assert.equal(ownerGroupFor(tool, [sameA, sameB]).id, 'a-same', 'equal stamps fall back to the id')

  const undated = global('m-undated', { members: ['bash'] })
  assert.equal(ownerGroupFor(tool, [undated, late]).id, 'a-late', 'an undated group sorts last')
})

test('ownerGroupFor is deterministic regardless of input order', () => {
  const tool = { name: 'bash' }
  const one = global('one', { members: ['bash'], createdAt: AT(5) })
  const two = global('two', { members: ['bash'], createdAt: AT(5) })
  assert.equal(ownerGroupFor(tool, [one, two]).id, ownerGroupFor(tool, [two, one]).id)
  assert.equal(ownerGroupFor(tool, [one, two]).id, 'one')
})

test('addToolToGroups merges into the owning group, idempotently', () => {
  const groups = [prefix('prefix-mcp', { pattern: 'mcp__merumem__*' })]
  const first = addToolToGroups({ name: 'mcp__merumem__recall', plugin: 'dsh-merumem' }, groups)
  assert.deepEqual(
    { created: first.created, ownedBy: first.ownedBy, groupId: first.groupId },
    { created: false, ownedBy: 'prefix', groupId: 'prefix-mcp' },
  )
  assert.equal(first.groups.length, 1)
  assert.deepEqual(first.groups[0].members, ['mcp__merumem__recall'])

  const again = addToolToGroups({ name: 'mcp__merumem__recall', plugin: 'dsh-merumem' }, first.groups)
  assert.equal(again.created, false)
  assert.deepEqual(again.groups[0].members, ['mcp__merumem__recall'], 'a repeat adds nothing')

  const second = addToolToGroups({ name: 'mcp__merumem__remember' }, again.groups)
  assert.equal(second.groupId, 'prefix-mcp', 'a second prefix match lands in the same bucket')
  assert.deepEqual(second.groups[0].members, ['mcp__merumem__recall', 'mcp__merumem__remember'])
  assert.equal(second.created, false)
})

test('a global group never guesses by name shape', () => {
  const groups = [global('global-recall', { members: ['mcp__merumem__recall'] })]
  const out = addToolToGroups({ name: 'mcp__merumem__remember' }, groups)
  assert.equal(out.created, true)
  assert.equal(out.groupId, 'global-mcp-merumem-remember')
  assert.equal(out.groups.length, 2)
  assert.deepEqual(out.groups[0].members, ['mcp__merumem__recall'], 'the old bucket is untouched')
})

test('a tool with no owner opens a single-tool global group — never a plugin or prefix group', () => {
  const out = addToolToGroups({ name: 'recall', plugin: 'dsh-merumem' }, [])
  assert.equal(out.created, true)
  assert.equal(out.ownedBy, 'global')
  assert.equal(out.groupId, 'global-recall')
  assert.equal(out.groups.length, 1)
  const [fresh] = out.groups
  assert.equal(fresh.kind, 'global')
  assert.equal(fresh.label, '未分组：recall')
  assert.deepEqual(fresh.members, ['recall'])
  assert.equal(typeof fresh.createdAt, 'string')
  assert.equal(Number.isNaN(Date.parse(fresh.createdAt)), false)
  assert.equal(validateGroup(fresh).ok, true)
})

test('a long tool name still yields a valid label', () => {
  const name = `mcp__${'very-long-plugin-name'.repeat(3)}__tool`
  const out = addToolToGroups({ name }, [])
  assert.equal(out.groups[0].label.length, 40)
  assert.equal(validateGroup(out.groups[0]).ok, true)
})

test('addToolToGroups never mutates the input library', () => {
  const groups = [global('g', { members: ['bash'] })]
  const snapshot = JSON.parse(JSON.stringify(groups))
  addToolToGroups({ name: 'read' }, groups)
  addToolToGroups({ name: 'bash' }, groups)
  assert.deepEqual(groups, snapshot)
})

test('addToolToGroups rejects a tool without a name', () => {
  assert.throws(() => addToolToGroups({}, []), TypeError)
  assert.throws(() => addToolToGroups({ name: '   ' }, []), TypeError)
})

test('groupsOfTool lists every bucket holding the tool, by id', () => {
  const groups = [
    global('global-b', { members: ['bash'] }),
    prefix('prefix-mcp', { pattern: 'mcp__merumem__*' }),
    global('global-a', { members: ['bash', 'mcp__merumem__recall'] }),
    global('global-c', { members: ['read'] }),
  ]
  assert.deepEqual(groupsOfTool('bash', groups).map((g) => g.id), ['global-a', 'global-b'])
  assert.deepEqual(groupsOfTool('mcp__merumem__recall', groups).map((g) => g.id), [
    'global-a',
    'prefix-mcp',
  ])
  assert.deepEqual(groupsOfTool('', groups), [])
  assert.deepEqual(groupsOfTool('nope', groups), [])
})

test('removeToolFromAll drops the member everywhere but keeps the group', () => {
  const groups = [
    global('global-one', { members: ['bash', 'read'] }),
    global('global-only', { members: ['bash'] }),
    prefix('prefix-p', { pattern: 'mcp__merumem__*', members: ['bash'] }),
  ]
  const snapshot = JSON.parse(JSON.stringify(groups))
  const out = removeToolFromAll('bash', groups)
  assert.deepEqual(out.map((g) => g.members), [['read'], [], []])
  assert.equal(out.length, 3, 'an emptied single-tool group is still there')
  assert.equal(out[2].pattern, 'mcp__merumem__*', 'other fields survive')
  assert.deepEqual(groups, snapshot, 'input untouched')
})

test('temp is a plain flag on an identity group, with no time judgement attached', () => {
  // Temporary groups are just identity groups. Nothing expires them, so an old
  // createdAt changes nothing about ownership.
  const old = identity('identity-temp', { temp: true, createdAt: AT(400), members: ['bash'] })
  assert.equal(validateGroup(old).ok, true)
  assert.equal(ownerGroupFor({ name: 'bash' }, [global('g', { members: ['bash'], createdAt: AT(1) }), old]).id, 'identity-temp')
})

test('validateGroup accepts the four legal shapes', () => {
  assert.deepEqual(validateGroup(identity('i', { members: ['bash'], temp: true, createdAt: AT(1) })), { ok: true })
  assert.deepEqual(validateGroup(global('g', { members: ['bash'] })), { ok: true })
  assert.deepEqual(validateGroup(prefix('p')), { ok: true })
  assert.deepEqual(validateGroup(plugin('q')), { ok: true })
})

test('validateGroup reports each kind of defect', () => {
  const errorsOf = (value) => {
    const verdict = validateGroup(value)
    assert.equal(verdict.ok, false)
    return verdict.errors.join(' | ')
  }
  assert.match(errorsOf(null), /must be an object/)
  assert.match(errorsOf({ label: 'x', kind: 'global' }), /id must be a non-empty string/)
  assert.match(errorsOf({ id: 'x'.repeat(65), label: 'x', kind: 'global' }), /at most 64/)
  assert.match(errorsOf({ id: 'x', label: '', kind: 'global' }), /label must be a non-empty string/)
  assert.match(errorsOf({ id: 'x', label: 'y'.repeat(41), kind: 'global' }), /at most 40/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'manual' }), /kind must be one of/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'prefix' }), /needs a pattern/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'prefix', pattern: 'abc' }), /must end with \*/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'plugin' }), /needs a plugin name/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'global', members: 'bash' }), /members must be an array/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'global', members: ['a', ''] }), /non-empty string/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'global', members: ['a', 'a'] }), /duplicate member: a/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'global', createdAt: 'yesterday' }), /createdAt must be an ISO/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'global', temp: 'yes' }), /temp must be a boolean/)
  assert.match(errorsOf({ id: 'x', label: 'y', kind: 'global', temp: true }), /only an identity group can be temp/)
})

test('upsertGroup replaces in place, appends new ids, and refuses an invalid group', () => {
  const groups = [global('a', { members: ['one'] }), global('b', { members: ['two'] }), global('c', { members: ['three'] })]
  const replaced = upsertGroup(groups, global('b', { members: ['two', 'four'] }))
  assert.deepEqual(replaced.map((g) => g.id), ['a', 'b', 'c'])
  assert.deepEqual(replaced[1].members, ['two', 'four'])
  assert.deepEqual(groups[1].members, ['two'], 'input untouched')

  const appended = upsertGroup(groups, prefix('d'))
  assert.deepEqual(appended.map((g) => g.id), ['a', 'b', 'c', 'd'])

  assert.throws(() => upsertGroup(groups, { id: 'x', label: 'y', kind: 'nope' }), /invalid group/)
})

test('the whole library round-trips through validateGroup', () => {
  let groups = []
  groups = addToolToGroups({ name: 'mcp__merumem__recall', plugin: 'dsh-merumem' }, groups).groups
  groups = addToolToGroups({ name: 'bash' }, groups).groups
  groups = addToolToGroups({ name: 'mcp__merumem__recall' }, groups).groups
  assert.equal(groups.length, 2)
  for (const entry of groups) assert.equal(validateGroup(entry).ok, true, entry.id)
})
