/**
 * Temp 职位 → 待清理表（3.35.0）。
 *
 * 这一层的全部约定都围绕一件事：表的成员资格只在「跨过 Temp 边界」的那一刻
 * 变化。所以这里测的不是「表里有什么」，而是几条边：
 * - 非 temp → temp 入表，且重复入表不动任何计数；
 * - temp → 非 temp 只摘 `position-temp` 那一行，`manual` 留下；
 * - `mps_keep` 摘掉之后不会自己回来，除非职位又从非 temp 切回 temp；
 * - 绑定本身失败（职位不存在 / 座位已满）时表一个字都不许写。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { TEMP_CARD_ID } from '../../lib/position/cards.js'
import { bindingChanges, createPositionRoutes } from '../../lib/position/host.js'
import {
  POSITION_TEMP_REASON,
  enterPositionTemp,
  isTempPosition,
  leavePositionTemp,
  syncPositionTemp,
  tempActionOf,
} from '../../lib/position/temp-sync.js'
import { addPending, readPending, recordPendingFailure, removePending } from '../../lib/chief/temp-pending.js'

/** A DSH home with nothing in it, removed afterwards. */
function homeDir() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-position-temp-'))
  return { home, pending: join(home, 'storages', 'temp-pending.json'), close: () => rmSync(home, { recursive: true, force: true }) }
}

/** The store two route tests bind against: positions on disk, bindings on disk. */
function workspace({ positions = {}, bindings = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-temp-ws-'))
  writeFileSync(join(dir, 'positions.json'), JSON.stringify({ version: 1, positions }))
  writeFileSync(join(dir, 'bindings.json'), JSON.stringify({ version: 1, bindings }))
  const readStore = () => ({
    positions: JSON.parse(readFileSync(join(dir, 'positions.json'), 'utf8')).positions,
    bindings: JSON.parse(readFileSync(join(dir, 'bindings.json'), 'utf8')).bindings,
    groups: [],
    problems: [],
  })
  const saveBindings = (state) => {
    writeFileSync(join(dir, 'bindings.json'), JSON.stringify({ version: 1, bindings: state.bindings }))
  }
  return { dir, readStore, saveBindings, close: () => rmSync(dir, { recursive: true, force: true }) }
}

function fakeRes() {
  const out = { status: 0, body: '' }
  return {
    out,
    writeHead(status) { out.status = status },
    end(chunk) { out.body = chunk === undefined ? '' : String(chunk) },
    json() { return JSON.parse(out.body) },
  }
}

function fakeReq(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.url = '/dsh-position/bind'
  return req
}

const bindRoute = (routes) => routes.find((route) => route.path === '/dsh-position/bind')
const ids = async (file) => (await readPending(file)).entries.map((entry) => entry.sessionId).sort()

test('只有 Temp 卡算 temp 职位，别的卡与垃圾值都不算', () => {
  assert.equal(TEMP_CARD_ID, 'temp')
  assert.equal(isTempPosition('temp'), true)
  assert.equal(isTempPosition(' temp '), true)
  assert.equal(isTempPosition('lead'), false)
  assert.equal(isTempPosition(null), false)
  assert.equal(isTempPosition(undefined), false)
  assert.equal(isTempPosition(42), false)
})

test('跨边界的三种情况：非 temp→temp 入表、temp→非 temp 出表、没跨边界什么都不做', () => {
  assert.equal(tempActionOf({ previous: null, current: 'temp' }), 'enter')
  assert.equal(tempActionOf({ previous: 'lead', current: 'temp' }), 'enter')
  assert.equal(tempActionOf({ previous: 'temp', current: null }), 'leave')
  assert.equal(tempActionOf({ previous: 'temp', current: 'lead' }), 'leave')
  assert.equal(tempActionOf({ previous: 'temp', current: 'temp' }), null)
  assert.equal(tempActionOf({ previous: null, current: null }), null)
  assert.equal(tempActionOf({ previous: 'lead', current: 'prunus' }), null)
  assert.equal(tempActionOf({}), null)
})

test('入表写的是 position-temp，而且是从「没这个会话」直接出现的', async () => {
  const h = homeDir()
  try {
    const before = await readPending(h.pending)
    assert.equal(before.ok, true)
    assert.deepEqual(before.entries, [])

    const outcome = await enterPositionTemp(h.pending, 's-1')
    assert.equal(outcome.ok, true)
    assert.equal(outcome.added, true)
    const [row] = (await readPending(h.pending)).entries
    assert.equal(row.sessionId, 's-1')
    assert.equal(row.reason, POSITION_TEMP_REASON)
    assert.equal(POSITION_TEMP_REASON, 'position-temp')
  } finally { h.close() }
})

test('已经是 Temp 再绑一次：不重复写，不重置 minutes / 失败计数 / 入表时间', async () => {
  const h = homeDir()
  try {
    const first = await addPending(h.pending, { sessionId: 's-1', reason: POSITION_TEMP_REASON, minutes: 7, addedAt: 100 })
    assert.equal(first.ok, true)
    await recordPendingFailure(h.pending, 's-1', 2000)
    const before = (await readPending(h.pending)).entries[0]

    const again = await enterPositionTemp(h.pending, 's-1')
    assert.equal(again.ok, true)
    // 「不重复写」在回执上就是 added:false，调用方据此不写日志、不报警。
    assert.equal(again.added, false)
    assert.equal(again.reason, 'already-listed')

    const after = (await readPending(h.pending)).entries[0]
    assert.equal(after.addedAt, before.addedAt)
    assert.equal(after.minutes, 7)
    assert.equal(after.failures, before.failures)
    assert.equal(after.lastFailureAt, before.lastFailureAt)
    assert.equal(after.reason, POSITION_TEMP_REASON)
  } finally { h.close() }
})

test('已经因为别的理由在表里（manual）时，绑 Temp 不改写那一行', async () => {
  const h = homeDir()
  try {
    await addPending(h.pending, { sessionId: 's-1', reason: 'manual', minutes: 30, addedAt: 100 })
    const outcome = await enterPositionTemp(h.pending, 's-1')
    assert.equal(outcome.added, false)
    const [row] = (await readPending(h.pending)).entries
    assert.equal(row.reason, 'manual')
    assert.equal(row.minutes, 30)
    assert.equal(row.addedAt, 100)
  } finally { h.close() }
})

test('离开 Temp 只摘 position-temp 那一行，manual / is-temp 的记录留着', async () => {
  const h = homeDir()
  try {
    await addPending(h.pending, { sessionId: 's-1', reason: POSITION_TEMP_REASON })
    const left = await leavePositionTemp(h.pending, 's-1')
    assert.equal(left.ok, true)
    assert.equal(left.removed, true)
    assert.deepEqual(await ids(h.pending), [])

    // 同一会话的 manual 行：解绑不该把它带走 —— 用户自己说过这个会话可以清。
    await addPending(h.pending, { sessionId: 's-2', reason: 'manual' })
    const kept = await leavePositionTemp(h.pending, 's-2')
    assert.equal(kept.ok, true)
    assert.equal(kept.removed, false)
    assert.equal(kept.listed, true)
    assert.deepEqual(await ids(h.pending), ['s-2'])

    // 不在表里也不是错误，回执说得清楚。
    const missing = await leavePositionTemp(h.pending, 's-404')
    assert.equal(missing.ok, true)
    assert.equal(missing.listed, false)
  } finally { h.close() }
})

test('mps_keep 摘掉之后不复活：只有再一次从非 temp 切回 temp 才会重新入表', async () => {
  const h = homeDir()
  try {
    // 绑定到 Temp → 入表。
    await syncPositionTemp(h.pending, { sessionId: 's-1', previous: null, current: 'temp' })
    assert.deepEqual(await ids(h.pending), ['s-1'])

    // 用户说「这个留下」：mps_keep 走的是整行删除（不带 onlyReason）。
    const kept = await removePending(h.pending, 's-1')
    assert.equal(kept.removed, true)
    assert.deepEqual(await ids(h.pending), [])

    // 清扫器下一次读表 —— 表里没有它，所以不会被归档；而「读」本身不会写表，
    // 这就是事件式入表的好处：没有轮询，就没有把 keep 过的会话抓回来的机会。
    const sweepView = await readPending(h.pending)
    assert.deepEqual(sweepView.entries, [])

    // 还在 Temp 上再「绑一次」不是边：不跨边界，不回表。
    const stillTemp = await syncPositionTemp(h.pending, { sessionId: 's-1', previous: 'temp', current: 'temp' })
    assert.equal(stillTemp.action, null)
    assert.deepEqual(await ids(h.pending), [])

    // 解绑也不是入表的边。
    await syncPositionTemp(h.pending, { sessionId: 's-1', previous: 'temp', current: null })
    assert.deepEqual(await ids(h.pending), [])

    // 只有「非 temp → temp」这条边才把它放回表里。
    await syncPositionTemp(h.pending, { sessionId: 's-1', previous: 'lead', current: 'temp' })
    assert.deepEqual(await ids(h.pending), ['s-1'])
  } finally { h.close() }
})

test('syncPositionTemp 从不抛：表写不进去也只把错误交回来', async () => {
  // 让表路径本身是个目录：读会失败，写 rename 也必然失败。
  const h = homeDir()
  try {
    const target = join(h.home, 'storages')
    mkdirSync(target)
    const outcome = await syncPositionTemp(target, { sessionId: 's-1', previous: null, current: 'temp' })
    assert.equal(outcome.action, 'enter')
    assert.equal(outcome.ok, false)
    assert.equal(typeof outcome.error, 'string')
  } finally { h.close() }
})

test('bindOf 的清单：改绑是两条边（被挤走的先、自己后），失败没有边', () => {
  const taken = { ok: true, previous: null, current: { id: 'temp', label: 'Temp' }, rebound: 's-2', shared: false, sessions: 1 }
  assert.deepEqual(bindingChanges(taken, 's-1'), [
    { sessionId: 's-1', previous: null, current: 'temp' },
    { sessionId: 's-2', previous: 'temp', current: null },
  ])
  assert.deepEqual(bindingChanges({ ok: true, previous: 'temp', current: null, rebound: null }, 's-1'), [
    { sessionId: 's-1', previous: 'temp', current: null },
  ])
  assert.deepEqual(bindingChanges({ ok: true, previous: 'temp', current: { id: 'temp', label: 'Temp' }, rebound: null }, 's-1'), [])
  assert.deepEqual(bindingChanges({ ok: false, code: 'E_POSITION_UNKNOWN' }, 's-1'), [])
  assert.deepEqual(bindingChanges(null, 's-1'), [])
})

test('POST /dsh-position/bind：绑 Temp 入表、解绑出表、绑别的卡不写表', async () => {
  const h = homeDir()
  const ws = workspace({ positions: { temp: { name: 'Temp 临时' }, lead: { name: '主脑' } } })
  try {
    const warnings = []
    const routes = createPositionRoutes({
      readStore: ws.readStore,
      saveBindings: ws.saveBindings,
      onBindingChange: (change) => syncPositionTemp(h.pending, change),
      warn: (message) => warnings.push(message),
    })
    const bind = bindRoute(routes)

    const toTemp = fakeRes()
    await bind.handler(fakeReq({ sessionId: 's-1', positionId: 'temp' }), toTemp)
    assert.equal(toTemp.out.status, 200)
    assert.deepEqual(await ids(h.pending), ['s-1'])

    // 同一个请求再来一次：idempotent，表不变。
    const addedAt = (await readPending(h.pending)).entries[0].addedAt
    const again = fakeRes()
    await bind.handler(fakeReq({ sessionId: 's-1', positionId: 'temp' }), again)
    assert.equal(again.out.status, 200)
    assert.equal((await readPending(h.pending)).entries[0].addedAt, addedAt)

    // 绑到一个别的卡：没有 temp 边，表不动。
    const toLead = fakeRes()
    await bind.handler(fakeReq({ sessionId: 's-1', positionId: 'lead' }), toLead)
    assert.equal(toLead.out.status, 200)
    assert.deepEqual(await ids(h.pending), [])

    // 再回 Temp，然后解绑。
    await bind.handler(fakeReq({ sessionId: 's-1', positionId: 'temp' }), fakeRes())
    assert.deepEqual(await ids(h.pending), ['s-1'])
    const unbound = fakeRes()
    await bind.handler(fakeReq({ sessionId: 's-1', positionId: null }), unbound)
    assert.equal(unbound.out.status, 200)
    assert.deepEqual(await ids(h.pending), [])
    assert.deepEqual(warnings, [])
  } finally {
    ws.close()
    h.close()
  }
})

test('绑定失败（没有这个职位 / 座位占满）时表一个字都不写', async () => {
  const h = homeDir()
  const ws = workspace({ positions: { temp: { name: 'Temp 临时' }, lead: { name: '主脑' } }, bindings: { 's-2': 'temp' } })
  try {
    const routes = createPositionRoutes({
      readStore: ws.readStore,
      saveBindings: ws.saveBindings,
      maxSessions: 1,
      onBindingChange: (change) => syncPositionTemp(h.pending, change),
    })
    const bind = bindRoute(routes)

    const unknown = fakeRes()
    await bind.handler(fakeReq({ sessionId: 's-1', positionId: 'nope' }), unknown)
    assert.equal(unknown.out.status, 400)
    assert.equal(unknown.json().code, 'E_POSITION_UNKNOWN')
    assert.deepEqual(await ids(h.pending), [])

    const full = fakeRes()
    await bind.handler(fakeReq({ sessionId: 's-1', positionId: 'temp' }), full)
    assert.equal(full.out.status, 400)
    assert.equal(full.json().code, 'E_POSITION_FULL')
    assert.deepEqual(await ids(h.pending), [])
  } finally {
    ws.close()
    h.close()
  }
})

test('入表自己失败不影响绑定：回执仍是 200，只有一条 warn', async () => {
  const h = homeDir()
  const ws = workspace({ positions: { temp: { name: 'Temp 临时' } } })
  try {
    const warnings = []
    const routes = createPositionRoutes({
      readStore: ws.readStore,
      saveBindings: ws.saveBindings,
      // 让副作用必然失败：模拟清理表写不进去（磁盘满、文件被占）。
      onBindingChange: () => { throw new Error('disk full') },
      warn: (message) => warnings.push(message),
    })
    const res = fakeRes()
    await bindRoute(routes).handler(fakeReq({ sessionId: 's-1', positionId: 'temp' }), res)
    // 绑定已经落盘，所以浏览器看到的仍是成功。
    assert.equal(res.out.status, 200)
    assert.equal(res.json().ok, true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /disk full/u)
  } finally {
    ws.close()
    h.close()
  }
})
