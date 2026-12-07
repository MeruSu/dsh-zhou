// approval-host（从 dsh-approval-router 并进来的提权审批）测试。
// 只跑纯逻辑：createRouter + 指针文件，不碰真 <DSH_HOME>，每个用例自己开临时目录。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createRouter,
  readApproverPointer,
  approverPath,
  parseEscalation,
  judge,
  validateRules
} from '../approval-host.js'

// ------------------------------------------------------------------ helpers

function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zhou-approval-'))
  process.env.DSH_HOME = home
  return home
}

function writeRules(home, value) {
  const dir = path.join(home, 'approval-router')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'rules.json'), typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8')
}

function writePointer(home, value) {
  fs.mkdirSync(path.join(home, 'session-core'), { recursive: true })
  fs.writeFileSync(approverPath(home), typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8')
}

function makeCaller({ callId = 'call_1', tool = 'write', args = {} } = {}) {
  const session = {
    id: 'session-caller',
    snapshotEvents: () => [
      { type: 'tool/call', data: { callId, toolName: tool, arguments: JSON.stringify(args) } }
    ]
  }
  return session
}

function makeApprover({ id = 'session-approver', reply = 'APPROVE call_1', replyOnly = true } = {}) {
  const events = []
  const agent = {
    running: true,
    session: { id, snapshotEvents: () => events },
    followup(message) {
      events.push({ type: 'user/message', data: { message } })
      if (reply !== undefined) {
        setTimeout(() => {
          events.push({
            type: 'assistant/message',
            data: { message: { role: 'assistant', content: [{ type: 'text', text: reply }] } }
          })
          agent.running = false
        }, 5)
      }
    }
  }
  if (replyOnly === false) agent.running = true
  return agent
}

function controllerOf(agents) {
  return () => ({
    async list() {
      return { items: Object.keys(agents).map(id => ({ sessionId: id, projections: { values: { title: id } } })) }
    },
    async resolveAgent(id) {
      return agents[id] === undefined ? undefined : { agent: agents[id] }
    }
  })
}

const escalation = (mode = 'workspace-write') => `允许本次操作使用 ${mode} 权限：写产物`

// -------------------------------------------------------------- 指针读取

test('approverPath：和 mainbrain.json 并排', () => {
  assert.equal(approverPath('C:\\home').endsWith(path.join('session-core', 'approver.json')), true)
})

test('readApproverPointer：文件不存在 → absent', () => {
  const home = tmpHome()
  assert.equal(readApproverPointer(approverPath(home)).status, 'absent')
})

test('readApproverPointer：坏 JSON → unreadable，不抛', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'session-core'), { recursive: true })
  fs.writeFileSync(approverPath(home), '{ nope', 'utf8')
  const pointer = readApproverPointer(approverPath(home))
  assert.equal(pointer.status, 'unreadable')
  assert.match(pointer.error, /invalid JSON/u)
})

test('readApproverPointer：读出 approverId / timeoutMs / enabled', () => {
  const home = tmpHome()
  writePointer(home, { approverId: 'session-auditor-begonia-lead', timeoutMs: 600000, enabled: true })
  const pointer = readApproverPointer(approverPath(home))
  assert.deepEqual(pointer, { status: 'ok', id: 'session-auditor-begonia-lead', timeoutMs: 600000, enabled: true })
})

// ------------------------------------------------------- 指针优先于规则文件

test('指针覆盖 rules.json 的 approvers 与 timeoutMs', () => {
  const home = tmpHome()
  writeRules(home, { rules: [], approvers: ['session-from-rules'], timeoutMs: 120000 })
  writePointer(home, { approverId: 'session-auditor-begonia-lead', timeoutMs: 600000 })
  const router = createRouter({}, { controller: () => null, replyWindowMs: 5 })
  router.load(true)
  const state = router.state()
  assert.deepEqual(state.approvers, ['session-auditor-begonia-lead'])
  assert.equal(state.timeoutMs, 600000)
})

test('指针 enabled:false → 第二级关闭，approvers 清空', () => {
  const home = tmpHome()
  writeRules(home, { rules: [], approvers: ['session-from-rules'] })
  writePointer(home, { approverId: 'session-auditor-begonia-lead', enabled: false })
  const router = createRouter({}, { controller: () => null, replyWindowMs: 5 })
  router.load(true)
  assert.deepEqual(router.state().approvers, [])
})

test('指针不存在时退回 rules.json 的 approvers', () => {
  const home = tmpHome()
  writeRules(home, { rules: [], approvers: ['session-from-rules'] })
  const router = createRouter({}, { controller: () => null, replyWindowMs: 5 })
  router.load(true)
  assert.deepEqual(router.state().approvers, ['session-from-rules'])
})

// ------------------------------------------------------------- 三级裁决

test('规则 allow：直接放行，不叫审批人', async () => {
  const home = tmpHome()
  writeRules(home, { rules: [{ type: 'path', glob: 'C:\\Meru\\**', action: 'allow' }] })
  writePointer(home, { approverId: 'session-approver' })
  const approver = makeApprover({})
  const router = createRouter({}, { controller: controllerOf({ 'session-approver': approver }), replyWindowMs: 5 })
  router.load(true)
  const caller = makeCaller({ args: { filePath: 'C:\\Meru\\out.txt', sandbox_permissions: 'workspace-write' } })
  const outcome = await router.onApprovalRequest(
    { agent: { session: caller }, toolName: 'write', callId: 'call_1', reason: escalation() },
    () => 'unavailable'
  )
  assert.equal(outcome, 'allowed-once')
  assert.equal(approver.session.snapshotEvents().length, 0)
})

test('指针指定的审批人批了 → allowed-once，level 记 session', async () => {
  const home = tmpHome()
  writeRules(home, { rules: [] })
  writePointer(home, { approverId: 'session-auditor-begonia-lead', timeoutMs: 3000 })
  const approver = makeApprover({ id: 'session-auditor-begonia-lead', reply: 'APPROVE call_1' })
  const router = createRouter({}, { controller: controllerOf({ 'session-auditor-begonia-lead': approver }), replyWindowMs: 5 })
  router.load(true)
  const caller = makeCaller({ args: { filePath: 'C:\\Meru\\out.txt', sandbox_permissions: 'workspace-write' } })
  const outcome = await router.onApprovalRequest(
    { agent: { session: caller }, toolName: 'write', callId: 'call_1', reason: escalation() },
    () => 'unavailable'
  )
  assert.equal(outcome, 'allowed-once')
  const entries = fs.readFileSync(router.paths().auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(entries.some(entry => entry.verdict === 'allowed-once' && entry.level === 'session'))
})

test('规则拒绝优先于一切：审批人根本不会被叫', async () => {
  const home = tmpHome()
  writeRules(home, { rules: [{ type: 'path', glob: 'C:\\Windows\\**', action: 'deny', reason: '系统目录' }] })
  writePointer(home, { approverId: 'session-approver' })
  const approver = makeApprover({})
  const router = createRouter({}, { controller: controllerOf({ 'session-approver': approver }), replyWindowMs: 5 })
  router.load(true)
  const caller = makeCaller({ args: { filePath: 'C:\\Windows\\a.dll', sandbox_permissions: 'danger-full-access' } })
  const outcome = await router.onApprovalRequest(
    { agent: { session: caller }, toolName: 'write', callId: 'call_1', reason: escalation('danger-full-access') },
    () => 'unavailable'
  )
  assert.equal(outcome, 'rejected')
  assert.equal(approver.session.snapshotEvents().length, 0)
})

test('不是提权申请（reason 里没有档位）→ 原样 next()', async () => {
  const home = tmpHome()
  writeRules(home, { rules: [] })
  const router = createRouter({}, { controller: () => null, replyWindowMs: 5 })
  router.load(true)
  const caller = makeCaller({ args: { filePath: 'C:\\Meru\\a.txt' } })
  let asked = false
  const outcome = await router.onApprovalRequest(
    { agent: { session: caller }, toolName: 'read', callId: 'call_1', reason: 'run npm install' },
    () => {
      asked = true
      return 'unavailable'
    }
  )
  assert.equal(asked, true)
  assert.equal(outcome, 'unavailable')
})

test('parseEscalation / judge 仍可用（并进来的实现没退步）', () => {
  assert.deepEqual(parseEscalation('允许本次操作使用 danger-full-access 权限：装 pnpm'), {
    mode: 'danger-full-access',
    justification: '装 pnpm'
  })
  const { rules } = validateRules({ rules: [{ type: 'command', glob: '**C:/Windows/**', action: 'deny' }] })
  const verdict = judge(
    { rules, approvers: [], timeoutMs: 1000 },
    { tool: 'pwsh', paths: [], command: "Set-Content -Path 'C:\\Windows\\a.txt'", mode: 'danger-full-access' }
  )
  assert.equal(verdict.kind, 'deny')
})
