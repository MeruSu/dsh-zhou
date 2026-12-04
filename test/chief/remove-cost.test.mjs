/**
 * 3.20.4：`mps_remove` 回执要说清「这本账本多大、重建大概要多少内存」。
 *
 * 断言四件事：
 *   1. `removalCost()` 的边界：低阈值只报数字、不给句子；到 8 MB 才给句子；×20 的峰值正确。
 *   2. `planPurge()` 的 `ledgerBytes` 就是盘上文件大小（只 stat，不额外读一遍）。
 *   3. 一本真造出来的 >8 MB 账本走完整 plan，仍能报出字节数并拿到告警句（不阻断）。
 *   4. 坏输入（账本不存在）仍是原来的失败码，不会被成本报数改变。
 *
 * 运行：node test\chief\remove-cost.test.mjs
 */

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { planPurge, removalCost, REMOVE_LEDGER_WARN_BYTES, REMOVE_PEAK_MULTIPLIER } from '../../lib/chief/purge.js'

const PARENT_ID = 'session-parent-cost'
const CHILD_ID = 'session-child-cost'
const T0 = 1795111000000

const here = dirname(fileURLToPath(import.meta.url))
const toolsSource = readFileSync(join(here, '..', '..', 'lib', 'chief', 'tools.js'), 'utf8')

function frameOf(events) {
  const text = events.map((event) => `${JSON.stringify(event)}\n`).join('')
  return zstdCompressSync(Buffer.from(text, 'utf8'))
}

/** Filler that does not compress away: random bytes, base64-encoded. */
function filler(bytes) {
  return randomBytes(bytes).toString('base64')
}

/**
 * Build a synthetic home whose parent ledger decodes normally.
 * `frames` frames, `payload` bytes of filler per frame (0 = a tiny ledger).
 */
function makeWorld({ payload = 0, frames = 3 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'remove-cost-'))
  const slug = join(root, 'sessions', '--C-tmp-ws--')
  const parentDir = join(slug, PARENT_ID)
  const childDir = join(slug, CHILD_ID)
  mkdirSync(parentDir, { recursive: true })
  mkdirSync(childDir, { recursive: true })

  const header = { type: 'session', seq: 0, time: T0, id: PARENT_ID, cwd: 'C:/tmp/ws' }
  const catalog = { type: 'subagent/catalog', seq: 1, time: T0 + 1, data: { id: CHILD_ID } }
  const parts = [frameOf([header, catalog])]
  for (let i = 1; i < frames; i += 1) {
    const events = []
    // Each filler event gets its own seq, continuing from the catalog one.
    events.push({
      type: 'turn/event',
      seq: 1 + i,
      time: T0 + 1 + i,
      data: payload === 0 ? { note: `frame ${i}` } : { blob: filler(payload) },
    })
    parts.push(frameOf(events))
  }
  const parentLedger = join(parentDir, 'session.v4.jsonl.zstd')
  writeFileSync(parentLedger, Buffer.concat(parts))

  writeFileSync(join(childDir, 'session.v4.jsonl.zstd'), frameOf([
    { type: 'session', seq: 0, time: T0, id: CHILD_ID, origin: 'subagent', parentSession: PARENT_ID },
  ]))

  const workspaceJson = join(root, 'storages', 'workspace.json')
  mkdirSync(dirname(workspaceJson), { recursive: true })
  writeFileSync(workspaceJson, JSON.stringify({ unit: { sessionIds: [CHILD_ID] } }))

  return {
    root,
    parentLedger,
    childDir,
    workspaceJson,
    projcacheDir: join(root, 'storages', 'session_projcache'),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}

function planOf(world) {
  return planPurge({
    parentLedger: world.parentLedger,
    childDir: world.childDir,
    childId: CHILD_ID,
    workspaceJson: world.workspaceJson,
    projcacheDir: world.projcacheDir,
  })
}

// --- 1. the cost function ----------------------------------------------------

test('a small ledger reports both numbers and no sentence (3.20.4)', () => {
  const cost = removalCost(2 * 1024 * 1024)
  assert.equal(cost.ledgerBytes, 2097152)
  assert.equal(cost.estimatedPeakBytes, 2097152 * REMOVE_PEAK_MULTIPLIER)
  assert.equal(cost.heavy, false)
  assert.equal(cost.sentence, '', '低于阈值不许有告警句')
})

test('the warning starts exactly at 8 MB, hard-coded, not before (3.20.4)', () => {
  assert.equal(REMOVE_LEDGER_WARN_BYTES, 8 * 1024 * 1024, '阈值写死 8 MB')
  const below = removalCost(REMOVE_LEDGER_WARN_BYTES - 1)
  const at = removalCost(REMOVE_LEDGER_WARN_BYTES)
  assert.equal(below.heavy, false)
  assert.equal(below.sentence, '')
  assert.equal(at.heavy, true)
  assert.match(at.sentence, /^这本账本 8\.0 MB，重建预计峰值约 160 MB、耗时 2 秒左右。$/)
  assert.equal(at.estimatedPeakBytes, REMOVE_LEDGER_WARN_BYTES * REMOVE_PEAK_MULTIPLIER)
})

test('a 10 MB ledger says 200 MB peak and 3 seconds (3.20.4)', () => {
  const cost = removalCost(10 * 1024 * 1024)
  assert.equal(cost.estimatedPeakBytes, 200 * 1024 * 1024, '峰值必须是字节数 ×20')
  assert.equal(cost.estimatedSeconds, 3)
  assert.equal(cost.sentence, '这本账本 10.0 MB，重建预计峰值约 200 MB、耗时 3 秒左右。')
})

test('the 28.2 MB ledger from the measurement reads back as ~565 MB (3.20.4)', () => {
  const cost = removalCost(Math.round(28.24 * 1024 * 1024))
  assert.equal(cost.heavy, true)
  assert.match(cost.sentence, /这本账本 28\.2 MB，重建预计峰值约 565 MB、耗时 8 秒左右。/)
})

test('nonsense sizes never produce a sentence or a NaN (3.20.4)', () => {
  for (const value of [0, -1, Number.NaN, undefined, null, '12']) {
    const cost = removalCost(value)
    assert.equal(cost.ledgerBytes, 0)
    assert.equal(cost.estimatedPeakBytes, 0)
    assert.equal(cost.sentence, '')
  }
})

// --- 2. the plan carries the real size --------------------------------------

test('planPurge reports the ledger size on disk (3.20.4)', () => {
  const world = makeWorld()
  try {
    const plan = planOf(world)
    assert.equal(plan.ok, true)
    assert.equal(plan.ledgerBytes, statSync(world.parentLedger).size, 'ledgerBytes 必须等于盘上大小')
    assert.equal(removalCost(plan.ledgerBytes).heavy, false, '小账本不该告警')
  } finally {
    world.dispose()
  }
})

test('a real 9 MB ledger plans fine and earns the sentence, still nothing blocked (3.20.4)', () => {
  const world = makeWorld({ payload: 300 * 1024, frames: 30 })
  try {
    const size = statSync(world.parentLedger).size
    assert.ok(size > REMOVE_LEDGER_WARN_BYTES, `构造的账本要超过 8 MB，实际 ${size}`)
    const plan = planOf(world)
    assert.equal(plan.ok, true, '大账本不许被拒绝')
    assert.equal(plan.ledgerBytes, size)
    const cost = removalCost(plan.ledgerBytes)
    assert.equal(cost.heavy, true)
    assert.equal(cost.estimatedPeakBytes, size * REMOVE_PEAK_MULTIPLIER)
    assert.match(cost.sentence, /这本账本 \d+\.\d MB，重建预计峰值约 \d+ MB、耗时 \d+ 秒左右。/)
  } finally {
    world.dispose()
  }
})

// --- 3. the failure path is untouched ---------------------------------------

test('a missing ledger still fails with the same code, no cost report (3.20.4)', () => {
  const world = makeWorld()
  try {
    const plan = planPurge({
      parentLedger: join(world.root, 'nope.zstd'),
      childDir: world.childDir,
      childId: CHILD_ID,
      workspaceJson: world.workspaceJson,
      projcacheDir: world.projcacheDir,
    })
    assert.equal(plan.ok, false)
    assert.equal(plan.code, 'E_RM_LEDGER_MISSING')
  } finally {
    world.dispose()
  }
})

// --- 4. the receipt is wired to the helper, not re-derived -------------------

test('mps_remove takes its numbers from removalCost (3.20.4)', () => {
  assert.ok(toolsSource.includes("import { removalCost } from './purge.js'"), '必须复用同一个成本函数')
  const start = toolsSource.indexOf("name: 'mps_remove'")
  const end = toolsSource.indexOf("name: 'mps_keep'")
  const block = toolsSource.slice(start, end)
  assert.ok(block.includes('const cost = removalCost(plan.ledgerBytes ?? 0)'), '计划算完就算成本')
  assert.ok(block.includes('ledgerBytes: cost.ledgerBytes'), '回执要带 ledgerBytes')
  assert.ok(block.includes('estimatedPeakBytes: cost.estimatedPeakBytes'), '回执要带 estimatedPeakBytes')
  assert.ok(block.includes('${costSentence}'), 'dry_run 与真实执行都要把句子拼进 note')
  assert.ok(!block.includes('× 20') && !block.includes('* 20'), '倍数只许有一处定义')
})
