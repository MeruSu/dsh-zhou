import test from 'node:test'
import assert from 'node:assert/strict'

import { autoAssignGroups, prefixPatternFor, remapUngroupedBaseRows } from '../../lib/position/autogroup.js'
import { ownerGroupFor } from '../../lib/position/groups.js'

test('prefixPatternFor splits a tool name into one shared prefix group', () => {
  assert.equal(prefixPatternFor('mst_cut_check'), 'mst*')
  assert.equal(prefixPatternFor('mst_cut_export'), 'mst*')
  assert.equal(prefixPatternFor('mcp__merumem__recall'), 'mcp__merumem__*')
  assert.equal(prefixPatternFor('bash'), null)
  assert.equal(prefixPatternFor(''), null)
})

test('autoAssignGroups files 60 mst_* tools into one prefix group, not 60 buckets', () => {
  const schemas = Array.from({ length: 60 }, (_, index) => ({ name: `mst_tool_${index}` }))
  const { groups, created } = autoAssignGroups(schemas, [], () => '2026-12-13T00:00:00.000Z')
  assert.equal(created.length, 1)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].kind, 'prefix')
  assert.equal(groups[0].pattern, 'mst*')
  assert.equal(ownerGroupFor({ name: 'mst_tool_59' }, groups)?.id, groups[0].id)
})

test('plugin name is the fallback when prefix matching cannot apply', () => {
  const { groups } = autoAssignGroups([{ name: 'bash', plugin: 'dsh-shell' }], [])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].kind, 'plugin')
  assert.equal(groups[0].plugin, 'dsh-shell')
})

test('a tool with neither prefix nor plugin gets one global bucket', () => {
  const { groups, created } = autoAssignGroups([{ name: 'bash' }], [])
  assert.equal(created.length, 1)
  assert.equal(groups[0].kind, 'global')
  assert.deepEqual(groups[0].members, ['bash'])
})

test('ungrouped base rows move to the owner group; other rows stay put', () => {
  const groups = autoAssignGroups([{ name: 'mst_cut_check' }], []).groups
  const state = {
    positions: {
      prunus: {
        id: 'prunus',
        table: [
          { tool: 'mst_cut_check', tier: 'base', group: '' },
          { tool: 'mps_send', tier: 'base', group: '' },
          { tool: 'mst_cut_check', tier: 'disabled', group: '' },
        ],
      },
    },
  }
  const { state: next, moved } = remapUngroupedBaseRows(state, groups)
  assert.deepEqual(moved, ['prunus/mst_cut_check→prefix-mst'])
  assert.equal(next.positions.prunus.table[0].tier, 'more')
  assert.equal(next.positions.prunus.table[0].group, 'prefix-mst')
  assert.equal(next.positions.prunus.table[1].tier, 'base')
  assert.equal(next.positions.prunus.table[2].tier, 'disabled')
  assert.equal(state.positions.prunus.table[0].tier, 'base', 'the input is not mutated')
})
