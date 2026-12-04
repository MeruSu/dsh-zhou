/**
 * lib/chief/purge.js 的 catalog 字段名回归：v3 行用 `data.childId`，老行用 `data.id`。
 * 2026-11-30 事故：`eventId()` 只读 `data.id` → 真机上 `mps_remove` 永远返回
 * E_RM_NOT_SUBAGENT，这个工具从来没有成功删过一个子智能体。
 * 运行：node test\chief\purge-childid.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { planPurge } from '../../lib/chief/purge.js'

const PARENT_ID = 'session-parent-cid'
const CHILD_ID = '578c7206-9f50-4c7a-9c2e-c09726d7c74e'
const T0 = 1796021453000

function frameOf(events) {
  const text = events.map((event) => `${JSON.stringify(event)}\n`).join('')
  return zstdCompressSync(Buffer.from(text, 'utf8'))
}

function ledgerBytes(idField) {
  const header = { type: 'session', version: 4, id: PARENT_ID, createdAt: T0, cwd: 'C:\\tmp\\ws', isSeeded: false, delegationDepth: 0 }
  const catalog = {
    type: 'subagent/catalog',
    seq: 1,
    time: T0 + 1,
    data: idField === 'childId'
      ? { version: 3, childId: CHILD_ID, childCreatedAt: T0, mode: 'continuable', label: 'probe', name: 'probe-md' }
      : { id: CHILD_ID, parentSessionId: PARENT_ID, preset: 'temp', title: 'kid', createdAt: T0 },
  }
  const first = [header, { type: 'user/message', seq: 0, time: T0, data: { turn: 1, step: 0, message: { role: 'user', content: 'go' } } }]
  const second = [catalog, { type: 'step/start', seq: 2, time: T0 + 2, data: { turn: 1, step: 1 } }]
  const third = [{ type: 'step/end', seq: 3, time: T0 + 3, data: { turn: 1, step: 1 } }]
  return Buffer.concat([frameOf(first), frameOf(second), frameOf(third)])
}

function makeWorld(idField) {
  const root = mkdtempSync(join(tmpdir(), 'meru-purge-cid-'))
  const group = join(root, 'sessions', '--C-tmp-ws--')
  const parentDir = join(group, PARENT_ID)
  const childDir = join(group, CHILD_ID)
  mkdirSync(parentDir, { recursive: true })
  mkdirSync(childDir, { recursive: true })
  writeFileSync(join(parentDir, 'session.v4.jsonl.zstd'), ledgerBytes(idField))
  writeFileSync(join(childDir, 'session.v4.jsonl.zstd'), frameOf([{ type: 'session', version: 4, id: CHILD_ID, createdAt: T0 }]))
  const storages = join(root, 'storages')
  mkdirSync(storages, { recursive: true })
  const workspaceJson = join(storages, 'workspace.json')
  writeFileSync(workspaceJson, `${JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-1'], defaultWorkspaceId: 'ws-1', sessionIds: [CHILD_ID] },
    tables: { workspaces: { 'ws-1': { path: 'C:\\tmp\\ws', sessionIds: [CHILD_ID], pinnedSessionIds: [], archivedSessionIds: [] } } },
  }, null, 2)}\n`, 'utf8')
  const projcacheDir = join(storages, 'session_projcache')
  mkdirSync(join(projcacheDir, 'sessions'), { recursive: true })
  return { parentLedger: join(parentDir, 'session.v4.jsonl.zstd'), childDir, workspaceJson, projcacheDir }
}

test('v3 catalog rows carry the child id as data.childId', () => {
  const world = makeWorld('childId')
  const plan = planPurge({ parentLedger: world.parentLedger, childDir: world.childDir, childId: CHILD_ID, workspaceJson: world.workspaceJson, projcacheDir: world.projcacheDir })
  assert.equal(plan.ok, true, plan.reason)
  assert.equal(plan.catalogEntries, 1)
  assert.equal(plan.frames, 3)
})

test('older catalog rows that still use data.id keep working', () => {
  const world = makeWorld('id')
  const plan = planPurge({ parentLedger: world.parentLedger, childDir: world.childDir, childId: CHILD_ID, workspaceJson: world.workspaceJson, projcacheDir: world.projcacheDir })
  assert.equal(plan.ok, true, plan.reason)
  assert.equal(plan.catalogEntries, 1)
})

test('an id that has no catalog row is still refused as not-a-subagent', () => {
  const world = makeWorld('childId')
  const plan = planPurge({ parentLedger: world.parentLedger, childDir: world.childDir, childId: 'session-nobody', workspaceJson: world.workspaceJson, projcacheDir: world.projcacheDir })
  assert.equal(plan.ok, false)
  assert.equal(plan.code, 'E_RM_NOT_SUBAGENT')
})
