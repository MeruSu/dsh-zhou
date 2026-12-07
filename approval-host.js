// approval-router — v0.4.0
//
// 作用域：只接管宿主的「提权审批」。
// 普通工具调用不看、不判、不记 —— 那是宿主自己的沙箱管的。
// 全程只挂一个钩子：`approval/request`。
//
// 提权是模型主动申请的：工具调用带上 `sandbox_permissions` + `justification`，
// 宿主 dsh-sandbox 的 approveEscalation() 调 `ctx.approval.request()`，
// reason 形如「允许本次操作使用 workspace-write 权限：<理由>」（随语言变化）。
//
// 收到这样的 ask 之后按三级走：
//   规则层（rules.json）  allow → 直接放行 / deny → 直接拒绝 / ask → 问审批会话
//   审批会话              批 → 放行 / 拒 → 拒绝 / 拿不准 → 交用户
//   用户                  宿主自带的提权弹窗（next()）
//
// 这次重写的两处硬伤（0.3.0 就死在这里）：
//   1. 会话服务名。宿主注册的是 `sessionController`，不是 `sessionsApi`；
//      `ctx.get` 取不到时返回 undefined 而不抛，于是审批会话永远找不到。
//   2. 消息来源。跨会话消息的 kind 只有 `agent-message`（form 'relay'），
//      0.3.0 写的 `notice` 不在宿主的 MessageSourceMap 里。
// 另外 0.3.0 按英文前缀解析 reason，中文界面下直接解析失败 → 全部落到用户。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'

export const name = 'approval-host'
export const inject = []

const MODE_RE = /\b(danger-full-access|workspace-write|read-only)\b/
const MODES = ['danger-full-access', 'workspace-write', 'read-only']
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'run_shell', 'powershell'])
const PATH_KEYS = ['path', 'filePath', 'absolutePath', 'target', 'dest', 'destination', 'to', 'from', 'source', 'paths']
const REPLY_WINDOW_MS = 400

// ---------------------------------------------------------------- utilities

/** <DSH_HOME>，缺省 ~/.dsh。 */
export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** 规范化成绝对 Windows 路径；比较时统一小写。 */
export function normalizePath(input) {
  if (typeof input !== 'string') return null
  let value = input.trim()
  if (value === '') return null
  value = value.replace(/\//g, '\\')
  if (/^\\\\\?\\UNC\\/i.test(value)) value = `\\\\${value.slice(8)}`
  else if (/^\\\\\?\\/i.test(value)) value = value.slice(4)
  else if (/^\\\\\.\\/i.test(value)) value = value.slice(4)
  try {
    return path.win32.resolve(value)
  } catch {
    return null
  }
}

/**
 * glob → RegExp：大小写不敏感，`\` 与 `/` 等价。
 *
 * 语义由调用方决定，因为同一条规则的匹配对象不同：
 *   - 路径语义（pathMode）→ `**` 跨目录、`*` 不跨、`?` 单字符
 *   - 文本语义（!pathMode）→ `*` 就是"任意字符"，命令串里的 `/` 没有目录含义
 */
export function globToRegExp(glob, pathMode = true) {
  const source = String(glob).replace(/\\/g, '/')
  let out = ''
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '*' && source[i + 1] === '*') {
      out += '.*'
      i += 1
      if (pathMode && source[i + 1] === '/') i += 1
    } else if (ch === '*') out += pathMode ? '[^/]*' : '.*'
    else if (ch === '?') out += pathMode ? '[^/]' : '.'
    else out += ch.replace(/[.+^$()|[\]{}\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`, 'i')
}

const globCache = new Map()
export function matchGlob(glob, value, pathMode = true) {
  if (typeof value !== 'string' || value === '') return false
  const key = `${pathMode ? 1 : 0}|${glob}`
  let re = globCache.get(key)
  if (re === undefined) {
    re = globToRegExp(glob, pathMode)
    globCache.set(key, re)
  }
  return re.test(value.replace(/\\/g, '/'))
}

export function matchToolGlob(glob, tool) {
  return String(glob).split('|').some(part => matchGlob(part.trim(), tool, false))
}

/**
 * 从宿主的 reason 里认出「这是不是提权申请」，以及提到什么权限。
 *
 * string 只保证包含 mode 词（八种语言都把 `${mode}` 原样插进句子），
 * 冒号之后的部分是模型写的 justification。冒号可能是全角 `：`，按最后一个
 * 冒号切，避免要求里自带冒号时切一半。
 */
export function parseEscalation(reason) {
  if (typeof reason !== 'string' || reason.trim() === '') return null
  const hit = MODE_RE.exec(reason)
  if (hit === null) return null
  const rest = reason.slice(hit.index + hit[0].length)
  let justification = ''
  const cut = rest.search(/[:：]/)
  if (cut !== -1) justification = rest.slice(cut + 1).trim()
  return { mode: hit[1], justification }
}

export function parseJsonObject(raw) {
  if (raw === null || raw === undefined) return {}
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(String(raw))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function extractPaths(args) {
  if (args === null || typeof args !== 'object') return []
  const found = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '') found.push(normalizePath(value) ?? value)
  }
  for (const field of PATH_KEYS) {
    const value = args[field]
    if (typeof value === 'string') push(value)
    else if (Array.isArray(value)) for (const item of value) push(item)
  }
  return [...new Set(found)]
}

/** Session 的事件表；宿主没有这个方法时返回空表，绝不抛。 */
export function eventsOf(session) {
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

/** 从调用方会话的事件里回溯这一次 tool/call 的参数。 */
export function readCallArgs(session, callId) {
  if (typeof callId !== 'string' || callId === '') return { name: '', args: {} }
  const events = eventsOf(session)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    const data = event?.data ?? event
    if ((data?.type ?? event?.type) !== 'tool/call') continue
    if (String(data?.callId ?? '') !== callId) continue
    return {
      name: String(data?.name ?? ''),
      args: parseJsonObject(data?.arguments)
    }
  }
  return { name: '', args: {} }
}

/** 一条提权申请的全部事实。 */
export function evidenceOf(req, parsed) {
  const session = req?.agent?.session
  const { name, args } = readCallArgs(session, req?.callId)
  const tool = name !== '' ? name : String(req?.toolName ?? '')
  const shell = SHELL_TOOLS.has(tool)
  const requested = typeof args.sandbox_permissions === 'string' ? args.sandbox_permissions : parsed.mode
  return {
    callId: typeof req?.callId === 'string' ? req.callId : '',
    callerSessionId: typeof session?.id === 'string' ? session.id : '',
    tool,
    mode: MODES.includes(requested) ? requested : parsed.mode,
    justification: typeof args.justification === 'string' && args.justification.trim() !== ''
      ? args.justification.trim()
      : parsed.justification,
    paths: shell ? [] : extractPaths(args),
    command: shell ? String(args.command ?? args.cmd ?? args.script ?? '') : '',
    shell
  }
}

// -------------------------------------------------------------- rules model

export const DEFAULT_RULES = {
  version: 1,
  _comments: [
    '这些规则只用于「提权请求」（工具调用里带 sandbox_permissions 的那种），不用于普通命令。',
    '顺序：先看所有 deny（deny 永远优先），再看 allow，最后是没有命中的交审批会话。',
    '每条规则可选 mode（danger-full-access / workspace-write / read-only）；写了就只对这一档生效。',
    'type: tool 看工具名（可写 read|write）；path 看目标路径（要求这条申请里的每个路径都命中）；command 看 shell 命令文本；session 看发起会话 id。',
    'action: allow 直接放行这次提权；deny 直接拒绝（reason 会回给模型）；ask 跳过规则判断，直接问审批会话。',
    'approvers 按顺序问；写会话 id、唯一前缀，或 roster 里的唯一标题子串。为空 = 全部交给用户。',
    '改完保存即生效（约 200ms 内重载）；写坏了保留上一版并记 audit。'
  ],
  approvers: [],
  timeoutMs: 120000,
  rules: [
    {
      id: 'deny-windows-write',
      type: 'path',
      glob: 'C:\\Windows\\**',
      action: 'deny',
      reason: '系统目录不接受提权写入'
    },
    {
      id: 'deny-program-files-write',
      type: 'path',
      glob: 'C:\\Program Files*\\**',
      action: 'deny',
      reason: '程序安装目录不接受提权写入'
    }
  ]
}

export function validateRules(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('rules root must be an object')
  if (parsed.rules !== undefined && !Array.isArray(parsed.rules)) throw new Error('rules must be an array')
  const rules = (parsed.rules ?? []).map((rule, index) => {
    if (rule === null || typeof rule !== 'object') throw new Error(`rules[${index}] must be an object`)
    const type = rule.type ?? 'path'
    if (!['path', 'tool', 'command', 'session'].includes(type)) throw new Error(`rules[${index}].type must be path|tool|command|session`)
    if (typeof rule.glob !== 'string' || rule.glob === '') throw new Error(`rules[${index}].glob must be a non-empty string`)
    if (!['allow', 'deny', 'ask'].includes(rule.action)) throw new Error(`rules[${index}].action must be allow|deny|ask`)
    if (rule.mode !== undefined && !MODES.includes(rule.mode)) throw new Error(`rules[${index}].mode must be a sandbox mode`)
    return {
      id: typeof rule.id === 'string' && rule.id !== '' ? rule.id : `rule-${index}`,
      type,
      glob: rule.glob,
      action: rule.action,
      mode: typeof rule.mode === 'string' ? rule.mode : undefined,
      reason: typeof rule.reason === 'string' ? rule.reason : undefined
    }
  })
  return {
    rules,
    approvers: Array.isArray(parsed.approvers)
      ? parsed.approvers.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
      : [],
    timeoutMs: Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs >= 50 ? Math.floor(parsed.timeoutMs) : 120000
  }
}

/** 一条提权申请先用规则判一次。 */
export function judge(state, evidence) {
  const matches = (rule) => {
    if (rule.mode !== undefined && rule.mode !== evidence.mode) return false
    if (rule.type === 'tool') return matchToolGlob(rule.glob, evidence.tool)
    if (rule.type === 'session') return matchGlob(rule.glob, evidence.callerSessionId, false)
    if (rule.type === 'command') return evidence.command !== '' && matchGlob(rule.glob, evidence.command, false)
    if (evidence.paths.length === 0) return false
    return evidence.paths.every(item => matchGlob(rule.glob, item, true))
  }
  for (const rule of state.rules) {
    if (rule.action === 'deny' && matches(rule)) {
      return { kind: 'deny', ruleId: rule.id, reason: rule.reason ?? `denied by rule ${rule.id}` }
    }
  }
  for (const rule of state.rules) {
    if (rule.action !== 'allow' || !matches(rule)) continue
    return { kind: 'allow', ruleId: rule.id }
  }
  for (const rule of state.rules) {
    if (rule.action === 'ask' && matches(rule)) return { kind: 'ask', ruleId: rule.id }
  }
  return { kind: 'unmatched' }
}

// ------------------------------------------------------------------ replies

/** 只认独占一行、id 完全一致的 APPROVE / REJECT。 */
export function parseReply(text, requestId) {
  if (typeof text !== 'string' || requestId === undefined || requestId === null) return null
  const wants = String(requestId).trim().toLowerCase()
  if (wants === '') return null
  let approve = false
  let reject = null
  const idPattern = String(requestId).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const approveAnywhere = new RegExp(`\\bAPPROVE\\s+${idPattern}\\b`, 'i')
  const rejectAnywhere = new RegExp(`\\bREJECT\\s+${idPattern}\\b`, 'i')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    // 同一行同时出现批和拒 —— 当拿不准处理，别猜
    if (approveAnywhere.test(line) && rejectAnywhere.test(line)) return { decision: 'uncertain' }
    const ok = /^APPROVE\s+(\S+)$/i.exec(line)
    if (ok !== null && ok[1].toLowerCase() === wants) approve = true
    const no = /^REJECT\s+(\S+)(?:\s+(.*))?$/i.exec(line)
    if (no !== null && no[1].toLowerCase() === wants) reject = { reason: (no[2] ?? '').trim() }
  }
  if (approve && reject !== null) return { decision: 'uncertain' }
  if (approve) return { decision: 'approve' }
  if (reject !== null) return { decision: 'reject', reason: reject.reason }
  return null
}

function textOfMessage(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('')
}

function isRunning(agent) {
  const flag = agent?.running ?? agent?.inbox?.running
  return flag !== false
}

// ------------------------------------------------------- 审批指针（approver.json）

/** 审批指针文件：和 mainbrain.json 并排，`{ approverId, timeoutMs, enabled }`。 */
export function approverPath(home) {
  return path.join(home, 'session-core', 'approver.json')
}

/**
 * 读审批指针。文件在就听它的，读不了就退回 rules.json 的 approvers。
 * @returns {{status:'ok',id:string,timeoutMs?:number,enabled:boolean}|{status:'absent'}|{status:'unreadable',error:string}}
 */
export function readApproverPointer(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return { status: 'absent' }
    return { status: 'unreadable', error: String((error && error.message) || error) }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { status: 'unreadable', error: `invalid JSON: ${String((error && error.message) || error)}` }
  }
  const id = typeof parsed?.approverId === 'string' ? parsed.approverId.trim() : ''
  const timeoutMs = Number.isFinite(parsed?.timeoutMs) && parsed.timeoutMs >= 50
    ? Math.floor(parsed.timeoutMs)
    : undefined
  return { status: 'ok', id, ...(timeoutMs === undefined ? {} : { timeoutMs }), enabled: parsed?.enabled !== false }
}

// ------------------------------------------------------------------ router

export function createRouter(config = {}, deps = {}) {
  const home = dshHome()
  const rulesPath = config.rulesPath || path.join(home, 'approval-router', 'rules.json')
  const auditPath = config.auditPath || path.join(home, 'approval-router', 'audit.log')
  const pointerPath = config.approverPointer || approverPath(home)
  const now = deps.now ?? (() => new Date().toISOString())
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const controller = config.controller ?? deps.controller ?? (() => null)
  const replyWindow = Number.isFinite(config.replyWindowMs) && config.replyWindowMs > 0
    ? Math.floor(config.replyWindowMs)
    : REPLY_WINDOW_MS

  let state = { rules: [], approvers: [], timeoutMs: 120000, loaded: false, error: null }
  let seq = 0
  const pending = new Map()

  /**
   * 审批指针优先于 rules.json 的 approvers：文件里写了人就用文件里的人，
   * `enabled: false` 等于关掉第二级（只走规则层）。文件不在/读不了 → 保持 rules.json 的样子。
   */
  function applyPointer() {
    const pointer = readApproverPointer(pointerPath)
    state.pointer = pointer
    if (pointer.status !== 'ok') return pointer
    if (pointer.enabled === false) {
      state.approvers = []
      return pointer
    }
    if (pointer.id !== '') state.approvers = [pointer.id]
    if (pointer.timeoutMs !== undefined) state.timeoutMs = pointer.timeoutMs
    return pointer
  }

  function audit(entry) {
    const line = JSON.stringify({ v: 1, ts: now(), seq: ++seq, ...entry })
    try {
      fs.mkdirSync(path.dirname(auditPath), { recursive: true })
      fs.appendFileSync(auditPath, `${line}\n`, 'utf8')
    } catch {
      // 审计失败不能影响决策链路
    }
  }

  function load(initial) {
    let text
    try {
      text = fs.readFileSync(rulesPath, 'utf8')
    } catch (error) {
      if (initial) {
        try {
          fs.mkdirSync(path.dirname(rulesPath), { recursive: true })
          fs.writeFileSync(rulesPath, `${JSON.stringify(DEFAULT_RULES, null, 2)}\n`, 'utf8')
          const parsed = validateRules(DEFAULT_RULES)
          state = { ...state, ...parsed, loaded: true, error: null }
          applyPointer()
          audit({ outcome: 'rules-created', path: rulesPath, approvers: state.approvers.length, pointer: state.pointer?.status ?? 'absent' })
          return
        } catch {
          // 落盘失败就按「没有规则」走，全部交给审批会话/用户
        }
      }
      state.error = String(error?.message ?? error)
      audit({ outcome: 'reload-error', error: state.error, kept: state.loaded })
      return
    }
    try {
      const parsed = validateRules(JSON.parse(text))
      state = { ...state, ...parsed, loaded: true, error: null }
      applyPointer()
      audit({ outcome: 'reload-ok', rules: state.rules.length, approvers: state.approvers.length, pointer: state.pointer?.status ?? 'absent', approver: state.approvers[0] ?? '' })
    } catch (error) {
      state.error = String(error?.message ?? error)
      try {
        fs.writeFileSync(path.join(path.dirname(rulesPath), 'rules.bad.json'), text, 'utf8')
      } catch {
        // best effort
      }
      audit({ outcome: 'reload-error', error: state.error, kept: state.loaded })
    }
  }

  /** label → 会话 id。唯一匹配才算找到；有歧义一律当不可达。 */
  async function resolveLabel(service, label) {
    const wanted = String(label).trim()
    if (wanted === '' || typeof service?.list !== 'function') return null
    let result
    try {
      result = await service.list({}, undefined)
    } catch {
      result = null
    }
    const rows = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : []
    const idOf = row => String(row?.sessionId ?? '')
    const titleOf = row => String(row?.projections?.values?.title ?? row?.title ?? row?.name ?? '')
    const exact = rows.filter(row => idOf(row) === wanted)
    if (exact.length === 1) return wanted
    const prefixed = rows.filter(row => idOf(row).startsWith(wanted))
    if (prefixed.length === 1) return idOf(prefixed[0])
    const lower = wanted.toLowerCase()
    const named = rows.filter(row => titleOf(row).toLowerCase().includes(lower))
    if (named.length === 1) return idOf(named[0])
    if (exact.length + prefixed.length + named.length > 1) return null
    return /^session-[0-9a-z-]{4,}$/i.test(wanted) ? wanted : null
  }

  function envelope(payload) {
    const lines = [
      `[approval-router] 一次提权申请等你裁决（${Math.round(state.timeoutMs / 1000)}s 超时）。`,
      `requestId: ${payload.requestId}`,
      `发起会话: ${payload.callerSessionId === '' ? '未知' : payload.callerSessionId}`,
      `工具: ${payload.tool === '' ? '未知' : payload.tool}`,
      `申请提权到: ${payload.mode}`
    ]
    if (payload.paths.length > 0) lines.push(`目标: ${payload.paths.join(', ')}`)
    if (payload.command !== '') lines.push(`命令: ${payload.command}`)
    lines.push(`理由: ${payload.justification === '' ? '(模型没写)' : payload.justification}`)
    lines.push('')
    lines.push('规则文件里没有定论，所以问你。可以先看发起会话最近在干什么再判。')
    lines.push('答复必须独占一行：')
    lines.push(`  APPROVE ${payload.requestId}`)
    lines.push(`  REJECT ${payload.requestId} <一句理由>`)
    return lines.join('\n')
  }

  /** agent 上可能挂事件的几个位置，全都拿一遍（宿主版本不同，挂载点不一样）。 */
  function candidateSessions(agent) {
    const list = []
    const push = value => {
      if (value && typeof value.snapshotEvents === 'function' && list.indexOf(value) === -1) list.push(value)
    }
    push(agent?.session)
    push(agent?.session?.session)
    push(agent)
    return list
  }

  /** 注入前的基线：之后新增的事件才可能是答复。 */
  function eventsCount(agent) {
    let total = 0
    for (const session of candidateSessions(agent)) total += eventsOf(session).length
    return total
  }

  function timeOf(event) {
    const raw = event?.timestamp ?? event?.createdAt ?? event?.time
    if (typeof raw === 'number') return raw
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw)
      if (!Number.isNaN(parsed)) return parsed
    }
    return null
  }

  /**
   * 找审批人的答复。
   * 两条路：① 认得出我们注入的那条消息，取它之后最后一条 assistant 文本；
   * ② 认不出（宿主可能不回填 source、也可能 snapshot 里根本看不到未提交的消息）时，
   *    退化成“since 之后、正文里带 requestId 的 assistant 消息”——所以我们要求答复带 requestId。
   */
function replyAfter(agent, requestId, since, baseline = 0) {
    const events = []
    for (const session of candidateSessions(agent)) {
      for (const event of eventsOf(session)) events.push(event)
    }
    const messageOf = event => event?.data?.message ?? event?.message
    let start = -1
    for (let i = 0; i < events.length; i += 1) {
      if (messageOf(events[i])?.source?.busMessageId === requestId) start = i
    }
    const answers = []
    if (start !== -1) {
      for (let i = start + 1; i < events.length; i += 1) {
        const message = messageOf(events[i])
        if (message?.role !== 'assistant') continue
        const value = textOfMessage(message)
        if (value !== '') answers.push(value)
      }
    }
    if (answers.length === 0) {
      for (let i = 0; i < events.length; i += 1) {
        if (i < baseline) continue
        const message = messageOf(events[i])
        if (message?.role !== 'assistant') continue
        const at = timeOf(events[i])
        if (at !== null && at < since - 2000) continue
        const value = textOfMessage(message)
        if (value.includes(requestId)) answers.push(value)
      }
    }
    return {
      seen: start !== -1 || answers.length > 0,
      text: answers.length > 0 ? answers[answers.length - 1] : null
    }
  }

  async function askApprovers(payload, signal) {
    const service = controller()
    if (state.approvers.length === 0) return { decision: null, note: 'no-approver' }
    if (service === null || typeof service.resolveAgent !== 'function') return { decision: null, note: 'no-service' }
    const deadline = Date.now() + state.timeoutMs
    for (const label of state.approvers) {
      if (Date.now() >= deadline) break
      if (signal?.aborted === true) return { decision: null, note: 'cancelled' }
      const approverId = await resolveLabel(service, label)
      if (approverId === null) {
        audit({ ...baseAudit(payload), approver: label, verdict: 'unreachable' })
        continue
      }
      if (approverId === payload.callerSessionId) {
        audit({ ...baseAudit(payload), approver: approverId, verdict: 'skip-self' })
        continue
      }
      const started = Date.now()
      let agent = null
      try {
        const resolved = await service.resolveAgent(approverId)
        agent = resolved?.agent ?? resolved
      } catch {
        agent = null
      }
      if (agent === null || typeof agent?.followup !== 'function') {
        audit({ ...baseAudit(payload), approver: approverId, verdict: 'unreachable', ms: Date.now() - started })
        continue
      }
      const baseline = eventsCount(agent)
      try {
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: envelope(payload) }],
          source: {
            kind: 'agent-message',
            form: 'relay',
            senderSessionId: payload.callerSessionId === '' ? approverId : payload.callerSessionId,
            busMessageId: payload.requestId,
            hop: 1
          }
        })
      } catch {
        audit({ ...baseAudit(payload), approver: approverId, verdict: 'delivery-error', ms: Date.now() - started })
        continue
      }
      let outcome = null
      while (Date.now() < deadline) {
        if (signal?.aborted === true) {
          outcome = { note: 'cancelled' }
          break
        }
        const seen = replyAfter(agent, payload.requestId, started, baseline)
        if (seen.text !== null) {
          const parsed = parseReply(seen.text, payload.requestId)
          if (parsed !== null) {
            outcome = parsed
            break
          }
          if (!isRunning(agent)) {
            outcome = { decision: 'uncertain' }
            break
          }
        }
        await sleep(replyWindow)
      }
      const ms = Date.now() - started
      if (outcome?.decision === 'approve') {
        audit({ ...baseAudit(payload), approver: approverId, verdict: 'allowed-once', level: 'session', ms })
        return { decision: 'allowed-once', note: 'approver' }
      }
      if (outcome?.decision === 'reject') {
        audit({ ...baseAudit(payload), approver: approverId, verdict: 'rejected', level: 'session', ms, reason: outcome.reason ?? '' })
        return { decision: 'rejected', note: 'approver', reason: outcome.reason ?? '' }
      }
      audit({
        ...baseAudit(payload),
        approver: approverId,
        verdict: outcome === null ? 'timeout' : 'uncertain',
        level: 'session',
        ms
      })
      if (outcome === null) break
    }
    return { decision: null, note: 'no-decision' }
  }

  function baseAudit(payload) {
    return {
      requestId: payload.requestId,
      tool: payload.tool,
      callerSessionId: payload.callerSessionId,
      mode: payload.mode,
      target: payload.paths.join('|'),
      command: payload.command
    }
  }

  /** 唯一的钩子：approval/request。不是提权申请的一律 next()。 */
  async function onApprovalRequest(req, next) {
    const parsed = parseEscalation(req?.reason)
    if (parsed === null) return next()
    const evidence = evidenceOf(req, parsed)
    const payload = {
      requestId: evidence.callId !== '' ? evidence.callId : `ar-${randomUUID().slice(0, 8)}`,
      callerSessionId: evidence.callerSessionId,
      tool: evidence.tool,
      mode: evidence.mode,
      justification: evidence.justification,
      paths: evidence.paths,
      command: evidence.command
    }

    const verdict = judge(state, payload)
    if (verdict.kind === 'allow') {
      audit({ ...baseAudit(payload), verdict: 'allow', level: 'rule', ruleId: verdict.ruleId, ms: 0 })
      return 'allowed-once'
    }
    if (verdict.kind === 'deny') {
      audit({ ...baseAudit(payload), verdict: 'deny', level: 'rule', ruleId: verdict.ruleId, ms: 0, reason: verdict.reason })
      return 'rejected'
    }

    if (pending.has(payload.requestId)) return pending.get(payload.requestId)
    const task = (async () => {
      const started = Date.now()
      const outcome = await askApprovers(payload, req?.signal)
      if (outcome.decision === 'allowed-once') return 'allowed-once'
      if (outcome.decision === 'rejected') return 'rejected'
      audit({ ...baseAudit(payload), verdict: `to-user:${outcome.note}`, level: 'user', ms: Date.now() - started })
      return next()
    })()
    pending.set(payload.requestId, task)
    try {
      return await task
    } finally {
      pending.delete(payload.requestId)
    }
  }

  return {
    onApprovalRequest,
    load,
    audit,
    judge: evidence => judge(state, evidence),
    state: () => state,
    paths: () => ({ rulesPath, auditPath, pointerPath })
  }
}

// --------------------------------------------------------------- cordis entry

export function apply(ctx, config = {}) {
  const router = createRouter(config, {
    controller: () => {
      try {
        return ctx.get('sessionController', false) ?? null
      } catch {
        return null
      }
    }
  })
  router.load(true)

  const offApproval = ctx.on('approval/request', (req, next) => router.onApprovalRequest(req, next), { prepend: true })

  let watcher = null
  let pointerWatcher = null
  let timer = null
  try {
    fs.mkdirSync(path.dirname(router.paths().rulesPath), { recursive: true })
    watcher = fs.watch(path.dirname(router.paths().rulesPath), (_event, filename) => {
      if (filename !== null && String(filename) !== path.basename(router.paths().rulesPath)) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => router.load(false), 200)
    })
    watcher.on?.('error', () => {})
  } catch {
    watcher = null
  }

  // 审批指针改了也立刻生效：改 approver.json 是「换人」这个动作本身，不该等重启。
  try {
    const pointerPath = router.paths().pointerPath
    fs.mkdirSync(path.dirname(pointerPath), { recursive: true })
    pointerWatcher = fs.watch(path.dirname(pointerPath), (_event, filename) => {
      if (filename !== null && String(filename) !== path.basename(pointerPath)) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => router.load(false), 200)
    })
    pointerWatcher.on?.('error', () => {})
  } catch {
    pointerWatcher = null
  }

  return () => {
    if (timer !== null) clearTimeout(timer)
    for (const handle of [watcher, pointerWatcher]) {
      try {
        handle?.close()
      } catch {
        // ignore
      }
    }
    if (typeof offApproval === 'function') offApproval()
  }
}

export default { name, inject, apply }
