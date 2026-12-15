/**
 * The gate must follow the sheet, and the recomputation must be handed the live
 * Agent.
 *
 * 3.37.0 shipped two ways to leave the execution gate stale, both seen in one
 * Host: a card whose `ego_open` / `ego_eval` / `ego_tabs` answered `unknown
 * tool` no matter how often the group was opened or the row was rewritten to
 * `常驻` — until the Host restarted.
 *
 *   1. `mps_tool_list({open})` called `runtime.applyLoad` with a stand-in
 *      `{ id }` instead of the live Agent. `#refresh` asks `deps.schemasOf(agent)`
 *      for the Agent-scoped tool set, the stand-in cannot answer, the refresh
 *      bailed out with `no-tools-service`, and `state.loaded` moved while
 *      `state.allowed` — the set `enforce.js` actually gates on — did not.
 *   2. `mps_tool_root` rewrote `positions.json`, which changes no registry entry,
 *      so nothing marked the runtime dirty and the step-time `flush` never ran.
 *
 * Every case below drives the real `apply()` wiring (real runtime, real store,
 * real tools) against a fake Host, because the defect lived exactly in how those
 * two halves are handed to each other.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../../lib/position/index.js'
import { createTools } from '../../lib/position/tools.js'
import { PositionRuntime } from '../../lib/position/runtime.js'

/* ------------------------------------------------------------------ fixture */

const GROUP = 'global-ego-7'

/** The registry the fake Host reports: one host tool, one base tool, one group. */
const SCHEMAS = ['bash', 'ego_script', 'ego_open', 'ego_eval', 'ego_finish', 'ego_tabs']
  .map((name) => ({ name }))

const row = (tool, tier, group = '') => ({ tool, description: `${tool} 的描述`, group, groupDescription: '', tier })

/** The card from the report: `ego_script` base, the rest behind one group. */
const sheet = () => [
  row('bash', 'base'),
  row('ego_script', 'base'),
  row('ego_open', 'more', GROUP),
  row('ego_eval', 'more', GROUP),
  row('ego_finish', 'more', GROUP),
  row('ego_tabs', 'more', GROUP),
]

const card = (table = sheet()) => ({
  id: 'prunus',
  label: 'Prunus 开发',
  preset: 'prunus',
  surface: 'plain',
  persona: null,
  table,
  stats: { backfilledAt: null },
})

const positionPath = (home) => join(home, 'dsh-zhou', 'position', 'positions.json')

/** The rows of one card as `positions.json` currently holds them. */
const sheetOnDisk = (home, positionId = 'prunus') => {
  const doc = JSON.parse(readFileSync(positionPath(home), 'utf8'))
  return doc?.positions?.[positionId]?.table ?? []
}

/**
 * The group library (`groups.json`). A card's sheet names groups, but opening
 * one resolves the name against the library — the file a human's "which group
 * does this tool belong to" decision lives in.
 */
const library = () => [{
  id: GROUP,
  label: GROUP,
  // `GROUP_KINDS` is `identity | global | prefix | plugin`: a hand-declared
  // membership list is a `global` group, and the library's own member list is
  // what `syncGroups()` files the sheet's rows against.
  kind: 'global',
  members: ['ego_open', 'ego_eval', 'ego_finish', 'ego_tabs'],
  createdAt: '2026-12-01T00:00:00.000Z',
}]

/** A plugin-level ctx: services by name, events collected, effects run at once. */
function fakeHost({ bindings = { s1: 'prunus' }, positions = { prunus: card() } } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'position-gate-'))
  mkdirSync(join(home, 'dsh-zhou', 'position'), { recursive: true })
  writeFileSync(positionPath(home), JSON.stringify({ version: 1, positions }))
  writeFileSync(
    join(home, 'dsh-zhou', 'position', 'bindings.json'),
    JSON.stringify({ version: 1, bindings }),
  )
  writeFileSync(
    join(home, 'dsh-zhou', 'position', 'groups.json'),
    JSON.stringify({ groups: library() }),
  )

  const agents = []
  const registrations = []
  const handlers = new Map()
  const warnings = []
  const services = {
    // 0.3.0-rc.2: `getAll(scope?)` is the only registry reader left.
    tools: { register: (definition, options) => {
      registrations.push({ definition, options })
      return () => {}
    }, getAll: () => SCHEMAS },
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
    effect: (fn) => { fn() },
    // The pre-step listener takes `(payload, next)`, so this forwards every arg.
    emit: (event, ...args) => {
      for (const handler of handlers.get(event) ?? []) handler(...args)
    },
  }
  const toolNamed = (name) => registrations.find((entry) => entry.definition.name === name)?.definition
  return { home, ctx, agents, registrations, warnings, services, toolNamed }
}

const fakeAgent = (id, toolSchemas = SCHEMAS) => {
  const rules = []
  const tools = {
    getAll: () => toolSchemas,
    rules,
    restrict: (rule) => {
      rules.push(rule)
      return () => {}
    },
  }
  const scope = {
    tools,
    systemPrompt: { section: () => () => {} },
    agentPresets: { composedPreset: () => 'prunus' },
  }
  return { id, ctx: { get: (name) => scope[name] } }
}

/** The whitelist the last recomputation handed the Agent. */
const allowOf = (agent) => {
  const rules = agent.ctx.get('tools').rules
  const rule = rules[rules.length - 1]
  return Array.isArray(rule?.allow) ? rule.allow : []
}

/** Run `fn` with `DSH_HOME` pointing at the fixture; always restored. */
const withHome = async (home, fn) => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

const step = (host) => host.ctx.emit('agent/pre-step', { agent: { id: 's1' } }, () => {})

/* ---------------------------------------------------------- open a group */

test('开组把组成员放进 prompt：未开时只有那一行描述', async () => {
  const host = fakeHost()
  const agent = fakeAgent('s1')
  host.agents.push(agent)
  await withHome(host.home, async () => {
    apply(host.ctx)
    host.ctx.emit('agent/created', { agent })
    // 2026-12-15 用户口径：组在 prompt 里只是一行描述，open 才注入组内 schema。
    assert.ok(!allowOf(agent).includes('ego_open'), '开组前组内 schema 不在 prompt 里')

    const value = await host.toolNamed('mps_tool_list').execute({ open: GROUP }, { agent: { id: 's1' } })
    assert.equal(value.writing, true)
    step(host)

    const allow = allowOf(agent)
    for (const member of ['ego_open', 'ego_eval', 'ego_finish', 'ego_tabs']) {
      assert.ok(allow.includes(member), `${member} 开组后进入 prompt（实际：${allow.join(', ')}）`)
    }
  })
  rmSync(host.home, { recursive: true, force: true })
})

test('关组把组内 schema 移出 prompt', async () => {
  const host = fakeHost()
  const agent = fakeAgent('s1')
  host.agents.push(agent)
  await withHome(host.home, async () => {
    apply(host.ctx)
    host.ctx.emit('agent/created', { agent })
    await host.toolNamed('mps_tool_list').execute({ open: GROUP }, { agent: { id: 's1' } })
    step(host)
    assert.ok(allowOf(agent).includes('ego_open'), '前置：开组已把 schema 注入')

    await host.toolNamed('mps_tool_list').execute({ close: GROUP }, { agent: { id: 's1' } })
    step(host)
    assert.ok(!allowOf(agent).includes('ego_open'), '关组之后 schema 退出 prompt')
  })
  rmSync(host.home, { recursive: true, force: true })
})

/* ---------------------------------------------------------- change a tier */

test('mps_tool_root 把 more 改成 base：不用 open 也进 prompt', async () => {
  const host = fakeHost()
  const agent = fakeAgent('s1')
  host.agents.push(agent)
  await withHome(host.home, async () => {
    apply(host.ctx)
    host.ctx.emit('agent/created', { agent })
    assert.ok(!allowOf(agent).includes('ego_open'), '前置：more 组成员不在 prompt 里')

    const value = await host.toolNamed('mps_tool_root')
      .execute({ mode: 'row', rows: [{ tool: 'ego_open', tier: '常驻' }] }, { agent: { id: 's1' } })
    assert.equal(value.ok, true, value.summary)
    // The sheet really moved: the file on disk is the thing the reload reads.
    const written = sheetOnDisk(host.home).find((entry) => entry.tool === 'ego_open')
    assert.equal(written?.tier, 'base', '盘上确实写成了 base')
    step(host)

    assert.ok(
      allowOf(agent).includes('ego_open'),
      `改成常驻之后进 prompt（实际：${allowOf(agent).join(', ')}）`,
    )
  })
  rmSync(host.home, { recursive: true, force: true })
})

test('手写 positions.json 改成 disabled，下一次 pre-step 就把工具收回', async () => {
  const host = fakeHost()
  const agent = fakeAgent('s1')
  host.agents.push(agent)
  await withHome(host.home, async () => {
    apply(host.ctx)
    host.ctx.emit('agent/created', { agent })
    await host.toolNamed('mps_tool_list').execute({ open: GROUP }, { agent: { id: 's1' } })
    step(host)
    // 前提改成「已开组、schema 已注入」：收窄与否要看得见才谈得上收回。
    assert.ok(allowOf(agent).includes('ego_open'), '前置：开组后可见')

    // The documented escape hatch: a human edits the file, no tool runs, nothing
    // fires `tools/change`. Only the file's own mtime can say "the sheet moved".
    writeFileSync(positionPath(host.home), JSON.stringify({
      version: 1,
      positions: { prunus: card(sheet().map((entry) => (entry.tool === 'ego_open' ? { ...entry, tier: 'disabled' } : entry))) },
    }))
    step(host)

    assert.ok(!allowOf(agent).includes('ego_open'), '手改成 disabled 的必须在下一轮就被收回')
  })
  rmSync(host.home, { recursive: true, force: true })
})

/* ------------------------------------------------------- the fake-Agent path */

test('假 Agent 兜底：schemasOf 抛错时 applyLoad 报 ok:false，不崩', () => {
  const rules = []
  const runtime = new PositionRuntime({
    readStore: () => ({
      positions: new Map([['prunus', card()]]),
      bindings: new Map([['s1', 'prunus']]),
      groups: [],
    }),
  })
  const deps = {
    schemasOf: () => SCHEMAS,
    registrySchemas: () => SCHEMAS,
    sections: () => [],
    restrict: () => (rule) => {
      rules.push(rule)
      return () => {}
    },
  }
  const agent = { id: 's1', ctx: { get: () => undefined } }
  runtime.install(agent, deps)

  // The 3.37.0 shape: a bundle whose `schemasOf` cannot answer for the Agent it
  // was handed. It must come back as a refusal, not as a thrown step.
  const value = runtime.applyLoad({ id: 's1' }, { action: 'load', group: GROUP }, {
    ...deps,
    schemasOf: () => {
      throw new TypeError('deps.schemasOf is not a function')
    },
  })
  assert.equal(value.ok, false, '一次失败的刷新必须如实报 ok:false')
  assert.deepEqual(value.loaded.groups, [GROUP], '开闸本身已经记下，重算失败不影响这一步的记账')
})

test('假 Agent 兜底：ctx 拿不到 agents 时按 id 兜底，调用不抛', async () => {
  const calls = []
  const marks = []
  const tools = createTools({
    getContext: (sessionId) => ({
      sessionId,
      dir: '/nowhere',
      loadStore: () => ({
        positions: { prunus: card() },
        bindings: { [sessionId]: 'prunus' },
        groups: [],
      }),
      savePositions: () => {},
      saveBindings: () => {},
      runtime: {
        applyLoad: (...args) => { calls.push(args) },
        markDirty: () => { marks.push(sessionId) },
      },
      recent: {},
      // Deliberately no `agents` accessor: the fallback must stand in.
    }),
  })
  const open = tools.find((definition) => definition.name === 'mps_tool_list')
  const value = await open.execute({ open: GROUP }, { agent: { id: 's1' } })

  assert.equal(value.writing, true, value.summary)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][0], { id: 's1' }, '拿不到 Agent 时退回 id 形状，不要抛')
  assert.deepEqual(calls[0][1], { action: 'load', group: GROUP })
  assert.deepEqual(marks, ['s1'], '打开之后必须标脏，让下一次 pre-step 重算')
})
