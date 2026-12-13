/**
 * `lib/store.js` — 职位（平表 + 一个薄 preset 壳）与它的一对一会话绑定。
 *
 * 数据形状以 `lib/table.js` 为准：职位上只有 `table: Row[]`，没有四档数组，
 * 也没有第二份组库。跑法：`node test/store.test.mjs`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  TIERS_LIST,
  STATE_VERSION,
  emptyPositions,
  emptyBindings,
  loadPositions,
  loadPositionsChecked,
  loadBindings,
  loadBindingsChecked,
  savePositions,
  saveBindings,
  validatePosition,
  upsertPosition,
  removePosition,
  setRowTier,
  groupsOfPosition,
  migratePosition,
  markStatsBackfilled,
  bind,
  unbind,
  positionOfSession,
  sessionsOfPosition,
  sessionOfPosition,
  assertOneToOne,
} from '../../lib/position/store.js'

/* ------------------------------------------------------------------ 工具函数 */

function withDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-store-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const row = (tool, tier = 'more', over = {}) => ({
  tool,
  description: '',
  group: '',
  groupDescription: '',
  tier,
  ...over,
})

const position = (over = {}) => ({
  id: 'winter-minister',
  label: '冬官司空',
  preset: null,
  presetTools: 'ignore',
  persona: null,
  table: [],
  ...over,
})

/** 落进 state 之后的那一行（归一过的版本）。 */
const stored = (state, id = 'winter-minister') => state.positions[id]

/** 一个只带 bindings 的 state，给绑定相关的函数用。 */
const bound = (bindings) => ({ version: STATE_VERSION, bindings })

/* ---------------------------------------------------------------- 基础形状 */

test('档位列表与 table.js 的四个档位一致，状态版本是 1', () => {
  assert.deepEqual(TIERS_LIST, ['base', 'baseGroups', 'more', 'disabled'])
  assert.equal(STATE_VERSION, 1)
})

test('emptyPositions 与 emptyBindings 每次都给一份新的空文档', () => {
  assert.deepEqual(emptyPositions(), { version: STATE_VERSION, positions: {} })
  assert.deepEqual(emptyBindings(), { version: STATE_VERSION, bindings: {} })
  assert.notEqual(emptyPositions(), emptyPositions())
})

/* ---------------------------------------------------------------- 校验 */

test('一个合法的平表职位通过校验', () => {
  assert.deepEqual(validatePosition(position({
    table: [row('bash', 'base'), row('read', 'baseGroups', { group: 'fs' })],
  })), { ok: true })
})

test('id 必须匹配 /^[a-z][a-z0-9-]{1,31}$/', () => {
  for (const id of ['W', 'a', '-x', '1abc', 'a_1', 'a'.repeat(33), '', 7, undefined]) {
    assert.equal(validatePosition(position({ id })).ok, false, String(id))
  }
  for (const id of ['ab', 'winter-minister', 'a' + '1'.repeat(31)]) {
    assert.equal(validatePosition(position({ id })).ok, true, id)
  }
})

test('label 非空且不超过 40 个字符', () => {
  assert.equal(validatePosition(position({ label: '' })).ok, false)
  assert.equal(validatePosition(position({ label: '   ' })).ok, false)
  assert.equal(validatePosition(position({ label: 7 })).ok, false)
  assert.equal(validatePosition(position({ label: '字'.repeat(40) })).ok, true)
  assert.equal(validatePosition(position({ label: '字'.repeat(41) })).ok, false)
})

test('preset 只能是 null 或小写 id', () => {
  assert.equal(validatePosition(position({ preset: null })).ok, true)
  assert.equal(validatePosition(position({ preset: 'cordis' })).ok, true)
  assert.equal(validatePosition(position({ preset: 'Cordis' })).ok, false)
  assert.equal(validatePosition(position({ preset: 7 })).ok, false)
})

test('presetTools 只能是 ignore 或 merge', () => {
  assert.equal(validatePosition(position({ presetTools: 'ignore' })).ok, true)
  assert.equal(validatePosition(position({ presetTools: 'merge' })).ok, true)
  assert.equal(validatePosition(position({ presetTools: 'replace' })).ok, false)
})

test('同时写 preset 与非 ignore 的 presetTools 被拒（禁止双写）', () => {
  const verdict = validatePosition(position({ preset: 'prunus', presetTools: 'merge' }))
  assert.equal(verdict.ok, false)
  assert.ok(verdict.errors.some((error) => error.includes('preset 与 presetTools 互斥')))
  assert.equal(validatePosition(position({ preset: 'prunus', presetTools: 'ignore' })).ok, true)
  assert.equal(validatePosition(position({ presetTools: 'merge' })).ok, true)
})

test('persona 为 null 或 {prefix, complete?}', () => {
  assert.equal(validatePosition(position({ persona: null })).ok, true)
  assert.equal(validatePosition(position({ persona: { prefix: '你是冬官' } })).ok, true)
  assert.equal(validatePosition(position({ persona: { prefix: '你是冬官', complete: true } })).ok, true)
  assert.equal(validatePosition(position({ persona: '你是冬官' })).ok, false)
  assert.equal(validatePosition(position({ persona: { prefix: '' } })).ok, false)
  assert.equal(validatePosition(position({ persona: { prefix: 'x', complete: 'yes' } })).ok, false)
})

test('surface 只能是 meru-enhanced 或 plain', () => {
  assert.equal(validatePosition(position({ surface: 'plain' })).ok, true)
  assert.equal(validatePosition(position({ surface: 'meru-enhanced' })).ok, true)
  assert.equal(validatePosition(position({ surface: 'fancy' })).ok, false)
})

test('有 tiers、没有 table 的旧形态直接报错，要求换成 table', () => {
  const { table, ...rest } = position()
  void table
  const verdict = validatePosition({ ...rest, tiers: { base: ['bash'], baseGroups: [], more: [], disabled: [] } })
  assert.equal(verdict.ok, false)
  assert.ok(verdict.errors.some((error) => error.includes('tiers is the pre-table shape')))
})

test('表上的每条规则都会冒到职位校验里', () => {
  const cases = [
    [row('', 'base'), /\.tool must match/],
    [row('bash', 'resident'), /\.tier must be one of/],
    [row('x', 'more'), /needs a group name/],
    [row('x', 'base', { group: '文件 组' }), /\.group must be empty or a name of/],
    [row('x', 'base', { restoreTier: 'base' }), /restoreTier only exists/],
    [row('x', 'disabled', { restoreTier: 'disabled' }), /restoreTier must be one of/],
  ]
  for (const [line, pattern] of cases) {
    const verdict = validatePosition(position({ table: [line] }))
    assert.equal(verdict.ok, false, JSON.stringify(line))
    assert.ok(verdict.errors.some((error) => pattern.test(error)), JSON.stringify(verdict.errors))
  }
  const dup = validatePosition(position({ table: [row('bash', 'base'), row('bash', 'more', { group: 'g' })] }))
  assert.equal(dup.ok, false)
  assert.ok(dup.errors.some((error) => error.includes('appears twice')))
})

/* ---------------------------------------------------------------- upsertPosition */

test('upsertPosition 归一化：删掉 tiers，补齐默认值与时间戳', () => {
  const next = upsertPosition(emptyPositions(), position({ table: [row('bash', 'base')] }))
  const line = stored(next)
  assert.equal('tiers' in line, false)
  assert.deepEqual(line.table, [row('bash', 'base')])
  assert.equal(line.preset, null)
  assert.equal(line.presetTools, 'ignore')
  assert.equal(line.surface, 'plain')
  assert.equal(line.persona, null)
  assert.deepEqual(line.stats, { backfilledAt: null })
  assert.equal(typeof line.createdAt, 'string')
  assert.equal(line.updatedAt, line.createdAt)
  assert.equal(next.version, STATE_VERSION)
})

test('upsertPosition 对表去重并裁掉名字两端空白', () => {
  const next = upsertPosition(emptyPositions(), position({
    table: [row(' bash ', 'base'), row('bash', 'disabled'), row('grep', 'more', { group: ' fs ' })],
  }))
  assert.deepEqual(stored(next).table.map((line) => [line.tool, line.tier, line.group]), [
    ['bash', 'base', ''],
    ['grep', 'more', 'fs'],
  ])
})

test('upsertPosition 不改入参', () => {
  const input = position({ table: [row('bash', 'base')] })
  const snapshot = structuredClone(input)
  upsertPosition(emptyPositions(), input)
  assert.deepEqual(input, snapshot)
})

test('upsertPosition 保留首次 createdAt，但每次重盖 updatedAt', () => {
  const first = upsertPosition(emptyPositions(), position())
  const again = upsertPosition(first, position({ label: '换个名字' }))
  const before = stored(first)
  const after = stored(again)
  assert.equal(after.createdAt, before.createdAt)
  assert.equal(after.label, '换个名字')
  assert.equal(typeof after.updatedAt, 'string')
})

test('upsertPosition 沿用旧行的 stats.backfilledAt，显式给 stats 时以入参为准', () => {
  const withStamp = upsertPosition(emptyPositions(), position({ stats: { backfilledAt: '2026-12-01T00:00:00.000Z' } }))
  assert.equal(stored(withStamp).stats.backfilledAt, '2026-12-01T00:00:00.000Z')
  const kept = upsertPosition(withStamp, position())
  assert.equal(stored(kept).stats.backfilledAt, '2026-12-01T00:00:00.000Z')
  const replaced = upsertPosition(withStamp, position({ stats: {} }))
  assert.equal(stored(replaced).stats.backfilledAt, null)
})

test('upsertPosition 对非法职位抛错，且不在 state 里留半行', () => {
  const state = emptyPositions()
  assert.throws(
    () => upsertPosition(state, position({ id: 'Bad Id' })),
    /invalid position: id must match/,
  )
  assert.deepEqual(state.positions, {})
})

test('upsertPosition 拒绝 baseGroups/more 里没有组名的行', () => {
  assert.throws(
    () => upsertPosition(emptyPositions(), position({ table: [row('bash', 'more')] })),
    /needs a group name/,
  )
})

test('upsertPosition 拒绝旧 tiers 形态：折叠必须带着组库走 migratePosition', () => {
  const { table, ...rest } = position()
  void table
  assert.throws(
    () => upsertPosition(emptyPositions(), { ...rest, tiers: { base: ['bash'], baseGroups: ['fs'], more: ['net'], disabled: ['rm'] } }),
    /pre-table shape/,
  )
  // The documented path folds the group library in, so groups survive.
  const folded = migratePosition({ ...rest, id: 'p1', label: 'P1', tiers: { base: ['bash'], baseGroups: ['fs'], more: [], disabled: [] } }, [
    { id: 'fs', label: 'fs', members: ['read', 'write'] },
  ])
  assert.deepEqual(folded.table.map((line) => [line.tool, line.group, line.tier]), [
    ['bash', '', 'base'],
    ['read', 'fs', 'baseGroups'],
    ['write', 'fs', 'baseGroups'],
  ])
})

/* ---------------------------------------------------------------- setRowTier */

test('setRowTier 把一行挪到另一个档位，并盖上新的 updatedAt', () => {
  const start = upsertPosition(emptyPositions(), position({
    table: [row('read', 'more', { group: 'fs' }), row('grep', 'baseGroups', { group: 'fs' })],
  }))
  const before = Date.now()
  const next = setRowTier(start, 'winter-minister', 'read', 'baseGroups')
  assert.deepEqual(stored(next).table.map((line) => [line.tool, line.tier]), [
    ['read', 'baseGroups'],
    ['grep', 'baseGroups'],
  ])
  assert.equal(stored(next).table[0].group, 'fs', '挪档不动组名')
  assert.ok(Date.parse(stored(next).updatedAt) >= before - 1000)
  assert.equal(stored(start).table[0].tier, 'more', '入参 state 不被改')
})

test('setRowTier 拒绝把行直接设成 disabled（禁用只能走 ban）', () => {
  const state = upsertPosition(emptyPositions(), position({ table: [row('bash', 'base')] }))
  assert.throws(() => setRowTier(state, 'winter-minister', 'bash', 'disabled'), /write the whole sheet to disable a tool/)
})

test('setRowTier 对未知职位、坏工具名抛错', () => {
  const state = upsertPosition(emptyPositions(), position({ table: [row('bash', 'base')] }))
  assert.throws(() => setRowTier(state, 'ghost', 'bash', 'more'), /unknown position/)
  assert.throws(() => setRowTier(state, 'winter-minister', '', 'more'), /tool must be a non-empty string/)
  assert.throws(() => setRowTier(state, 'winter-minister', 'bad name', 'more'), /must match/)
})

test('setRowTier 把没有组名的行挪进 more 会被校验拦下（more 必须有组）', () => {
  const state = upsertPosition(emptyPositions(), position({ table: [row('bash', 'base')] }))
  assert.throws(() => setRowTier(state, 'winter-minister', 'bash', 'more'), /needs a group name/)
})


/* --------------------------------------------------------- markStatsBackfilled */

test('markStatsBackfilled 写上时间戳并保留 stats 里别的字段', () => {
  const state = upsertPosition(emptyPositions(), position({ stats: { scannedRuns: 12 } }))
  const next = markStatsBackfilled(state, 'winter-minister', '2026-12-12T00:00:00.000Z')
  assert.deepEqual(stored(next).stats, { scannedRuns: 12, backfilledAt: '2026-12-12T00:00:00.000Z' })
  assert.equal(stored(state).stats.backfilledAt, null, '入参不被改')
})

test('markStatsBackfilled 默认用当前时间，非法时间串与未知职位抛错', () => {
  const state = upsertPosition(emptyPositions(), position())
  const before = Date.now()
  const next = markStatsBackfilled(state, 'winter-minister')
  const at = Date.parse(stored(next).stats.backfilledAt)
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, stored(next).stats.backfilledAt)
  assert.throws(() => markStatsBackfilled(state, 'winter-minister', 'not-a-time'), /must be an ISO timestamp/)
  assert.throws(() => markStatsBackfilled(state, 'ghost', '2026-12-12T00:00:00.000Z'), /unknown position/)
})

/* -------------------------------------------------------------- removePosition */

test('removePosition 删掉未绑定的职位', () => {
  const state = upsertPosition(emptyPositions(), position())
  const next = removePosition(state, 'winter-minister')
  assert.deepEqual(next.positions, {})
  assert.ok(stored(state), '入参不被改')
})

test('removePosition 拒绝删掉仍被绑定的职位，并点名会话', () => {
  const state = bind(upsertPosition(emptyPositions(), position()), { sessionId: 's-1', positionId: 'winter-minister' })
  assert.throws(() => removePosition(state, 'winter-minister'), /still bound to session\(s\) s-1/)
  const freed = removePosition(unbind(state, 's-1'), 'winter-minister')
  assert.deepEqual(freed.positions, {})
})

test('removePosition 对不存在的 id 什么也不做', () => {
  const state = upsertPosition(emptyPositions(), position())
  assert.deepEqual(removePosition(state, 'ghost').positions, state.positions)
})

/* -------------------------------------------------------------------- 绑定 */

test('bind 默认不限：同一个职位可以坐多个会话（六官共用）', () => {
  const once = bind(emptyPositions(), { sessionId: 's-1', positionId: 'winter-minister' })
  const shared = bind(once, { sessionId: 's-2', positionId: 'winter-minister' })
  assert.deepEqual(shared.bindings, { 's-1': 'winter-minister', 's-2': 'winter-minister' })
  assert.deepEqual(sessionsOfPosition(shared, 'winter-minister'), ['s-1', 's-2'])
})

test('bind 限一席时仍然拒绝第二个会话', () => {
  const once = bind(emptyPositions(), { sessionId: 's-1', positionId: 'winter-minister' })
  assert.throws(
    () => bind(once, { sessionId: 's-2', positionId: 'winter-minister' }, { maxSessions: 1 }),
    /position "winter-minister" already holds 1 session/,
  )
})
test('bind 同一个会话改绑另一个职位会释放旧位（不发一号两贴）', () => {
  const once = bind(emptyPositions(), { sessionId: 's-1', positionId: 'winter-minister' })
  const moved = bind(once, { sessionId: 's-1', positionId: 'summer-minister' })
  assert.deepEqual(moved.bindings, { 's-1': 'summer-minister' })
  assert.equal(sessionOfPosition(moved, 'winter-minister'), null)
  assert.equal(sessionOfPosition(moved, 'summer-minister'), 's-1')
})

test('bind 裁掉两端空白、不改入参、重复绑同值幂等', () => {
  const state = emptyBindings()
  const once = bind(state, { sessionId: ' s-1 ', positionId: ' winter-minister ' })
  assert.deepEqual(once.bindings, { 's-1': 'winter-minister' })
  assert.deepEqual(state.bindings, {}, '入参不被改')
  assert.deepEqual(bind(once, { sessionId: 's-1', positionId: 'winter-minister' }).bindings, { 's-1': 'winter-minister' })
})

test('bind 拒绝空 sessionId 或空 positionId', () => {
  assert.throws(() => bind(emptyBindings(), { sessionId: '  ', positionId: 'winter-minister' }), /sessionId must be a non-empty string/)
  assert.throws(() => bind(emptyBindings(), { sessionId: 's-1', positionId: '' }), /positionId must be a non-empty string/)
  assert.throws(() => bind(emptyBindings(), {}), /sessionId must be a non-empty string/)
})

test('unbind 只摘掉那一个会话，缺席时不抛错', () => {
  const state = bind(bind(emptyBindings(), { sessionId: 's-1', positionId: 'p-1' }), { sessionId: 's-2', positionId: 'p-2' })
  assert.deepEqual(unbind(state, 's-1').bindings, { 's-2': 'p-2' })
  assert.deepEqual(unbind(state, 'ghost').bindings, state.bindings)
})

test('positionOfSession 与 sessionOfPosition 在空文档上回 null', () => {
  assert.equal(positionOfSession(emptyBindings(), 's-1'), null)
  assert.equal(positionOfSession(undefined, 's-1'), null)
  assert.equal(sessionOfPosition(emptyBindings(), 'p-1'), null)
  assert.equal(sessionOfPosition({ bindings: { 's-1': 'p-1' } }, 'p-1'), 's-1')
})

test('assertOneToOne 空、正常都通过，重复时把两边的会话都列出来', () => {
  assert.deepEqual(assertOneToOne(emptyBindings()), { ok: true })
  assert.deepEqual(assertOneToOne({ bindings: { 's-1': 'p-1', 's-2': 'p-2' } }), { ok: true })
  const bad = assertOneToOne({ bindings: { 's-1': 'p-1', 's-2': 'p-1' } })
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.duplicates, [{ positionId: 'p-1', sessions: ['s-1', 's-2'] }])
})

/* -------------------------------------------------------------------- 落盘 */

test('savePositions 写的是平表：磁盘上有 table、没有 tiers，读回来跟内存里一致', () => {
  const { dir, cleanup } = withDir()
  try {
    const state = upsertPosition(emptyPositions(), position({
      table: [row('bash', 'base'), row('read', 'baseGroups', { group: 'fs', groupDescription: '文件' })],
    }))
    savePositions(dir, state)
    const onDisk = JSON.parse(readFileSync(join(dir, 'positions.json'), 'utf8'))
    assert.equal(onDisk.version, STATE_VERSION)
    assert.equal('tiers' in onDisk.positions['winter-minister'], false)
    assert.deepEqual(onDisk.positions['winter-minister'].table.map((line) => [line.tool, line.tier]), [
      ['bash', 'base'],
      ['read', 'baseGroups'],
    ])
    assert.deepEqual(loadPositionsChecked(dir).state, loadPositions(dir))
    assert.deepEqual(loadPositionsChecked(dir).state, state)
    assert.deepEqual(loadPositionsChecked(dir).problems, [])
  } finally {
    cleanup()
  }
})

test('saveBindings 落盘后能读回同一张一对一表', () => {
  const { dir, cleanup } = withDir()
  try {
    const state = bind(emptyBindings(), { sessionId: 's-1', positionId: 'winter-minister' })
    saveBindings(dir, state)
    assert.deepEqual(loadBindingsChecked(dir).state, state)
    assert.deepEqual(loadBindingsChecked(dir).problems, [])
  } finally {
    cleanup()
  }
})

test('文件不存在时按空文档起，且不算问题', () => {
  const { dir, cleanup } = withDir()
  try {
    assert.deepEqual(loadPositionsChecked(dir), { state: emptyPositions(), problems: [] })
    assert.deepEqual(loadBindingsChecked(dir), { state: emptyBindings(), problems: [] })
  } finally {
    cleanup()
  }
})

test('空文件、坏 JSON、形状不对都降级成空文档并留一条 problem', () => {
  const { dir, cleanup } = withDir()
  try {
    writeFileSync(join(dir, 'positions.json'), '   \n', 'utf8')
    const emptyFile = loadPositionsChecked(dir)
    assert.deepEqual(emptyFile.state, emptyPositions())
    assert.equal(emptyFile.problems[0].error, 'file is empty')
    assert.equal(emptyFile.problems[0].file, join(dir, 'positions.json'))

    writeFileSync(join(dir, 'positions.json'), '{oops', 'utf8')
    const broken = loadPositionsChecked(dir)
    assert.deepEqual(broken.state, emptyPositions())
    assert.equal(typeof broken.problems[0].error, 'string')

    writeFileSync(join(dir, 'positions.json'), JSON.stringify({ version: 1, positions: [] }), 'utf8')
    const shape = loadPositionsChecked(dir)
    assert.deepEqual(shape.state, emptyPositions())
    assert.match(shape.problems[0].error, /unexpected shape/)
  } finally {
    cleanup()
  }
})

test('读回时以 map 键为准，行内漂掉的 id 归位；坏行与非字符串绑定被丢掉', () => {
  const { dir, cleanup } = withDir()
  try {
    writeFileSync(
      join(dir, 'positions.json'),
      JSON.stringify({
        version: 1,
        positions: { 'winter-minister': { id: 'drifted', label: '冬官司空', table: [] }, junk: 'nope' },
      }),
      'utf8',
    )
    const loaded = loadPositionsChecked(dir).state
    assert.equal(loaded.positions['winter-minister'].id, 'winter-minister')
    assert.equal('junk' in loaded.positions, false)

    writeFileSync(
      join(dir, 'bindings.json'),
      JSON.stringify({ version: 1, bindings: { 's-1': 'p-1', ' s-2 ': 'p-2', 's-3': '', 's-4': 7 } }),
      'utf8',
    )
    assert.deepEqual(loadBindingsChecked(dir).state.bindings, { 's-1': 'p-1', 's-2': 'p-2' })
  } finally {
    cleanup()
  }
})