/**
 * The runtime's one hard promise: what the model can call is recomputed, and a
 * load/unload really changes it *before the next step*.
 *
 * There is no Host process here — `restrict` is a stub that records the filter,
 * exactly the shape `tools.restrict` has in a real Agent scope: `{allow}` is a
 * whitelist, restrictions intersect, and an empty filter fails.
 *
 * The position carries a sheet (`table`) and the store hands the runtime no
 * group library at all: every group name the runtime knows comes from the sheet.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { PositionRuntime } from '../../lib/position/runtime.js'
import { makeRow } from '../../lib/position/table.js'

const table = () => [
  makeRow({ tool: 'bash', tier: 'base' }),
  makeRow({ tool: 'mcp__mem__recall', group: 'g-mem', groupDescription: '记忆', tier: 'baseGroups' }),
  makeRow({ tool: 'mcp__off__quiet', tier: 'disabled' }),
]

const fakeStore = ({ surface = 'plain', bindings = new Map([['s1', 'p1']]) } = {}) => {
  const position = {
    id: 'p1',
    label: '冬官',
    surface,
    preset: 'prunus',
    presetTools: 'ignore',
    persona: null,
    table: table(),
  }
  // The Temp card is always there: it is what an unbound session runs as, and
  // its empty sheet on a `plain` surface means "no narrowing".
  const temp = { id: 'temp', label: 'Temp 临时', builtin: true, surface: 'plain', preset: null, presetTools: 'ignore', persona: null, table: [] }
  // `groups: []` on purpose: the sheet is the only group source left.
  return { positions: new Map([['p1', position], ['temp', temp]]), bindings, groups: [] }
}

const SCHEMAS = [{ name: 'bash' }, { name: 'mcp__mem__recall' }, { name: 'mcp__off__quiet' }, { name: 'mcp__other__thing' }]

/** An Agent whose `ctx` answers `tools` and `systemPrompt` the way a real one does. */
function fakeAgent(id, { onRegister } = {}) {
  const scope = {
    restrictRules: [],
    registered: [],
    tools: {
      register: (definition) => {
        scope.registered.push(definition.name)
        onRegister?.(definition)
        return () => {}
      },
      restrict: (rule) => {
        scope.restrictRules.push(rule)
        return () => {}
      },
      // A real `schemas()` lists what the scope has registered, the two
      // management tools included.
      schemas: () => [...SCHEMAS, ...scope.registered.map((name) => ({ name }))],
    },
    systemPrompt: { section: () => () => {} },
  }
  return { id, ctx: { get: (name) => scope[name], scope } }
}

const deps = (agent) => ({
  schemasOf: () => agent.ctx.get('tools').schemas(),
  restrict: () => targetRestrict(agent),
  section: (target) => target.ctx.get('systemPrompt').section({}),
  sections: () => [],
})

/** `restrict` is scope-local; every call appends a rule, the latest wins. */
let targetRestrict = (agent) => (rule) => agent.ctx.get('tools').restrict(rule)

/** The latest filter is a whitelist unless it is the `deny` fallback. */
const lastAllow = (agent) => {
  const rule = agent.ctx.scope.restrictRules.at(-1)
  assert.deepEqual(Object.keys(rule), ['allow'], 'a non-empty surface is expressed as allow')
  return rule.allow
}

/** What the dispatch gate will let through — the set `enforce.js` reads. */
const callable = (runtime, id = 's1') => runtime.states.get(id)?.allowed ?? new Set()

test('install mounts the sections; group members stay out of the prompt until opened', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ surface: 'meru-enhanced' }) })
  const result = runtime.install(agent, deps(agent))

  assert.equal(result.ok, true)
  const allow = lastAllow(agent)
  assert.ok(!allow.includes('mcp__off__quiet'), 'disabled is not allowed')
  assert.ok(allow.includes('mcp__other__thing'), 'unfiled is baseline in meru-enhanced')
  // 2026-12-15 用户口径：组在 prompt 里只该是一行描述，组内 schema 打开才注入。
  assert.ok(!allow.includes('mcp__mem__recall'), 'a group member is not in the prompt before its group opens')
  assert.ok(allow.includes('bash'), 'base stays visible')
  // 但「看不见」不等于「调不了」：调用由 enforce.js 读 `state.allowed` 决定。
  assert.ok(callable(runtime).has('mcp__mem__recall'), 'and it is still callable without opening')
  assert.ok(!callable(runtime).has('mcp__off__quiet'), 'disabled stays uncallable')
  // The management tools are global now, so nothing is registered per Agent —
  // `install` only mounts sections and installs the filter.
  assert.deepEqual(agent.ctx.scope.registered, [], 'no per-Agent registration')
})

test('opening a group is what puts its schemas in the prompt', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))

  const loaded = runtime.applyLoad(agent, { action: 'load', group: 'g-mem' }, deps(agent))
  assert.equal(loaded.ok, true)
  assert.equal(loaded.changed, true)
  assert.deepEqual(loaded.unknown, [], 'the group name is the one the sheet uses')
  assert.deepEqual(loaded.loaded.groups, ['g-mem'])

  const allow = lastAllow(agent)
  assert.ok(allow.includes('mcp__mem__recall'), 'the opened group is now in the prompt')
  assert.ok(!allow.includes('mcp__other__thing'), 'a plain card still keeps unfiled tools out of the prompt')
  assert.ok(callable(runtime).has('mcp__other__thing'), 'though they were callable all along')
})

test('closing a group takes its schemas back out, and leaves it callable', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))
  runtime.applyLoad(agent, { action: 'load', group: 'g-mem' }, deps(agent))
  runtime.applyLoad(agent, { action: 'unload', group: 'g-mem' }, deps(agent))

  assert.ok(!lastAllow(agent).includes('mcp__mem__recall'), 'closing hides the schemas again')
  assert.ok(callable(runtime).has('mcp__mem__recall'), 'closing never makes a tool uncallable')
})

test('banning a group takes its tools out of the visible set on the next refresh', () => {
  const agent = fakeAgent('s1')
  const store = fakeStore()
  const runtime = new PositionRuntime({ readStore: () => store })
  runtime.install(agent, deps(agent))
  runtime.applyLoad(agent, { action: 'load', group: 'g-mem' }, deps(agent))
  assert.ok(lastAllow(agent).includes('mcp__mem__recall'), 'open and visible before the ban')

  // `mps_tool_ban` = every row of that group moves to `disabled`, remembering
  // where it came from so a second call can put it back.
  const position = store.positions.get('p1')
  position.table = position.table.map((row) =>
    row.group === 'g-mem' ? { ...row, tier: 'disabled', restoreTier: 'baseGroups' } : row,
  )
  const refreshed = runtime.refresh(agent, deps(agent))

  assert.equal(refreshed.ok, true)
  assert.ok(!lastAllow(agent).includes('mcp__mem__recall'), 'a banned group is not visible even though it was opened')
  assert.ok(!callable(runtime).has('mcp__mem__recall'), 'and it cannot be called either')
  assert.deepEqual(runtime.snapshot('s1').entries.map((entry) => entry.id), [], 'and it is gone from the catalog')
})

test('meru-enhanced admits unfiled tools but still hides disabled ones', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ surface: 'meru-enhanced' }) })
  runtime.install(agent, deps(agent))

  const allow = lastAllow(agent)
  assert.ok(allow.includes('mcp__other__thing'), 'baseline is visible')
  assert.ok(!allow.includes('mcp__off__quiet'), 'disabled still wins')
  assert.ok(!allow.includes('mcp__mem__recall'), 'group members are still behind their group line')
  assert.ok(callable(runtime).has('mcp__mem__recall'), 'and still callable without opening')
})

test('a tool the Host registers later is invisible until it is filed', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))
  // The whitelist was computed from the schemas that existed at install time.
  const allow = lastAllow(agent)
  assert.ok(!allow.includes('mcp__late__arrival'), 'a later registration is not in the allow list')
  assert.ok(!Object.hasOwn(agent.ctx.scope.restrictRules.at(-1), 'deny'), 'and the rule is a whitelist, not a deny list')
})

test('a surface that would be empty is expressed as deny, because an empty allow fails', () => {
  const agent = fakeAgent('s1')
  const onlyDisabled = [{ name: 'mcp__off__quiet' }]
  // The card itself must have nothing usable in it: since 3.36.3 the sheet's own
  // rows feed the classification, so a card carrying a `base` row would make
  // that row visible and the surface would no longer be empty.
  const store = fakeStore({ surface: 'meru-enhanced' })
  store.positions.get('p1').table = [makeRow({ tool: 'mcp__off__quiet', tier: 'disabled' })]
  const runtime = new PositionRuntime({ readStore: () => store })
  const localDeps = { ...deps(agent), schemasOf: () => onlyDisabled }
  runtime.install(agent, localDeps)

  const rule = agent.ctx.scope.restrictRules.at(-1)
  assert.deepEqual(rule, { deny: ['mcp__off__quiet'] }, 'nothing visible, so deny everything by name')
})

test('a session with no binding runs as the Temp card', () => {
  const agent = fakeAgent('lonely')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  const result = runtime.install(agent, deps(agent))

  const refreshed = runtime.refresh(agent, deps(agent))
  assert.equal(result.ok, true, 'an unbound session is governed, not skipped')
  assert.equal(refreshed.unrestricted, true, 'an empty sheet means "no narrowing"')
  assert.deepEqual(runtime.snapshot('lonely').position.id, 'temp')
  assert.equal(agent.ctx.scope.restrictRules.length, 0, 'no filter at all, because an empty allow would hide everything')
})

test('a bound position with an empty sheet narrows nothing', () => {
  // 验收第 6 条：表被清空、或某个职位的 `table` 是空数组时，结果必须是
  // 「全部可见」，不是「全不可见」。一张写坏的表不能把会话弄瞎。
  const agent = fakeAgent('s1')
  const store = fakeStore()
  store.positions.get('p1').table = []
  const runtime = new PositionRuntime({ readStore: () => store })
  runtime.install(agent, deps(agent))

  const refreshed = runtime.refresh(agent, deps(agent))
  assert.equal(refreshed.unrestricted, true, 'an empty sheet means no narrowing')
  assert.equal(agent.ctx.scope.restrictRules.length, 0, 'no filter is installed at all')
})

test('uninstall drops the filter and the bookkeeping', () => {
  const agent = fakeAgent('s1')
  let disposed = 0
  agent.ctx.get('tools').restrict = () => () => {
    disposed += 1
  }
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ surface: 'meru-enhanced' }) })
  runtime.install(agent, deps(agent))
  runtime.uninstall(agent)

  assert.equal(runtime.states.has('s1'), false)
  assert.equal(runtime.agents.has('s1'), false, 'the Agent reference is dropped too')
  assert.equal(disposed, 1, 'the restriction is lifted exactly once')
})

test('compaction forgets what was opened', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))
  runtime.applyLoad(agent, { action: 'load', group: 'g-mem' }, deps(agent))
  runtime.forgetLoaded(agent, deps(agent))

  assert.equal(runtime.snapshot('s1').entries.length, 1, 'the catalog comes back')
  assert.ok(!lastAllow(agent).includes('mcp__mem__recall'), 'compaction drops the opened group from the prompt too')
  // 可调性不随开关变：压缩只清目录，工具本身仍然可调（只拦 disabled）。
  assert.ok(callable(runtime).has('mcp__mem__recall'), 'compaction resets the catalog, not the gate')
})

test('a plain position registers nothing per Agent but still narrows', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))

  assert.deepEqual(agent.ctx.scope.registered, [], 'global registration leaves the Agent scope empty')
  assert.ok(!lastAllow(agent).includes('mcp__other__thing'), 'unfiled tools have no group line, so they stay out')
  assert.ok(callable(runtime).has('mcp__other__thing'), 'apart from the prompt, but callable')
})

test('mps_tool_root is offered to every Session since 3.34.9', () => {
  const bound = new Map([['s1', 'wisteria'], ['s2', 'prunus']])
  const store = fakeStore({ bindings: bound })
  store.positions.set('wisteria', { ...store.positions.get('p1'), id: 'wisteria', label: 'Wisteria 主脑' })
  store.positions.set('prunus', { ...store.positions.get('p1'), id: 'prunus', label: 'Prunus 开发' })
  const runtime = new PositionRuntime({ readStore: () => store })

  assert.equal(runtime.seesToolRoot('s1'), true, 'a bound leader card sees it')
  assert.equal(runtime.seesToolRoot('s2'), true, 'a bound non-leader card sees it too — the tool is no longer gated')
  assert.equal(runtime.seesToolRoot('unbound'), true, 'unbound sees it as well; nobody has to bind a card first')
})

test('an unbound session no longer needs the wisteria preset to see root', () => {
  const agent = fakeAgent('s3')
  agent.ctx.get = (name) =>
    name === 'agentPresets' ? { composedPreset: () => 'wisteria' } : { tools: { schemas: () => [], restrict: () => () => {} }, systemPrompt: { section: () => () => {} } }
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ bindings: new Map() }) })
  runtime.install(agent, deps(agent))

  assert.equal(runtime.seesToolRoot('s3'), true, 'the preset played no part in this')
})

test('a registry change only marks the set stale — nothing recomputes until the step', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))
  const before = agent.ctx.scope.restrictRules.length

  runtime.markDirty()
  assert.equal(agent.ctx.scope.restrictRules.length, before, 'marking dirty touches no filter')
  assert.equal(runtime.dirty, true, 'the change is remembered')

  const result = runtime.flush([agent], (target) => deps(target))
  assert.equal(result.flushed, 1, 'the pending change is applied once')
  assert.equal(runtime.dirty, false, 'the flush clears the flag')
  assert.equal(agent.ctx.scope.restrictRules.length, before + 1, 'exactly one recomputation')
})

test('a second flush with nothing pending does no work', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))
  runtime.markDirty()
  runtime.flush([agent], (target) => deps(target))

  const after = agent.ctx.scope.restrictRules.length
  assert.deepEqual(runtime.flush([agent], (target) => deps(target)), { flushed: 0 })
  assert.equal(agent.ctx.scope.restrictRules.length, after, 'a quiet registry costs nothing')
})

test('a change caused by our own restrict does not schedule another flush', () => {
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  const original = targetRestrict
  // Every `restrict` fires `tools/change` in the Host; the listener marks dirty.
  // While a refresh is in flight that mark must be ignored, or the flush would
  // re-schedule itself forever.
  targetRestrict = (target) => (rule) => {
    runtime.markDirty()
    return target.ctx.get('tools').restrict(rule)
  }
  try {
    runtime.install(agent, deps(agent))
    runtime.markDirty()
    runtime.flush([agent], (target) => deps(target))
    assert.equal(runtime.dirty, false, 'a restrict made while refreshing is not a new change')
  } finally {
    targetRestrict = original
  }
})

// A subagent is created without a binding of its own. Rather than dropping it to
// Temp — which on a plain surface narrows nothing — it runs as the card of the
// Session that spawned it, found by walking the roster's author chain.
test('a subagent inherits the card of the session that spawned it', () => {
  const chain = new Map([['child', 's1']])
  const runtime = new PositionRuntime({ readStore: () => fakeStore(), parentOf: (id) => chain.get(id) ?? '' })

  assert.equal(runtime.positionOf('child').id, 'p1', 'the bound ancestor decides, not Temp')
  assert.equal(runtime.positionOf('s1').id, 'p1', 'and the bound session itself is unchanged')
})

test('inheritance walks more than one level', () => {
  const chain = new Map([['leaf', 'middle'], ['middle', 's1'], ['s1', '']])
  const runtime = new PositionRuntime({ readStore: () => fakeStore(), parentOf: (id) => chain.get(id) ?? '' })

  assert.equal(runtime.positionOf('leaf').id, 'p1')
})

test('a chain with no bound ancestor still lands on Temp', () => {
  const chain = new Map([['a', 'b'], ['b', 'c'], ['c', '']])
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ bindings: new Map() }), parentOf: (id) => chain.get(id) ?? '' })

  assert.equal(runtime.positionOf('a').id, 'temp')
})

test('a cyclic roster terminates instead of hanging the step', () => {
  const chain = new Map([['x', 'y'], ['y', 'x']])
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ bindings: new Map() }), parentOf: (id) => chain.get(id) ?? '' })

  assert.equal(runtime.positionOf('x').id, 'temp')
})

// 3.36.1 shipped a shrinking universe: `#refresh` classified the Agent's own
// view, and that view is already filtered by the rule the previous refresh
// installed, so every recompute read a smaller world than the one before it. A
// live session lost 150 of its 190 rows within one restart. The universe has to
// come from the registry, which our own restriction cannot narrow.
test('a narrowing Agent view does not shrink the allowed set', () => {
  const agent = fakeAgent('s1')
  // A real scope stops reporting a name once this scope's latest `allow` hides
  // it, which is exactly what made the old code feed on its own output.
  agent.ctx.scope.tools.schemas = () => {
    const rule = agent.ctx.scope.restrictRules.at(-1)
    if (!rule || !Array.isArray(rule.allow)) return SCHEMAS
    return SCHEMAS.filter((entry) => rule.allow.includes(entry.name))
  }
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ surface: 'meru-enhanced' }) })
  const withRegistry = () => ({ ...deps(agent), registrySchemas: () => SCHEMAS })

  runtime.install(agent, withRegistry())
  const first = [...lastAllow(agent)]

  runtime.markDirty()
  runtime.flush([agent], () => withRegistry())
  const second = [...lastAllow(agent)]

  assert.deepEqual(second, first, 'a second refresh sees the same world, not a smaller one')
  assert.ok(second.includes('bash'), 'the base tool survives the refresh')
  assert.ok(second.includes('mcp__other__thing'), 'and so does an unfiled one')
})

test('the callable set is kept for the dispatch gate, and an open only changes the prompt', () => {
  // 3.37.0: `restrict` only hides; the gate at dispatch reads `state.allowed`.
  // If this set is not maintained the gate silently allows everything, which is
  // exactly the bug it exists to fix — so the bookkeeping is pinned here, next
  // to the restriction it must always equal.
  const agent = fakeAgent('s1')
  const runtime = new PositionRuntime({ readStore: () => fakeStore() })
  runtime.install(agent, deps(agent))
  assert.ok(!runtime.states.get('s1').allowed.has('mcp__off__quiet'))
  assert.ok(runtime.states.get('s1').allowed.has('mcp__mem__recall'), 'callable without opening')
  const before = [...runtime.states.get('s1').allowed].sort()
  assert.ok(!lastAllow(agent).includes('mcp__mem__recall'), 'but not yet in the prompt')

  runtime.applyLoad(agent, { action: 'load', group: 'g-mem' }, deps(agent))
  const after = runtime.states.get('s1').allowed
  assert.ok(after.has('mcp__mem__recall'), 'the opened group is callable')
  assert.deepEqual([...after].sort(), before, 'opening changes the prompt, not the callable set')
  assert.ok(lastAllow(agent).includes('mcp__mem__recall'), 'the opened group joined the prompt')
})

test('a card with no sheet leaves the gate silent', () => {
  const agent = fakeAgent('s-unbound')
  const runtime = new PositionRuntime({ readStore: () => fakeStore({ bindings: new Map() }) })
  runtime.install(agent, deps(agent))
  assert.equal(runtime.states.get('s-unbound').allowed, undefined)
})
