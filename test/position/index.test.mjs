/**
 * Wiring: the four management tools are registered once, globally, and the one
 * that rewrites a card (`mps_tool_root`) is offered only to the leader card.
 *
 * "Offered only" is a `when` gate, so for everyone else the tool is *absent*,
 * not present-and-refusing. The gate reads the bound card first and falls back
 * to the session's preset, because a session may be bound to `prunus` while its
 * preset still says `wisteria` — the card is the identity that wins.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../../lib/position/index.js'

const SCHEMAS = [{ name: 'bash' }, { name: 'mcp__off__quiet' }]

/** A plugin-level ctx: services by name, events collected, effects run at once. */
function fakeHost({ agents = [], bindings = {}, positions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'position-index-'))
  mkdirSync(join(dir, 'dsh-zhou', 'position'), { recursive: true })
  writeFileSync(join(dir, 'dsh-zhou', 'position', 'positions.json'), JSON.stringify({ positions }))
  writeFileSync(join(dir, 'dsh-zhou', 'position', 'bindings.json'), JSON.stringify({ bindings }))

  const registrations = []
  const handlers = new Map()
  const warnings = []
  const services = {
    tools: {
      register: (definition, options) => {
        registrations.push({ definition, options })
        return () => {}
      },
      schemas: () => SCHEMAS,
    },
    systemPrompt: { section: () => () => {} },
    agents: { list: () => agents },
  }
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    get: (name) => services[name],
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
    effect: (fn) => {
      fn()
    },
    emit: (event, payload) => {
      for (const handler of handlers.get(event) ?? []) handler(payload)
    },
  }
  return { ctx, dir, registrations, warnings, services }
}

function fakeAgent(id, { preset } = {}) {
  const rules = []
  const tools = {
    schemas: () => SCHEMAS,
    rules,
    restrict: (rule) => {
      rules.push(rule)
      return () => {}
    },
  }
  const scope = {
    tools,
    systemPrompt: { section: () => () => {} },
    agentPresets: { composedPreset: () => preset },
  }
  return { id, ctx: { get: (name) => scope[name] } }
}

const withHome = (dir, fn) => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

const namesOf = (registrations) => registrations.map((entry) => entry.definition.name).sort()

test('the four tools are registered globally and only root carries a gate', () => {
  const host = fakeHost()
  withHome(host.dir, () => apply(host.ctx))
  rmSync(host.dir, { recursive: true, force: true })

  assert.deepEqual(namesOf(host.registrations).sort(), ['mps_pos_list', 'mps_tool_list', 'mps_tool_root', 'mps_tool_stats'])
  for (const entry of host.registrations) {
    if (entry.definition.name === 'mps_tool_root') assert.equal(typeof entry.options.when, 'function')
    else assert.deepEqual(entry.options, {}, 'the other three are visible everywhere')
  }
})

test('root is offered on the leader card, absent on any other binding', () => {
  const host = fakeHost({ bindings: { s1: 'wisteria', s2: 'prunus' } })
  withHome(host.dir, () => apply(host.ctx))
  const gate = host.registrations.find((entry) => entry.definition.name === 'mps_tool_root').options.when

  assert.equal(gate({ agent: { id: 's1' } }), true, 'the leader card sees it')
  assert.equal(gate({ agent: { id: 's2' } }), false, 'a bound non-leader card does not')
  assert.equal(gate({ agent: { id: 'nobody' } }), false, 'unbound runs as Temp, which is not the leader card')
  rmSync(host.dir, { recursive: true, force: true })
})

test('with no binding the session preset decides — the card is checked first', () => {
  const host = fakeHost()
  withHome(host.dir, () => apply(host.ctx))
  const gate = host.registrations.find((entry) => entry.definition.name === 'mps_tool_root').options.when
  host.services.agents.list = () => []

  host.ctx.emit('agent/created', { agent: fakeAgent('s9', { preset: 'wisteria' }) })
  assert.equal(gate({ agent: { id: 's9' } }), true, 'an unbound session whose preset is wisteria sees it')

  host.ctx.emit('agent/created', { agent: fakeAgent('s10', { preset: 'orchid' }) })
  assert.equal(gate({ agent: { id: 's10' } }), false)
  rmSync(host.dir, { recursive: true, force: true })
})

test('one Agent is narrowed once, and a repeated event does not re-narrow it', () => {
  const host = fakeHost({
    bindings: { s1: 'prunus' },
    positions: { prunus: { id: 'prunus', label: 'Prunus 开发', surface: 'plain', table: [{ tool: 'bash', tier: 'base' }] } },
  })
  withHome(host.dir, () => apply(host.ctx))
  const agent = fakeAgent('s1')

  host.ctx.emit('agent/created', { agent })
  host.ctx.emit('agent/created', { agent })

  assert.equal(agent.ctx.get('tools').rules.length, 1, 'cold start installs exactly one restriction')
  assert.deepEqual(agent.ctx.get('tools').rules[0], { allow: ['bash'] })
  rmSync(host.dir, { recursive: true, force: true })
})
