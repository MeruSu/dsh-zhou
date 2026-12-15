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
      // 0.3.0-rc.2: `schemas()` / `definitions()` are gone; `getAll(scope?)` is
      // the only registry reader left. The fixture models the kernel it runs on.
      getAll: () => SCHEMAS,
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
    getAll: () => SCHEMAS,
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
    assert.deepEqual(entry.options, {}, `3.34.9: ${entry.definition.name} is visible everywhere — no when gate`)
  }
})

test('root is offered to every Session, not just the leader card', () => {
  const host = fakeHost({ bindings: { s1: 'wisteria', s2: 'prunus' } })
  withHome(host.dir, () => apply(host.ctx))
  const root = host.registrations.find((entry) => entry.definition.name === 'mps_tool_root')

  assert.deepEqual(root.options, {}, 'no gate is installed at registration time')
  assert.equal(typeof root.definition.execute, 'function', 'and it stays an ordinary tool')
  rmSync(host.dir, { recursive: true, force: true })
})

test('the session preset plays no part in whether root is offered', () => {
  const host = fakeHost()
  withHome(host.dir, () => apply(host.ctx))
  const root = host.registrations.find((entry) => entry.definition.name === 'mps_tool_root')

  host.ctx.emit('agent/created', { agent: fakeAgent('s9', { preset: 'wisteria' }) })
  host.ctx.emit('agent/created', { agent: fakeAgent('s10', { preset: 'orchid' }) })

  assert.equal(root.options.when, undefined, 'an orchid session sees root exactly like a wisteria one did')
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
  // 可调集合现在 = 所有非 disabled 的工具（2026-12-15 定档），所以白名单不再是
  // 只剩 base 一行；这里断言的是「装了一次、且 base 在里面」。
  assert.ok(agent.ctx.get('tools').rules[0].allow.includes('bash'), 'base stays allowed')
  rmSync(host.dir, { recursive: true, force: true })
})

test('0.3.0-rc.2: the registry is read through getAll(), so name checks still work', async () => {
  // `schemas()` and `definitions()` are gone from the kernel; only `getAll(scope?)`
  // is left. Reading through it is what keeps `mps_tool_root` able to tell a
  // registered name from an invented one — with no reader it can only warn and
  // wave the name through.
  const host = fakeHost({
    bindings: { s1: 'prunus' },
    positions: { prunus: { id: 'prunus', label: 'Prunus 开发', surface: 'plain', table: [{ tool: 'bash', tier: 'base' }] } },
  })
  let seenScope = 'unset'
  host.services.tools.getAll = (scope) => {
    seenScope = scope
    return [{ name: 'bash', plugin: 'tool-bash' }, { toolName: 'grep', plugin: 'tool-fs-search' }]
  }
  delete host.services.tools.schemas
  withHome(host.dir, () => apply(host.ctx))

  const root = host.registrations.find((entry) => entry.definition.name === 'mps_tool_root')
  const value = await root.definition.execute(
    { mode: 'row', rows: [{ tool: 'teleport', tier: '常驻' }] },
    { agent: { id: 's1' } },
  )
  assert.equal(value.ok, false, 'an unregistered name must still be refused')
  assert.match(value.errors.join('\n'), /不在当前工具清单里：teleport/)
  assert.equal(seenScope, undefined, 'the root service is asked without a scope')
  rmSync(host.dir, { recursive: true, force: true })
})
