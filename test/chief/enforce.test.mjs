/**
 * The execution-layer gate: a name in the position's sheet that the sheet also
 * hides must be refused at dispatch, not merely kept out of the tool list.
 *
 * The bug this pins was proven in a real Host: `restrict` narrows what an Agent
 * sees, and a call that names the tool still reaches it — three direct calls to
 * a `disabled` tool succeeded in a row.
 *
 * Everything here is a stand-in runtime: `positionOf` reads a card, `states`
 * holds the `allowed` set the last `refresh` computed. The gate must read those
 * and nothing else, so a fake is the honest test.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { denialFor, installEnforce, unknownTool } from '../../lib/position/enforce.js'
import { makeRow } from '../../lib/position/table.js'

const card = (rows) => ({ id: 'p1', label: 'P1', table: rows })

const runtimeOf = ({ rows, allowed, sessionId = 's1' }) => {
  const position = card(rows)
  const states = new Map()
  if (allowed !== undefined) {
    states.set(sessionId, { positionId: 'p1', loaded: { groups: [], tools: [] }, allowed: new Set(allowed) })
  }
  return {
    positionOf: (id) => (id === sessionId ? position : undefined),
    states,
  }
}

const rows = [
  makeRow({ tool: 'bash', tier: 'base' }),
  makeRow({ tool: 'mps_now', tier: 'disabled' }),
  makeRow({ tool: 'mcp__suyi__brief', group: 'global-group-1', tier: 'more' }),
]

test('a disabled tool in the sheet is refused at dispatch', () => {
  const runtime = runtimeOf({ rows, allowed: ['bash'] })
  assert.equal(denialFor({ name: 'mps_now', sessionId: 's1' }, runtime), unknownTool('mps_now'))
})

test('a more-tier tool whose group is not open is refused', () => {
  const runtime = runtimeOf({ rows, allowed: ['bash', 'mps_now'] })
  assert.equal(
    denialFor({ name: 'mcp__suyi__brief', sessionId: 's1' }, runtime),
    'unknown tool "mcp__suyi__brief"',
  )
})

test('a more-tier tool whose group is open is allowed', () => {
  const runtime = runtimeOf({ rows, allowed: ['bash', 'mcp__suyi__brief'] })
  assert.equal(denialFor({ name: 'mcp__suyi__brief', sessionId: 's1' }, runtime), undefined)
})

test('a tool the sheet does not file is always allowed', () => {
  const runtime = runtimeOf({ rows, allowed: ['bash'] })
  assert.equal(denialFor({ name: 'some_other_plugin_tool', sessionId: 's1' }, runtime), undefined)
})

test('an unknown session, a missing card, or an unfitted Agent allows the call', () => {
  const runtime = runtimeOf({ rows, allowed: ['bash'] })
  assert.equal(denialFor({ name: 'mps_now', sessionId: 'nobody' }, runtime), undefined)
  assert.equal(denialFor({ name: 'mps_now', sessionId: '' }, runtime), undefined)
  assert.equal(denialFor({ name: '', sessionId: 's1' }, runtime), undefined)
  const cold = runtimeOf({ rows })
  assert.equal(denialFor({ name: 'mps_now', sessionId: 's1' }, cold), undefined)
})

test('a card with no sheet narrows nothing, so it refuses nothing', () => {
  const runtime = runtimeOf({ rows: [], allowed: [] })
  assert.equal(denialFor({ name: 'mps_now', sessionId: 's1' }, runtime), undefined)
})

test('the refusal is dressed exactly like the kernel\'s unknown tool', () => {
  assert.equal(unknownTool('x'), 'unknown tool "x"')
})

test('the guard is installed on the Host hook and answers in the denial shape', () => {
  const runtime = runtimeOf({ rows, allowed: ['bash'] })
  const guards = []
  const disposers = []
  const installer = {
    guard: (fn) => {
      guards.push(fn)
      const dispose = () => {}
      disposers.push(dispose)
      return dispose
    },
  }
  const dispose = installEnforce({ tools: installer, runtime })
  assert.equal(guards.length, 1)
  assert.equal(dispose, disposers[0])
  assert.deepEqual(guards[0]({ name: 'mps_now', agent: { id: 's1' } }), { reason: unknownTool('mps_now') })
  assert.equal(guards[0]({ name: 'bash', agent: { id: 's1' } }), undefined)
})

test('a Host without tools.guard says so and installs nothing', () => {
  const warned = []
  const dispose = installEnforce({ tools: {}, runtime: runtimeOf({ rows, allowed: [] }), warn: (m) => warned.push(m) })
  assert.equal(dispose, undefined)
  assert.equal(warned.length, 1)
  assert.match(warned[0], /tools\.guard/)
})

test('an unreadable sheet allows the call instead of taking it down', () => {
  const guards = []
  installEnforce({
    tools: { guard: (fn) => guards.push(fn) },
    runtime: {
      positionOf: () => {
        throw new Error('sheet unreadable')
      },
      states: new Map(),
    },
    warn: () => {},
  })
  // `denialFor` answers "not this card's business" when it cannot read the
  // sheet, so the guard returns undefined rather than throwing into dispatch.
  assert.equal(guards[0]({ name: 'mps_now', agent: { id: 's1' } }), undefined)
})
