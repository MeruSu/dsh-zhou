/**
 * The seven built-in cards: seeded once, never redefined, never deletable.
 *
 * The rules under test are the ones the capsule and `mps_tool_root` depend on:
 * a fresh table gains all seven; a table that already has a card keeps its
 * layout; and identity (id, label) is frozen while everything else is editable.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BUILTIN_CARDS, TEMP_CARD_ID, builtinCard, isBuiltinCard, seedPositions } from '../../lib/position/cards.js'
import { removePosition, upsertPosition } from '../../lib/position/store.js'

test('a fresh table gains all seven cards, Temp included', () => {
  const seeded = seedPositions({ positions: {} })

  assert.equal(Object.keys(seeded.positions).length, 7)
  assert.equal(seeded.positions[TEMP_CARD_ID].label, 'Temp 临时')
  for (const card of BUILTIN_CARDS) {
    assert.equal(seeded.positions[card.id].label, card.label)
    assert.equal(seeded.positions[card.id].builtin, true)
    assert.deepEqual(seeded.positions[card.id].table, [])
  }
  assert.equal(isBuiltinCard('wisteria'), true)
  assert.equal(builtinCard('orchid').label, 'Orchid 文职')
})

test('seeding is idempotent and returns the same table when nothing is missing', () => {
  const once = seedPositions({ positions: {} })
  const twice = seedPositions(once)

  assert.equal(twice, once, 'the caller must be able to tell "nothing to write" by reference')
})

test('an existing card keeps its layout and only gains the stamp', () => {
  const seeded = seedPositions({
    positions: { prunus: { id: 'prunus', label: 'Prunus 开发', surface: 'meru-enhanced', table: [{ tool: 'bash', tier: 'base' }] } },
  })

  const prunus = seeded.positions.prunus
  assert.equal(prunus.builtin, true)
  assert.equal(prunus.surface, 'meru-enhanced', 'a hand-edited surface survives the seed')
  assert.equal(prunus.table.length, 1)
})

test('a built-in card cannot be deleted or renamed, but its layout can change', () => {
  const seeded = seedPositions({ positions: {} })

  assert.throws(() => removePosition(seeded, 'wisteria'), /built-in card and cannot be deleted/)
  assert.throws(
    () => upsertPosition(seeded, { ...seeded.positions.wisteria, label: 'Boss' }),
    /built-in card; its label is fixed/,
  )

  const edited = upsertPosition(seeded, { ...seeded.positions.wisteria, table: [{ tool: 'bash', tier: 'base' }] })
  assert.equal(edited.positions.wisteria.table.length, 1, 'the sheet is the part a human edits')
  assert.equal(edited.positions.wisteria.label, 'Wisteria 主脑')
})
