/**
 * The two routes the browser capsule uses. HTTP is faked down to the two places
 * that matter — `req` (url + body) and `res` (status + JSON) — so the tests run
 * the real handlers, not a copy of their logic.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { TEMP_CARD_ID, seedPositions } from '../../lib/position/cards.js'
import { boardOf, bindOf, createPositionRoutes, labelOf } from '../../lib/position/host.js'
import { loadPositionsChecked } from '../../lib/position/store.js'

function workspace({ positions = {}, bindings = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-host-'))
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
  const bindingsNow = () => JSON.parse(readFileSync(join(dir, 'bindings.json'), 'utf8')).bindings
  return { dir, readStore, saveBindings, bindingsNow, close: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A fake `res` that records status, headers and body. */
function fakeRes() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers = {}) {
      out.status = status
      out.headers = headers
    },
    end(chunk) {
      out.body = chunk === undefined ? '' : String(chunk)
    },
    json() {
      return JSON.parse(out.body)
    },
  }
}

/** A fake `req`: a URL plus an optional JSON body stream. */
function fakeReq(query = '', body = undefined) {
  const url = '/dsh-position/x' + (query === '' ? '' : '?' + query)
  if (body === undefined) {
    const req = new Readable({ read() {} })
    req.url = url
    req.push(null)
    return req
  }
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.url = url
  return req
}

const twoPositions = {
  prunus: { name: '开发席', description: '写代码的座位' },
  winter: { name: '验收席', description: '' },
}

test('GET positions：列出全部职位，标出每个被谁占着，给出当前会话的职位', async () => {
  const ws = workspace({ positions: twoPositions, bindings: { 's-1': 'prunus', 's-2': 'winter' } })
  try {
    const board = boardOf(ws.readStore, 's-1')
    assert.equal(board.ok, true)
    assert.deepEqual(board.positions, [
      { id: 'prunus', label: '开发席', description: '写代码的座位', boundTo: 's-1', sessions: 1, shared: true },
      { id: 'winter', label: '验收席', description: '', boundTo: 's-2', sessions: 1, shared: true },
    ])
    assert.deepEqual(board.current, { id: 'prunus', label: '开发席' })
  } finally { ws.close() }
})

test('GET positions：没绑定的会话 current 为 null，但列表照给', async () => {
  const ws = workspace({ positions: twoPositions, bindings: { 's-1': 'prunus' } })
  try {
    const board = boardOf(ws.readStore, 's-unbound')
    assert.equal(board.ok, true)
    assert.equal(board.positions.length, 2)
    assert.equal(board.current, null)
  } finally { ws.close() }
})

test('GET positions：未知 sessionId 也是 ok，current 为 null（未分配不是错误）', async () => {
  const ws = workspace({ positions: twoPositions })
  try {
    assert.deepEqual(boardOf(ws.readStore, '').current, null)
    assert.deepEqual(boardOf(ws.readStore, 'nope').current, null)
    assert.equal(boardOf(ws.readStore, 'nope').ok, true)
  } finally { ws.close() }
})

test('GET positions：没有 name 的职位用 id 当标签', async () => {
  const ws = workspace({ positions: { bare: {} } })
  try {
    const board = boardOf(ws.readStore, '')
    assert.equal(board.positions[0].label, 'bare')
    assert.equal(labelOf({ name: '  ' }, 'bare'), 'bare')
  } finally { ws.close() }
})

test('POST bind：绑定成功，回执带 previous/current，默认共用且反弹为 null', async () => {
  const ws = workspace({ positions: twoPositions })
  try {
    const out = bindOf(ws.readStore, ws.saveBindings, { sessionId: 's-1', positionId: 'prunus' })
    assert.deepEqual(out, {
      ok: true,
      previous: null,
      current: { id: 'prunus', label: '开发席' },
      rebound: null,
      shared: true,
      sessions: 1,
    })
    assert.deepEqual(ws.bindingsNow(), { 's-1': 'prunus' })
  } finally { ws.close() }
})

test('POST bind：默认共用 —— 第二个会话加入同一职位，不踢人', async () => {
  const ws = workspace({ positions: twoPositions, bindings: { 's-old': 'prunus', 's-1': 'winter' } })
  try {
    const out = bindOf(ws.readStore, ws.saveBindings, { sessionId: 's-1', positionId: 'prunus' })
    assert.equal(out.ok, true)
    assert.equal(out.shared, true)
    assert.equal(out.sessions, 2)
    assert.equal(out.rebound, null)
    assert.equal(out.previous, 'winter', '改绑前的旧职位要报出来')
    assert.deepEqual(ws.bindingsNow(), { 's-old': 'prunus', 's-1': 'prunus' }, '两个会话共用一个职位')
  } finally { ws.close() }
})

test('POST bind：限一席且座位已满 → 拒绝 E_POSITION_FULL，谁都不动', async () => {
  const ws = workspace({ positions: twoPositions, bindings: { 's-old': 'prunus', 's-1': 'winter' } })
  try {
    const out = bindOf(ws.readStore, ws.saveBindings, { sessionId: 's-1', positionId: 'prunus' }, { maxSessions: 1 })
    assert.equal(out.ok, false)
    assert.equal(out.code, 'E_POSITION_FULL')
    assert.deepEqual(ws.bindingsNow(), { 's-old': 'prunus', 's-1': 'winter' }, '拒绝时两边原样不动')
  } finally { ws.close() }
})

test('POST bind：positionId null 表示解绑，previous 是解掉的那个', async () => {
  const ws = workspace({ positions: twoPositions, bindings: { 's-1': 'prunus' } })
  try {
    const out = bindOf(ws.readStore, ws.saveBindings, { sessionId: 's-1', positionId: null })
    assert.deepEqual(out, { ok: true, previous: 'prunus', current: null, rebound: null })
    assert.deepEqual(ws.bindingsNow(), {})
  } finally { ws.close() }
})

test('POST bind：未知职位 → 拒绝，文件不动', async () => {
  const ws = workspace({ positions: twoPositions, bindings: { 's-1': 'prunus' } })
  try {
    const out = bindOf(ws.readStore, ws.saveBindings, { sessionId: 's-1', positionId: 'nope' })
    assert.equal(out.ok, false)
    assert.equal(out.code, 'E_POSITION_UNKNOWN')
    assert.match(out.message, /可用职位：prunus \/ winter/)
    assert.deepEqual(ws.bindingsNow(), { 's-1': 'prunus' })
  } finally { ws.close() }
})

test('POST bind：缺 sessionId → 拒绝', async () => {
  const ws = workspace({ positions: twoPositions })
  try {
    const out = bindOf(ws.readStore, ws.saveBindings, { positionId: 'prunus' })
    assert.equal(out.ok, false)
    assert.equal(out.code, 'E_POSITION_SESSION')
  } finally { ws.close() }
})

test('路由：GET 回 200 + JSON，查询串里的 sessionId 生效', async () => {
  const ws = workspace({ positions: twoPositions, bindings: { 's-1': 'prunus' } })
  try {
    const [board] = createPositionRoutes({ readStore: ws.readStore, saveBindings: ws.saveBindings })
    const res = fakeRes()
    await board.handler(fakeReq('sessionId=s-1'), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.headers['cache-control'], 'no-store')
    assert.deepEqual(res.json().current, { id: 'prunus', label: '开发席' })
  } finally { ws.close() }
})

test('路由：POST 写成功回 200，未知职位回 400', async () => {
  const ws = workspace({ positions: twoPositions })
  try {
    const [, bindRoute] = createPositionRoutes({ readStore: ws.readStore, saveBindings: ws.saveBindings })
    const ok = fakeRes()
    await bindRoute.handler(fakeReq('', { sessionId: 's-1', positionId: 'prunus' }), ok)
    assert.equal(ok.out.status, 200)
    assert.deepEqual(ok.json().current, { id: 'prunus', label: '开发席' })

    const bad = fakeRes()
    await bindRoute.handler(fakeReq('', { sessionId: 's-1', positionId: 'nope' }), bad)
    assert.equal(bad.out.status, 400)
    assert.equal(bad.json().code, 'E_POSITION_UNKNOWN')
  } finally { ws.close() }
})

test('路由：请求体不是 JSON → 400，不算服务端错误', async () => {
  const ws = workspace({ positions: twoPositions })
  try {
    const [, bindRoute] = createPositionRoutes({ readStore: ws.readStore, saveBindings: ws.saveBindings })
    const res = fakeRes()
    await bindRoute.handler(fakeReq('', 'not json'), res)
    assert.equal(res.out.status, 400)
    assert.equal(res.json().code, 'E_POSITION_BODY')
  } finally { ws.close() }
})

/* The fixture-based cases above hand boardOf whatever positions they like. This
   one goes through the real read path instead — the same seeding the Host runs
   on every read — because the capsule's Temp entry depends on that card existing
   in the list it actually gets. */
test('GET positions：走真读取路径时，未绑定会话的列表里一定有 Temp 卡（胶囊靠它才有文案）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-seeded-'))
  try {
    const checked = loadPositionsChecked(dir)
    const seeded = seedPositions({ ...(checked.state ?? {}), positions: {} })
    const readStore = () => ({ positions: seeded.positions, bindings: {}, groups: [], problems: [] })
    const board = boardOf(readStore, 's-unbound')
    const temp = board.positions.find((item) => item.id === TEMP_CARD_ID)
    assert.ok(temp, 'the seeded table must carry the Temp card')
    assert.equal(temp.label, 'Temp 临时')
    assert.equal(board.current, null, 'unbound is still reported as unbound by the Host')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
