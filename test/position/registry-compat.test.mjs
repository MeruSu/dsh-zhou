import test from 'node:test'
import assert from 'node:assert/strict'
import { installPositionRegistryCompat, withRawTools } from '../../lib/position/registry-compat.js'
import { PositionRuntime } from '../../lib/position/runtime.js'

test('registry-compat hides non-visible schemas from getAll() while allowing direct execute() without open, and only restricts disabled', () => {
  const allDefs = [
    { name: 'present', description: 'host' },
    { name: 't_base', description: 'resident' },
    { name: 't_group', description: 'in baseGroups' },
    { name: 't_more', description: 'in more' },
    { name: 't_disabled', description: 'truly disabled' },
  ]

  class FakeToolsService {
    getAll() {
      return allDefs
    }
    execute(input) {
      return {
        baseAllowed: input.toolStep.declares({ name: 't_base' }),
        groupAllowed: input.toolStep.declares({ name: 't_group' }),
        moreAllowed: input.toolStep.declares({ name: 't_more' }),
        disabledAllowed: input.toolStep.declares({ name: 't_disabled' }),
      }
    }
  }

  const tools = new FakeToolsService()
  const appliedRules = []
  const position = {
    id: 'p1',
    label: '测试卡',
    table: [
      { tool: 't_base', tier: 'base', group: '', groupDescription: '', description: '' },
      { tool: 't_group', tier: 'baseGroups', group: 'g1', groupDescription: '常用组', description: '' },
      { tool: 't_more', tier: 'more', group: 'g2', groupDescription: '不常用组', description: '' },
      { tool: 't_disabled', tier: 'disabled', group: '', groupDescription: '', description: '' },
    ],
  }

  const runtime = new PositionRuntime({
    readStore: () => ({
      positions: new Map([['p1', position]]),
      bindings: new Map([['s1', 'p1']]),
      groups: [],
    }),
  })

  const compat = installPositionRegistryCompat(tools, {
    declarationHidden: (scope) => runtime.declarationHidden(scope),
    dispatchAllowed: (agent, name) => runtime.dispatchAllowed(agent, name),
  })
  assert.equal(compat.active, true)

  const agent = { id: 's1' }
  const res = runtime.install(agent, {
    compatActive: true,
    schemasOf: () => withRawTools(() => tools.getAll(agent)),
    registrySchemas: () => withRawTools(() => tools.getAll()),
    restrict: () => (rule) => {
      appliedRules.push(rule)
      return () => {}
    },
    section: () => () => {},
    sections: () => [],
  })

  assert.equal(res.ok, true)

  // 1. tools.restrict() ONLY denies `disabled`, NOT baseGroups/more!
  assert.deepEqual(appliedRules, [{ deny: ['t_disabled'] }])

  // 2. getAll(agent) hides t_group, t_more, and t_disabled from prompt schemas!
  const visibleNames = tools.getAll(agent).map((d) => d.name)
  assert.deepEqual(visibleNames, ['present', 't_base'])

  // 3. withRawTools() still sees the full registry
  assert.equal(withRawTools(() => tools.getAll(agent)).length, 5)

  // 4. execute() allows direct call to t_group & t_more WITHOUT open, while blocking t_disabled!
  const execOutcome = tools.execute({
    toolStep: {
      agent,
      declarations: [{ name: 'present' }, { name: 't_base' }],
      declares: (def) => def.name === 'present' || def.name === 't_base',
    },
  })
  assert.deepEqual(execOutcome, {
    baseAllowed: true,
    groupAllowed: true,
    moreAllowed: true,
    disabledAllowed: false,
  })

  compat.dispose()
})
