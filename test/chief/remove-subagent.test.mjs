/**
 * lib/chief/purge.js 单测:删一个子智能体的三步(搬目录 / 原位中和 catalog / 清 registry)。
 * 运行:node test\chief\remove-subagent.test.mjs(不要用 node --test <dir>,本机 spawn EPERM)。
 *
 * 合成世界(makeWorld):
 *   <root>/sessions/--C-tmp-ws--/session-parent-0001/session.v4.jsonl.zstd
 *     3 帧 6 个事件:session 头 + seq 0..4,其中 seq 1 是 subagent/catalog(data.id=child);
 *   <root>/sessions/--C-tmp-ws--/session-child-0001/{session.v4.jsonl.zstd,notes/todo.md}
 *   <root>/storages/workspace.json  top-level global.sessionIds 与
 *     tables.workspaces.ws-1.{sessionIds,pinnedSessionIds,archivedSessionIds} 各挂一次 child;
 *   <root>/storages/session_projcache/{sessions,_ghost}/session-child-0001.json
 *
 * 断言重点:
 *   1. plan 只读:三处 sha 全不变、不建备份目录;
 *   2. apply 后 catalog 残留 0、neutralized = 1、seq 连续、data 原样;
 *   3. 子目录整棵搬进备份(位置与内容都对);
 *   4. 三个数组(含 nested)都清掉 id,无关 id 保留;
 *   5. 不是子智能体 → E_RM_NOT_SUBAGENT;
 *   6. 幂等:第二次 alreadyRemoved,零写入、不多建备份;
 *   7. seq 洞 → E_RM_CORRUPT,零写入;
 *   8. 写 workspace 失败 → E_RM_ABORTED_ROLLED_BACK,账本 sha 与调用前完全相同、子目录回原位;
 *   9. 备份清单 SHA256SUMS/REPORT 与原件一致;
 *  10. stampDir 命名与同秒冲突后缀;
 *  11. 账本不存在 → E_RM_LEDGER_MISSING。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { applyPurge, planPurge, stampDir } from '../../lib/chief/purge.js'

const PARENT_ID = 'session-parent-0001'
const CHILD_ID = 'session-child-0001'
const OTHER_ID = 'session-other'
const T0 = 1795111000000
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const CATALOG_EVENT = {
  type: 'subagent/catalog',
  seq: 1,
  time: T0 + 1,
  data: {
    id: CHILD_ID,
    parentSessionId: PARENT_ID,
    preset: 'temp',
    title: 'kid',
    createdAt: T0 + 1,
  },
}

function frameOf(events) {
  const text = events.map((event) => `${JSON.stringify(event)}\n`).join('')
  return zstdCompressSync(Buffer.from(text, 'utf8'))
}

/** 3 帧 6 事件;hole=true 时 seq 从 1 直接跳到 3。 */
function ledgerBytes({ hole = false, withCatalog = true } = {}) {
  const header = {
    type: 'session',
    version: 4,
    id: PARENT_ID,
    createdAt: T0,
    cwd: 'C:\\tmp\\ws',
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'chief',
  }
  const first = [
    header,
    { type: 'user/message', seq: 0, time: T0, data: { turn: 1, step: 0, message: { role: 'user', content: 'deal' } } },
  ]
  const second = []
  if (withCatalog) second.push(CATALOG_EVENT)
  second.push({ type: 'step/start', seq: hole ? 3 : 2, time: T0 + 2, data: { turn: 1, step: 1 } })
  const third = [
    { type: 'step/end', seq: hole ? 4 : 3, time: T0 + 3, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: hole ? 5 : 4,
      time: T0 + 4,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: 'ok' }, usage: { inputTokens: 1, outputTokens: 1 } },
    },
  ]
  return Buffer.concat([frameOf(first), frameOf(second), frameOf(third)])
}

function workspaceDocument() {
  return {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      workspaceIds: ['ws-1'],
      defaultWorkspaceId: 'ws-1',
      sessionIds: [CHILD_ID],
    },
    tables: {
      workspaces: {
        'ws-1': {
          path: 'C:\\tmp\\ws',
          title: 'ws',
          sessionIds: [CHILD_ID, OTHER_ID],
          pinnedSessionIds: [CHILD_ID],
          archivedSessionIds: [CHILD_ID, 'session-archived'],
          createdAt: 1,
          updatedAt: 2,
        },
      },
    },
  }
}

function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 目录指纹:相对路径 + 每个文件的 sha,排序后拼起来。 */
function treeHash(directory) {
  const files = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(full)
    }
  }
  walk(directory)
  return files
    .sort()
    .map((file) => `${relative(directory, file).split(sep).join('/')}:${hashFile(file)}`)
    .join('|')
}

/** 目录下所有普通文件,返回相对路径(posix 分隔、已排序)。 */
function listFiles(root) {
  const files = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(relative(root, full).split(sep).join('/'))
    }
  }
  walk(root)
  return files.sort()
}

/** 独立解码器(不复用被测模块的帧切分),用来核对结果。 */
function readEvents(file) {
  const buffer = readFileSync(file)
  const starts = []
  let from = 0
  for (;;) {
    const at = buffer.indexOf(FRAME_MAGIC, from)
    if (at === -1) break
    starts.push(at)
    from = at + FRAME_MAGIC.length
  }
  const frames = []
  const events = []
  for (let index = 0; index < starts.length; index += 1) {
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    const lines = zstdDecompressSync(buffer.subarray(starts[index], end)).toString('utf8').split('\n').filter((line) => line !== '')
    frames.push(lines.length)
    for (const line of lines) events.push(JSON.parse(line))
  }
  return { events, frames }
}

function projcachePaths(world) {
  return {
    sessions: join(world.projcacheDir, 'sessions', `${CHILD_ID}.json`),
    ghost: join(world.projcacheDir, '_ghost', `${CHILD_ID}.json`),
    other: join(world.projcacheDir, 'sessions', `${OTHER_ID}.json`),
  }
}

function snapshot(world) {
  const cache = projcachePaths(world)
  return {
    ledgerSha: hashFile(world.parentLedger),
    childTree: treeHash(world.childDir),
    workspaceSha: hashFile(world.workspaceJson),
    projcache: [cache.sessions, cache.ghost, cache.other].map((file) => existsSync(file)),
    tmp: existsSync(`${world.parentLedger}.tmp`),
  }
}

function makeWorld(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'meru-purge-test-'))
  const group = join(root, 'sessions', '--C-tmp-ws--')
  const parentDir = join(group, PARENT_ID)
  mkdirSync(parentDir, { recursive: true })
  const parentLedger = join(parentDir, 'session.v4.jsonl.zstd')
  writeFileSync(parentLedger, ledgerBytes(options))

  const childDir = join(group, CHILD_ID)
  mkdirSync(join(childDir, 'notes'), { recursive: true })
  writeFileSync(join(childDir, 'session.v4.jsonl.zstd'), frameOf([{ type: 'session', version: 4, id: CHILD_ID, createdAt: T0 }]))
  writeFileSync(join(childDir, 'notes', 'todo.md'), '# todo\n')

  const storages = join(root, 'storages')
  const workspaceJson = join(storages, 'workspace.json')
  mkdirSync(storages, { recursive: true })
  writeFileSync(workspaceJson, `${JSON.stringify(workspaceDocument(), null, 2)}\n`, 'utf8')

  const projcacheDir = join(storages, 'session_projcache')
  mkdirSync(join(projcacheDir, 'sessions'), { recursive: true })
  mkdirSync(join(projcacheDir, '_ghost'), { recursive: true })
  writeFileSync(projcachePaths({ projcacheDir }).sessions, '{"cache":"child"}\n')
  writeFileSync(projcachePaths({ projcacheDir }).ghost, '{"ghost":"child"}\n')
  writeFileSync(projcachePaths({ projcacheDir }).other, '{"cache":"other"}\n')

  return { root, parentLedger, childDir, workspaceJson, projcacheDir, backupRoot: join(root, 'backup') }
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

function applyOf(world, plan) {
  return applyPurge({
    plan,
    backupRoot: world.backupRoot,
    childId: CHILD_ID,
    workspaceJson: world.workspaceJson,
    projcacheDir: world.projcacheDir,
  })
}

function purge(world) {
  const plan = planOf(world)
  assert.equal(plan.ok, true)
  const outcome = applyOf(world, plan)
  assert.equal(outcome.ok, true)
  return { plan, outcome }
}

test('planPurge 给出正确计划且零写入', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))
  const before = snapshot(world)

  const plan = planOf(world)

  assert.equal(plan.ok, true)
  assert.equal(plan.childId, CHILD_ID)
  assert.equal(plan.parentSessionId, PARENT_ID)
  assert.equal(plan.catalogEntries, 1)
  assert.equal(plan.alreadyRemoved, false)
  assert.equal(plan.childDirExists, true)
  assert.deepEqual(plan.registryHits, { workspace: 4, projcache: 2 })
  assert.equal(plan.frames, 3)
  assert.equal(plan.events, 6)
  assert.equal(plan.maxSeq, 4)

  const after = snapshot(world)
  assert.equal(after.ledgerSha, before.ledgerSha, '父账本必须一个字节都没动')
  assert.equal(after.workspaceSha, before.workspaceSha, 'workspace.json 必须没动')
  assert.equal(after.childTree, before.childTree, '子目录必须没动')
  assert.deepEqual(after.projcache, [true, true, true])
  assert.equal(existsSync(world.backupRoot), false, '预检不许建备份目录')
  assert.equal(after.tmp, false, '预检不许留 .tmp')
})

test('applyPurge 原位中和 catalog:残留 0、neutralized 1、seq 连续、data 原样', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))

  const { outcome } = purge(world)

  assert.equal(outcome.catalogNeutralized, 1)
  assert.equal(outcome.verified, true)

  const { events, frames } = readEvents(world.parentLedger)
  assert.equal(frames.length, 3, '帧数不许变')
  assert.equal(events.length, 6, '事件行数不许变')
  assert.equal(events[0].type, 'session')
  assert.equal(events.filter((event) => event.type === 'subagent/catalog').length, 0)

  const neutralized = events.filter((event) => event.type === 'plugin:x-removed/subagent-catalog')
  assert.equal(neutralized.length, 1)
  assert.equal(neutralized[0].ignorable, true)
  assert.equal(neutralized[0].seq, CATALOG_EVENT.seq)
  assert.equal(neutralized[0].time, CATALOG_EVENT.time)
  assert.deepEqual(neutralized[0].data, CATALOG_EVENT.data)
  assert.equal(neutralized[0].data.id, CHILD_ID)

  const seqs = events.map((event) => event.seq).filter((seq) => seq !== undefined)
  assert.deepEqual(seqs, [0, 1, 2, 3, 4])
})

test('子目录整棵搬进备份,原位置不再存在', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))
  const before = snapshot(world)

  const { outcome } = purge(world)

  assert.equal(existsSync(world.childDir), false)
  const moved = join(outcome.backupPath, 'child', CHILD_ID)
  assert.equal(outcome.dirMovedTo, moved)
  assert.equal(existsSync(moved), true)
  assert.equal(treeHash(moved), before.childTree, '备份里的子目录内容必须与原目录一致')
  assert.equal(existsSync(join(moved, 'notes', 'todo.md')), true)
})

test('workspace.json 三个数组(含 nested)都清掉 id,无关 id 保留', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))

  const { outcome } = purge(world)

  const raw = readFileSync(world.workspaceJson, 'utf8')
  assert.equal(raw.includes(CHILD_ID), false)
  const document = JSON.parse(raw)
  const record = document.tables.workspaces['ws-1']
  assert.deepEqual(document.global.sessionIds, [])
  assert.deepEqual(record.sessionIds, [OTHER_ID])
  assert.deepEqual(record.pinnedSessionIds, [])
  assert.deepEqual(record.archivedSessionIds, ['session-archived'])
  assert.equal(record.title, 'ws')
  assert.equal(document.global.defaultWorkspaceId, 'ws-1')

  assert.equal(outcome.registry.workspace, true)
  assert.equal(outcome.registry.projcache, 2)
  const cache = projcachePaths(world)
  assert.equal(existsSync(cache.sessions), false)
  assert.equal(existsSync(cache.ghost), false)
  assert.equal(existsSync(cache.other), true)
})

test('账本里没有该 childId → E_RM_NOT_SUBAGENT,零写入', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))
  const before = snapshot(world)

  const plan = planPurge({
    parentLedger: world.parentLedger,
    childDir: world.childDir,
    childId: 'session-nobody-9999',
    workspaceJson: world.workspaceJson,
    projcacheDir: world.projcacheDir,
  })

  assert.equal(plan.ok, false)
  assert.equal(plan.code, 'E_RM_NOT_SUBAGENT')
  assert.equal(typeof plan.reason, 'string')
  assert.deepEqual(snapshot(world), before)
})

test('重复调用幂等:alreadyRemoved,账本 sha 不变,不多建备份', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))

  const { outcome: first } = purge(world)
  const ledgerSha = hashFile(world.parentLedger)
  const backups = readdirSync(world.backupRoot).length

  const second = planOf(world)
  assert.equal(second.ok, true)
  assert.equal(second.alreadyRemoved, true)
  assert.equal(second.catalogEntries, 0)

  const outcome = applyOf(world, second)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.alreadyRemoved, true)
  assert.equal(outcome.catalogNeutralized, 0)

  assert.equal(hashFile(world.parentLedger), ledgerSha)
  assert.equal(readdirSync(world.backupRoot).length, backups, '零写入:不许再建备份')
  assert.equal(existsSync(join(first.backupPath, 'child', CHILD_ID)), true)
})

test('seq 有洞 → E_RM_CORRUPT,零写入', (t) => {
  const world = makeWorld({ hole: true })
  t.after(() => rmSync(world.root, { recursive: true, force: true }))
  const before = snapshot(world)

  const plan = planOf(world)

  assert.equal(plan.ok, false)
  assert.equal(plan.code, 'E_RM_CORRUPT')
  assert.match(plan.reason, /seq hole/)
  assert.deepEqual(snapshot(world), before)
  assert.equal(existsSync(world.backupRoot), false)
})

test('写 workspace 失败 → 全量回滚:账本 sha 不变、子目录回原位', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))
  const plan = planOf(world)
  assert.equal(plan.ok, true)

  const before = snapshot(world)
  const cache = projcachePaths(world)
  // 让 workspace.json 的原子写在账本改完、子目录搬走之后炸掉:占住 .tmp 路径。
  mkdirSync(`${world.workspaceJson}.tmp`, { recursive: true })

  const outcome = applyOf(world, plan)

  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'E_RM_ABORTED_ROLLED_BACK')
  assert.equal(typeof outcome.reason, 'string')

  const after = snapshot(world)
  assert.equal(after.ledgerSha, before.ledgerSha, '回滚后父账本必须与调用前逐字节相同')
  assert.equal(after.workspaceSha, before.workspaceSha)
  assert.equal(after.childTree, before.childTree, '子目录必须搬回原位')
  assert.equal(existsSync(world.childDir), true)
  assert.deepEqual(after.projcache, [true, true, true])

  const { events, frames } = readEvents(world.parentLedger)
  assert.equal(frames.length, 3)
  assert.equal(events.filter((event) => event.type === 'subagent/catalog').length, 1, '回滚后原事件必须回来')
  assert.equal(events.filter((event) => event.type === 'plugin:x-removed/subagent-catalog').length, 0)
})

test('备份里有账本/子目录/workspace.json/SHA256SUMS/REPORT,哈希对得上', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))
  const originalLedger = hashFile(world.parentLedger)
  const originalWorkspace = hashFile(world.workspaceJson)

  const { outcome } = purge(world)

  const ledgerBackup = join(outcome.backupPath, 'ledgers', 'session.v4.jsonl.zstd')
  assert.equal(hashFile(ledgerBackup), originalLedger, '账本备份必须与原件逐字节相同')
  assert.equal(hashFile(join(outcome.backupPath, 'workspace.json')), originalWorkspace)

  const sums = readFileSync(join(outcome.backupPath, 'SHA256SUMS.txt'), 'utf8').trim().split('\n')
  const files = listFiles(outcome.backupPath)
    .filter((entry) => entry !== 'SHA256SUMS.txt' && entry !== 'REPORT.txt')
  assert.equal(sums.length, files.length)
  assert.equal(sums.some((line) => line.endsWith('ledgers/session.v4.jsonl.zstd')), true)
  assert.equal(sums.some((line) => line.endsWith(`child/${CHILD_ID}/notes/todo.md`)), true)
  for (const line of sums) {
    const [digest, target] = line.split(/\s{2}/)
    assert.equal(digest, hashFile(join(outcome.backupPath, target)), `SHA256SUMS 行不可信:${target}`)
  }

  const report = readFileSync(join(outcome.backupPath, 'REPORT.txt'), 'utf8')
  assert.equal(report.includes(CHILD_ID), true)
  assert.equal(report.includes('catalogEntries: 1; neutralized: 1'), true)
  assert.equal(report.includes('verification:'), true)
})

test('stampDir 命名 <yymmdd-HHmmss>_subagent-purge,同秒冲突加序号', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'meru-purge-stamp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const now = new Date(2026, 10, 28, 18, 4, 53)
  assert.equal(stampDir(root, now), '261128-180453_subagent-purge')
  assert.equal(stampDir('', now), '261128-180453_subagent-purge')

  mkdirSync(join(root, '261128-180453_subagent-purge'))
  assert.equal(stampDir(root, now), '261128-180453-2_subagent-purge')
  mkdirSync(join(root, '261128-180453-2_subagent-purge'))
  assert.equal(stampDir(root, now), '261128-180453-3_subagent-purge')
})

test('父账本不存在 → E_RM_LEDGER_MISSING,零写入', (t) => {
  const world = makeWorld()
  t.after(() => rmSync(world.root, { recursive: true, force: true }))
  const before = snapshot(world)

  const plan = planPurge({
    parentLedger: join(world.root, 'sessions', '--C-tmp-ws--', 'session-gone', 'session.v4.jsonl.zstd'),
    childDir: world.childDir,
    childId: CHILD_ID,
    workspaceJson: world.workspaceJson,
    projcacheDir: world.projcacheDir,
  })

  assert.equal(plan.ok, false)
  assert.equal(plan.code, 'E_RM_LEDGER_MISSING')
  assert.equal(typeof plan.reason, 'string')
  assert.deepEqual(snapshot(world), before)
})
