import test from 'node:test'
import assert from 'node:assert/strict'

import {
  autoAssignGroups, isLowFrequency, prefixPatternFor, refineWidePrefixGroups, remapUngroupedBaseRows,
} from '../../lib/position/autogroup.js'
import { groupIdFor, ownerGroupFor } from '../../lib/position/groups.js'

test('prefixPatternFor keeps two segments so one family is not one bucket', () => {
  assert.equal(prefixPatternFor('mst_cut_check'), 'mst_cut*')
  assert.equal(prefixPatternFor('mst_word_open'), 'mst_word*')
  assert.equal(prefixPatternFor('mcp__merumem__recall'), 'mcp__merumem__*')
  assert.equal(prefixPatternFor('ego_click'), 'ego*')
  assert.equal(prefixPatternFor('bash'), null)
})

test('autoAssignGroups files a family into its own group instead of one wide bucket', () => {
  const schemas = [
    { name: 'mst_cut_new' }, { name: 'mst_cut_open' }, { name: 'mst_cut_check' },
    { name: 'mst_word_new' }, { name: 'mst_word_open' }, { name: 'mst_word_check' },
  ]
  const { groups } = autoAssignGroups(schemas, [], () => '2026-12-13T00:00:00.000Z')
  assert.deepEqual(groups.map((group) => group.pattern).sort(), ['mst_cut*', 'mst_word*'])
  assert.equal(ownerGroupFor({ name: 'mst_cut_check' }, groups).label, '视频与音频')
})

test('lone tools share one bucket instead of one group each', () => {
  const { groups } = autoAssignGroups([{ name: 'bash' }, { name: 'weather' }], [])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].id, 'global-other')
  assert.deepEqual(groups[0].members.sort(), ['bash', 'weather'])
})

test('a tool with no prefix but a plugin still gets its plugin group', () => {
  const { groups } = autoAssignGroups([{ name: 'custom-thing', plugin: 'dsh-shell' }], [])
  assert.equal(groups[0].kind, 'plugin')
  assert.equal(groups[0].plugin, 'dsh-shell')
})

test('refineWidePrefixGroups drops a one-segment bucket that swallowed 60 tools', () => {
  const wide = { id: groupIdFor('prefix', 'mst*'), kind: 'prefix', pattern: 'mst*', label: 'mst', members: [] }
  const keep = { id: groupIdFor('prefix', 'ego*'), kind: 'prefix', pattern: 'ego*', label: 'ego', members: [] }
  const schemas = Array.from({ length: 60 }, (_, index) => ({ name: `mst_tool_${index}` }))
    .concat(Array.from({ length: 6 }, (_, index) => ({ name: `ego_tool_${index}` })))
  const { groups, removed, heads } = refineWidePrefixGroups([wide, keep], schemas)
  assert.deepEqual(removed, ['mst*(60)'])
  assert.deepEqual(heads, ['mst'])
  assert.deepEqual(groups.map((group) => group.pattern), ['ego*'])
})

test('a wide family does not recreate its coarse bucket; bare names go to a misc bucket', () => {
  const schemas = Array.from({ length: 25 }, (_, index) => ({ name: `mst_tool_${index}` }))
    .concat([{ name: 'mst_batch' }])
  const { groups } = autoAssignGroups(schemas, [])
  assert.deepEqual(groups.filter((group) => group.kind === 'prefix').map((group) => group.pattern), ['mst_tool*'])
  const misc = groups.find((group) => group.kind === 'global')
  assert.deepEqual(misc.members, ['mst_batch'])
  assert.equal(ownerGroupFor({ name: 'mst_batch' }, groups).members[0], 'mst_batch')
})

test('low-frequency families are the only ones deep enough for 不常用组', () => {
  assert.equal(isLowFrequency('mst_cut_check'), true)
  assert.equal(isLowFrequency('mcp__merumem__recall'), true)
  assert.equal(isLowFrequency('ego_click'), false)
})

test('an explicit base row with no group is left alone, 不常用组 only for a low-frequency family', () => {
  const schemas = [{ name: 'mst_cut_check' }, { name: 'mps_send' }, { name: 'read' }]
  const { groups } = autoAssignGroups(schemas, [])
  const state = {
    positions: {
      prunus: {
        id: 'prunus',
        table: [
          { tool: 'mst_cut_check', tier: 'base', group: '' },
          { tool: 'mps_send', tier: 'base', group: '' },
          { tool: 'read', tier: 'base', group: '' },
          { tool: 'mps_pos_list', tier: 'base', group: '' },
        ],
      },
    },
  }
  const { state: next } = remapUngroupedBaseRows(state, groups)
  const byTool = Object.fromEntries(next.positions.prunus.table.map((row) => [row.tool, row]))
  assert.equal(byTool.mst_cut_check.tier, 'base', 'a hand-written base row is intent, not something to rewrite')
  assert.equal(byTool.mps_send.tier, 'base')
  assert.equal(byTool.read.tier, 'base')
  assert.equal(byTool.mps_pos_list.tier, 'base', 'management tools stay resident')
  assert.equal(state.positions.prunus.table[0].tier, 'base', 'the input is not mutated')
})

test('a base row that already carries a group still moves down to the second layer', () => {
  const schemas = [{ name: 'mps_send' }]
  const { groups } = autoAssignGroups(schemas, [])
  const owner = ownerGroupFor({ name: 'mps_send' }, groups)
  const state = { positions: { prunus: { id: 'prunus', table: [{ tool: 'mps_send', tier: 'base', group: owner.id }] } } }
  const { state: next } = remapUngroupedBaseRows(state, groups)
  assert.equal(next.positions.prunus.table[0].tier, 'baseGroups', 'a group-owned row is a group decision, not residency')
})

test('a row filed too deep by 3.32.11 is lifted back to 常驻组', () => {
  const schemas = [{ name: 'mps_send' }]
  const { groups } = autoAssignGroups(schemas, [])
  const owner = ownerGroupFor({ name: 'mps_send' }, groups)
  const state = { positions: { prunus: { id: 'prunus', table: [{ tool: 'mps_send', tier: 'more', group: owner.id }] } } }
  const { state: next, moved } = remapUngroupedBaseRows(state, groups)
  assert.equal(next.positions.prunus.table[0].tier, 'baseGroups')
  assert.equal(moved.length, 1)
})

test('rows whose tool is no longer registered are dropped', () => {
  const { groups } = autoAssignGroups([{ name: 'mps_send' }], [])
  const state = {
    positions: {
      prunus: {
        id: 'prunus',
        table: [{ tool: 'mps_send', tier: 'base', group: '' }, { tool: 'gone_tool', tier: 'base', group: '' }],
      },
    },
  }
  const { state: next, dropped } = remapUngroupedBaseRows(state, groups, { registered: new Set(['mps_send']) })
  assert.deepEqual(dropped, ['prunus/gone_tool'])
  assert.deepEqual(next.positions.prunus.table.map((row) => row.tool), ['mps_send'])
})

test('a disabled row keeps its tier; only the group is refreshed', () => {
  const { groups } = autoAssignGroups([{ name: 'mps_send' }], [])
  const owner = ownerGroupFor({ name: 'mps_send' }, groups)
  const state = { positions: { prunus: { id: 'prunus', table: [{ tool: 'mps_send', tier: 'disabled', group: '' }] } } }
  const { state: next } = remapUngroupedBaseRows(state, groups)
  assert.equal(next.positions.prunus.table[0].tier, 'disabled')
  assert.equal(next.positions.prunus.table[0].group, '')
})
