/**
 * 子会话继承父会话的职位（3.35.1）。
 *
 * 用户的话是一句：「dsh-zhou 子智能体应该继承父智能体的职业」。这一层的约定其实
 * 全在「什么时候不做」，所以下面测的大多是否决：
 *
 * - 父没绑 → 不动手（运行时的父链回退仍然生效，见 `./runtime.js` 的 `positionOf`）；
 * - 子已经绑了 → 绝不覆盖，人的选择优先；
 * - 父的卡被手删了 / 座位占满 → 只 warn，不绑，不影响会话创建；
 * - 继承成功 → 走的是和胶囊同一套副作用：父是 Temp，子也进待清理表。
 *
 * 最后两条测的是挂载点：`session/created` 带着账本头（`parentSession`），
 * `agent/created` 走 roster 的 `createdBy`（`mps_new` 造出来的会话只有这条线索）。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readPending } from '../../lib/chief/temp-pending.js'
import { inheritPosition } from '../../lib/position/inherit.js'
import { apply } from '../../lib/position/index.js'
import { POSITION_TEMP_REASON, syncPositionTemp } from '../../lib/position/temp-sync.js'

/** positions / bindings on disk, read and written the way the plugin does it. */
function workspace({ positions = {}, bindings = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-inherit-ws-'))
  writeFileSync(join(dir, 'positions.json'), JSON.stringify({ version: 1, positions }))
  writeFileSync(join(dir, 'bindings.json'), JSON.stringify({ version: 1, bindings }))
  const bindingsFile = join(dir, 'bindings.json')
  const readStore = () => ({
    positions: JSON.parse(readFileSync(join(dir, 'positions.json'), 'utf8')).positions,
    bindings: JSON.parse(readFileSync(bindingsFile, 'utf8')).bindings,
    groups: [],
    problems: [],
  })
  return {
    dir,
    readStore,
    saveBindings: (state) => writeFileSync(bindingsFile, JSON.stringify({ version: 1, bindings: state.bindings })),
    raw: () => JSON.parse(readFileSync(bindingsFile, 'utf8')).bindings,
    text: () => readFileSync(bindingsFile, 'utf8'),
    close: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const inherit = (ws, extra) => inheritPosition({ readStore: ws.readStore, saveBindings: ws.saveBindings, ...extra })

/** A plugin-level ctx: services by name, events collected, effects run at once. */
function fakeHost({ agents = [], bindings = {}, positions = {}, roster = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-inherit-'))
  mkdirSync(join(dir, 'dsh-zhou', 'position'), { recursive: true })
  mkdirSync(join(dir, 'storages'), { recursive: true })
  writeFileSync(join(dir, 'dsh-zhou', 'position', 'positions.json'), JSON.stringify({ positions }))
  writeFileSync(join(dir, 'dsh-zhou', 'position', 'bindings.json'), JSON.stringify({ bindings }))
  if (roster !== null) writeFileSync(join(dir, 'storages', 'agent-roster.json'), JSON.stringify(roster))

  const handlers = new Map()
  const warnings = []
  const services = {
    // `guard` is part of the Host's tools service since 3.37.0's gate depends on
    // it; a fixture without it models a kernel that predates the hook, and the
    // plugin would (rightly) warn about the missing enforcement.
    tools: { register: () => () => {}, getAll: () => [], guard: () => () => {} },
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
    emit: (event, payload, ...rest) => {
      for (const handler of handlers.get(event) ?? []) handler(payload, ...rest)
    },
  }
  const bindingsFile = join(dir, 'dsh-zhou', 'position', 'bindings.json')
  return {
    ctx,
    dir,
    warnings,
    services,
    bindings: () => JSON.parse(readFileSync(bindingsFile, 'utf8')).bindings,
    pendingFile: join(dir, 'storages', 'temp-pending.json'),
    close: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function fakeAgent(id) {
  const tools = { getAll: () => [], restrict: () => () => {} }
  const scope = { tools, systemPrompt: { section: () => () => {} }, agentPresets: { composedPreset: () => 'standard' } }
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

const pendingIds = async (file) => (await readPending(file)).entries.map((entry) => entry.sessionId).sort()

/** The Temp side effect is a promise off the synchronous path; give it a moment. */
async function pendingIdsSoon(file, expected) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ids = await pendingIds(file)
    if (ids.join(',') === [...expected].sort().join(',')) return ids
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return pendingIds(file)
}

const SEED = { temp: { name: 'Temp 临时' }, lead: { name: '主脑' } }

test('继承成功：子会话拿到父会话的卡，回执里带一条绑定边', () => {
  const ws = workspace({ positions: SEED, bindings: { parent: 'lead' } })
  try {
    const result = inherit(ws, { sessionId: 'child', parentSession: 'parent' })
    assert.equal(result.inherited, true)
    assert.equal(result.reason, 'inherited')
    assert.equal(result.positionId, 'lead')
    // 和胶囊绑定同源：边来自 `bindingChanges(bindOf(...), sessionId)`。
    assert.deepEqual(result.changes, [{ sessionId: 'child', previous: null, current: 'lead' }])
    assert.deepEqual(ws.raw(), { parent: 'lead', child: 'lead' })
  } finally { ws.close() }
})

test('父未绑：一个字都不写，子会话仍然未绑（运行时的父链回退另算）', () => {
  const ws = workspace({ positions: SEED, bindings: { other: 'lead' } })
  try {
    const before = ws.text()
    const result = inherit(ws, { sessionId: 'child', parentSession: 'parent' })
    assert.equal(result.inherited, false)
    assert.equal(result.reason, 'parent-unbound')
    assert.equal(ws.text(), before)
  } finally { ws.close() }
})

test('子已绑：不覆盖 —— 人的选择比继承优先', () => {
  const ws = workspace({ positions: SEED, bindings: { parent: 'lead', child: 'temp' } })
  try {
    const before = ws.text()
    const result = inherit(ws, { sessionId: 'child', parentSession: 'parent' })
    assert.equal(result.inherited, false)
    assert.equal(result.reason, 'already-bound')
    assert.equal(result.positionId, 'temp')
    assert.equal(ws.text(), before)
    assert.deepEqual(ws.raw(), { parent: 'lead', child: 'temp' })
  } finally { ws.close() }
})

test('父的卡被手删了：只 warn，不绑，回执说得清是哪一种拒绝', () => {
  const ws = workspace({ positions: SEED, bindings: { parent: 'gone' } })
  try {
    const before = ws.text()
    const warnings = []
    const result = inherit(ws, { sessionId: 'child', parentSession: 'parent', warn: (message) => warnings.push(message) })
    assert.equal(result.inherited, false)
    assert.equal(result.reason, 'refused')
    assert.equal(result.code, 'E_POSITION_UNKNOWN')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /child ← parent/u)
    assert.match(warnings[0], /没有这个职位/u)
    assert.equal(ws.text(), before)
  } finally { ws.close() }
})

test('座位占满：只 warn，不绑 —— 也不去挤掉原来的会话', () => {
  const ws = workspace({ positions: SEED, bindings: { parent: 'lead', 's-old': 'lead' } })
  try {
    const before = ws.text()
    const warnings = []
    const result = inherit(ws, {
      sessionId: 'child',
      parentSession: 'parent',
      maxSessions: 1,
      warn: (message) => warnings.push(message),
    })
    assert.equal(result.inherited, false)
    assert.equal(result.code, 'E_POSITION_FULL')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /占满/u)
    assert.equal(ws.text(), before)
    assert.deepEqual(ws.raw(), { parent: 'lead', 's-old': 'lead' })
  } finally { ws.close() }
})

test('父是 Temp：子会话的绑定边也跨 Temp 边界，所以必须进待清理表', async () => {
  const ws = workspace({ positions: SEED, bindings: { parent: 'temp' } })
  const home = mkdtempSync(join(tmpdir(), 'dsh-position-inherit-home-'))
  try {
    const pending = join(home, 'storages', 'temp-pending.json')
    const result = inherit(ws, { sessionId: 'child', parentSession: 'parent' })
    assert.equal(result.inherited, true)
    // 同一条路：把边交给 `syncPositionTemp`，而不是自己往表里写。
    for (const change of result.changes) await syncPositionTemp(pending, change)
    assert.deepEqual(await pendingIds(pending), ['child'])
    const [row] = (await readPending(pending)).entries
    assert.equal(row.reason, POSITION_TEMP_REASON)
  } finally {
    ws.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('没有会话号 / 没有父 / 父就是自己：都不动手', () => {
  const ws = workspace({ positions: SEED, bindings: { parent: 'lead' } })
  try {
    assert.equal(inherit(ws, { parentSession: 'parent' }).reason, 'no-session')
    assert.equal(inherit(ws, { sessionId: 'child' }).reason, 'no-parent')
    assert.equal(inherit(ws, { sessionId: 'child', parentSession: '' }).reason, 'no-parent')
    assert.equal(inherit(ws, { sessionId: 'child', parentSession: '  ' }).reason, 'no-parent')
    // 自己当自己的父（手改过的账本）不会循环，也不会拿到任何东西。
    assert.equal(inherit(ws, { sessionId: 'child', parentSession: 'child' }).reason, 'no-parent')
    assert.deepEqual(ws.raw(), { parent: 'lead' })
  } finally { ws.close() }
})

test('session/created：账本头里的 parentSession 就够了，子会话立刻落绑定', async () => {
  const host = fakeHost({ positions: SEED, bindings: { parent: 'lead' } })
  try {
    withHome(host.dir, () => {
      apply(host.ctx)
      host.ctx.emit('session/created', { id: 'child', header: { parentSession: 'parent', origin: 'subagent' } })
    })
    assert.deepEqual(host.bindings(), { parent: 'lead', child: 'lead' })
    assert.deepEqual(host.warnings, [])
  } finally { host.close() }
})

test('session/created + 父是 Temp：子会话同时进清理表（复用同一条副作用）', async () => {
  const host = fakeHost({ positions: SEED, bindings: { parent: 'temp' } })
  try {
    withHome(host.dir, () => {
      apply(host.ctx)
      host.ctx.emit('session/created', { id: 'child', header: { parentSession: 'parent', origin: 'subagent' } })
    })
    assert.equal(host.bindings().child, 'temp')
    assert.deepEqual(await pendingIdsSoon(host.pendingFile, ['child']), ['child'])
    const [row] = (await readPending(host.pendingFile)).entries
    assert.equal(row.reason, POSITION_TEMP_REASON)
  } finally { host.close() }
})

test('agent/created：mps_new 造的会话头里没有父，靠 roster 的 createdBy 继承', async () => {
  const host = fakeHost({
    positions: SEED,
    bindings: { parent: 'lead' },
    agents: [fakeAgent('parent'), fakeAgent('child')],
    roster: { entries: { e1: { sessionId: 'parent' }, e2: { sessionId: 'child', createdBy: 'parent' } } },
  })
  try {
    withHome(host.dir, () => apply(host.ctx))
    assert.deepEqual(host.bindings(), { parent: 'lead', child: 'lead' })
    assert.deepEqual(host.warnings, [])
  } finally { host.close() }
})

test('agent/created：父的卡不存在时只 warn，会话照常装好（Temp），绑定一个字不写', async () => {
  const host = fakeHost({
    positions: SEED,
    bindings: { parent: 'gone' },
    agents: [fakeAgent('child')],
    roster: { entries: { e2: { sessionId: 'child', createdBy: 'parent' } } },
  })
  try {
    withHome(host.dir, () => apply(host.ctx))
    assert.deepEqual(host.bindings(), { parent: 'gone' })
    assert.equal(host.warnings.length, 1)
    assert.match(host.warnings[0], /没有这个职位/u)
  } finally { host.close() }
})

test('顶层会话（没有父、roster 里也没有）：继承不插手，也不写表', async () => {
  const host = fakeHost({ positions: SEED, bindings: {}, agents: [fakeAgent('solo')] })
  try {
    withHome(host.dir, () => {
      apply(host.ctx)
      host.ctx.emit('session/created', { id: 'solo', header: {} })
    })
    assert.deepEqual(host.bindings(), {})
    assert.deepEqual(await pendingIds(host.pendingFile), [])
    assert.deepEqual(host.warnings, [])
  } finally { host.close() }
})
