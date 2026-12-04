/**
 * 2026-11-29 (lead 1d27105c23e5): the four `mps_new` defects from the real Host.
 *
 *   1. The output must carry `note` (the Host rejected the value with
 *      `missing required property "value.note"` because the success path
 *      returned no note).
 *   2. `cwd` must inherit the caller's working directory instead of falling to
 *      the Host process directory (`profiles\desktop`).
 *   3. 2.0.1: the plugin no longer writes any permission preset — the new
 *      Session keeps whatever the Host gives it (approval lives in the
 *      external `dsh-approval-router`, not here).
 *   4. Lineage: the roster row must carry `createdBy` / `parentSession` = caller.
 */
import assert from 'node:assert/strict'

import { openSession } from '../../lib/chief/handoff.js'

let passed = 0
const ok = (label) => { passed += 1; process.stdout.write(`  ok ${label}\n`) }

function makeCore(overrides = {}) {
  const calls = { created: [], appended: [], flushed: 0, roster: [], delivered: [] }
  const session = {
    append(type, data) { calls.appended.push({ type, data }) },
  }
  const agent = {
    status: 'idle',
    session,
    followup(message) { calls.delivered.push(message) },
  }
  const core = {
    home: '/tmp/meru-new-test',
    rosterTouch: async (row) => { calls.roster.push(row) },
    sessionStore: {
      get: (id) => (id === 'session-new' ? session : undefined),
      flush: () => { calls.flushed += 1 },
    },
    sessionsApi: {
      async create(request) {
        calls.created.push(request)
        return { sessionId: 'session-new' }
      },
      async resolveAgent() { return agent },
    },
    ...overrides,
  }
  return { core, calls }
}

// --- 1. success path ---------------------------------------------------------
{
  const { core, calls } = makeCore()
  const result = await openSession(core, {
    message: 'hello',
    callerCwd: 'C:/Meru/Shared',
    callerId: 'session-caller',
    preset: 'clerk',
  })
  assert.equal(result.ok, true, '应当成功')
  assert.equal(typeof result.note, 'string', '成功路径必须带 note（Host 的 schema 要求 value.note）')
  ok('成功路径返回 note')
  assert.equal(calls.created[0].cwd, 'C:/Meru/Shared', 'cwd 必须继承调用者，不能落到 Host 进程目录')
  ok('cwd 继承调用者')
  assert.equal(result.permission, undefined, '2.0.1: 本插件不再写权限')
  assert.deepEqual(calls.appended, [], '2.0.1: 不再追加 permission/preset 事件')
  assert.equal(calls.flushed, 0, '2.0.1: 也就没有为它 flush')
  ok('不再写权限，会话按宿主默认走')
  const row = calls.roster[0]
  assert.equal(row.sessionId, 'session-new')
  assert.equal(row.createdBy, 'session-caller', 'roster 必须记录 createdBy')
  assert.equal(row.parentSession, 'session-caller', 'roster 必须记录 parentSession')
  ok('roster 写入 createdBy / parentSession')
  assert.equal(calls.delivered.length, 1, '首条消息必须以 agent-message 注入一次')
  assert.equal(calls.delivered[0].source.kind, 'agent-message', '注入的是 agent-message，不是用户气泡')
  ok('首条消息走 agent-message 注入')
}

// --- 2. explicit cwd wins ----------------------------------------------------
{
  const { core, calls } = makeCore()
  await openSession(core, { message: 'hi', cwd: 'C:/explicit', callerCwd: 'C:/Meru/Shared', callerId: 'x' })
  assert.equal(calls.created[0].cwd, 'C:/explicit', '显式 cwd 优先于调用者 cwd')
  ok('显式 cwd 优先')
}

// --- 3. a session without append() opens fine (no permission write at all) ---
{
  const session = { } // no append()
  const { core } = makeCore({
    sessionStore: { get: () => session, flush: () => {} },
    sessionsApi: {
      async create() { return { sessionId: 'session-new' } },
      async resolveAgent() { return { status: 'idle', session, followup() {} } },
    },
  })
  const result = await openSession(core, { message: 'hi', callerCwd: 'C:/x', callerId: 'y' })
  assert.equal(result.ok, true, '没有 append 也不能整单失败')
  assert.equal(result.permission, undefined, '2.0.1: 回执里没有权限这一项')
  assert.equal(result.warnings.some((line) => line.includes('permission')), false, '2.0.1: 不会再有权限告警')
  ok('没有 append 的会话照常可用，且不产生权限告警')
}

// --- 4. early failures carry note --------------------------------------------
{
  const { core } = makeCore()
  const empty = await openSession(core, { message: '   ' })
  assert.equal(empty.ok, false)
  assert.equal(typeof empty.note, 'string', 'E_MESSAGE 也必须带 note')
  ok('E_MESSAGE 带 note')

  const failing = makeCore({
    sessionsApi: {
      async create() { throw new Error('nope') },
      async resolveAgent() { return undefined },
    },
  })
  const failed = await openSession(failing.core, { message: 'hi', callerCwd: 'C:/x', callerId: 'z' })
  assert.equal(failed.ok, false)
  assert.equal(typeof failed.note, 'string', 'E_CREATE 也必须带 note')
  ok('E_CREATE 带 note')
}

// --- 5. unknown caller identity is reported, not silently dropped ------------
{
  const { core, calls } = makeCore()
  const result = await openSession(core, { message: 'hi' })
  assert.equal(result.ok, true)
  assert.ok(result.warnings.some((line) => line.includes('creator')), '没有 callerId 时必须告警')
  assert.equal(calls.roster[0].createdBy, undefined, '没有 callerId 时不许编一个 creator')
  ok('缺少调用者身份时告警而不是伪造')
}

process.stdout.write(`mps-new-open.test: 全部断言通过(${passed} 组)\n`)
