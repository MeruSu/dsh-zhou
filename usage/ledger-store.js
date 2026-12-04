/**
 * meru-usage 账本:只记 token(四桶),不记任何金额字段。
 *
 * 存储:$DSH_HOME/storages/meru-usage/ledger.json
 *   { version: 1, updatedAt, days: { 'YYYY-MM-DD': { [sessionId]: { calls: { [key]: [input, output, cacheRead, cacheWrite, atMs, model] } } } } }
 *
 * 口径:
 *  - total = input + output + cacheRead + cacheWrite(reasoning 已含在 output,不另加);
 *  - 同一会话同一 (turn, step) 的多份 usage 是替换而非累加,键 `t<turn>:s<step>` 覆盖旧值;
 *  - 实时流没有 (turn, step) 时,键 =(provider, model, 四桶)+ 10 秒窗口,
 *    同一份 usage 的重复投递只留一份(与 cost-meter 的指纹窗同宽);
 *  - 会话总量必须跨天相加;无 sessionId 的后台调用只进日/月总计;
 *  - 写入走临时文件 + fsync + rename,读取只认 version === 1。
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const LEDGER_VERSION = 1
/** 历史 seed 的 schema 版本;只认 1。 */
export const HISTORY_SEED_VERSION = 1
export const USAGE_DEDUP_WINDOW_MS = 10_000
/** 热力图默认宽度:53 周(含本周),与 GitHub 贡献图一列一周对齐。 */
export const HEATMAP_WEEKS = 53

const BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite']

let hostHomeResolver = null
try {
  const module = await import('@deepseek-ai/dsh-home-paths')
  if (typeof module.resolveDshHome === 'function') hostHomeResolver = module.resolveDshHome
} catch {
  // 宿主未提供该包(单测/裸 node)时按 $DSH_HOME / ~/.dsh 兜底。
}

/** 解析宿主 home:优先宿主包,其次 $DSH_HOME,最后 ~/.dsh。 */
export function resolveDshHome() {
  if (hostHomeResolver !== null) {
    try {
      const resolved = hostHomeResolver()
      if (typeof resolved === 'string' && resolved.length > 0) return resolved
    } catch {
      // 落到环境变量兜底。
    }
  }
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/** 账本目录:$DSH_HOME/storages/meru-usage。 */
export function resolveLedgerDir(home = resolveDshHome()) {
  return join(home, 'storages', 'meru-usage')
}

/** 账本文件:$DSH_HOME/storages/meru-usage/ledger.json。 */
export function resolveLedgerPath(home = resolveDshHome()) {
  return join(resolveLedgerDir(home), 'ledger.json')
}

/**
 * 历史 seed 文件:数据层 `<DSH_HOME>/storages/meru-usage/history-seed.json`。
 * 只作为「一次性导入源」——导入后历史日就落进账本的 `backfill`,之后不再依赖它。
 * 绝不随包分发:包里带 seed 会把开发机的历史塞给每一个安装者。
 */
export function resolveHistorySeedPath(home = resolveDshHome()) {
  return join(resolveLedgerDir(home), 'history-seed.json')
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function ratioOf(value) {
  const n = finiteNumber(value, 0)
  return n < 0 ? 0 : n > 1 ? 1 : n
}

/**
 * 只读加载历史 seed。文件不存在、JSON 解析失败、版本不符都静默降级为 null,
 * 绝不让插件因为历史数据起不来。
 */
export function loadHistorySeed(file = resolveHistorySeedPath()) {
  let parsed = null
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  if (parsed.version !== HISTORY_SEED_VERSION) return null
  if (parsed.days === null || typeof parsed.days !== 'object') return null
  const days = {}
  for (const [date, value] of Object.entries(parsed.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    if (value === null || typeof value !== 'object') continue
    days[date] = {
      total: Math.max(0, Math.round(finiteNumber(value.total, 0))),
      hitRate: ratioOf(value.hitRate),
      approx: value.approx !== false,
    }
  }
  const sessions = {}
  const rawSessions = parsed.sessions !== null && typeof parsed.sessions === 'object' ? parsed.sessions : {}
  for (const [prefix, value] of Object.entries(rawSessions)) {
    if (value === null || typeof value !== 'object') continue
    sessions[prefix] = {
      sessionId: typeof value.sessionId === 'string' && value.sessionId.length > 0 ? value.sessionId : null,
      title: typeof value.title === 'string' ? value.title : '',
      total: Math.max(0, Math.round(finiteNumber(value.total, 0))),
      hitRate: ratioOf(value.hitRate),
    }
  }
  const coverage = parsed.coverage !== null && typeof parsed.coverage === 'object'
    ? {
        from: typeof parsed.coverage.from === 'string' ? parsed.coverage.from : '',
        to: typeof parsed.coverage.to === 'string' ? parsed.coverage.to : '',
        dayCount: Math.max(0, Math.round(finiteNumber(parsed.coverage.dayCount, 0))),
      }
    : null
  const totals = parsed.totals !== null && typeof parsed.totals === 'object'
    ? {
        days: Math.max(0, Math.round(finiteNumber(parsed.totals.days, Object.keys(days).length))),
        sessions: Math.max(0, Math.round(finiteNumber(parsed.totals.sessions, Object.keys(sessions).length))),
      }
    : { days: Object.keys(days).length, sessions: Object.keys(sessions).length }
  return {
    source: typeof parsed.source === 'string' ? parsed.source : '',
    generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : '',
    coverage,
    days,
    sessions,
    unmatched: Array.isArray(parsed.unmatched)
      ? parsed.unmatched
          .filter(item => item !== null && typeof item === 'object')
          .map(item => ({
            prefix: typeof item.prefix === 'string' ? item.prefix : '',
            title: typeof item.title === 'string' ? item.title : '',
          }))
      : [],
    totals,
  }
}

function tokenOf(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 把任意 token 形状(内部四个桶名)规整成四桶。 */
export function bucketsOf(usage) {
  const source = usage !== null && typeof usage === 'object' ? usage : {}
  return {
    input: tokenOf(source.input),
    output: tokenOf(source.output),
    cacheRead: tokenOf(source.cacheRead),
    cacheWrite: tokenOf(source.cacheWrite),
  }
}

/** 宿主 llm/stream 的 usage 块(usage.*Tokens)映射成四桶。 */
export function bucketsFromStreamUsage(usage) {
  const source = usage !== null && typeof usage === 'object' ? usage : {}
  return {
    input: tokenOf(source.inputTokens),
    output: tokenOf(source.outputTokens),
    cacheRead: tokenOf(source.cacheReadTokens),
    cacheWrite: tokenOf(source.cacheWriteTokens),
  }
}

/** total = 四桶之和;reasoning 已含在 output,不加。 */
export function totalUsageTokens(usage) {
  const source = usage !== null && typeof usage === 'object' ? usage : {}
  return BUCKETS.reduce((sum, key) => sum + tokenOf(source[key]), 0)
}

const formatters = new Map()

function formatterOf(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.trim().length === 0) return null
  const key = timeZone.trim()
  if (!formatters.has(key)) {
    let formatter = null
    try {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: key,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
    } catch {
      formatter = null
    }
    formatters.set(key, formatter)
  }
  return formatters.get(key)
}

function pad(n) {
  return String(n).padStart(2, '0')
}

/** 把毫秒时刻按给定时区(缺省本地)折成 YYYY-MM-DD。 */
export function dateKeyInTz(atMs, timeZone) {
  const time = Number.isFinite(atMs) ? atMs : Date.now()
  const formatter = formatterOf(timeZone)
  if (formatter !== null) {
    const parts = formatter.formatToParts(new Date(time))
    const get = type => parts.find(part => part.type === type)?.value ?? ''
    const year = get('year')
    const month = get('month')
    const day = get('day')
    if (year.length === 4 && month.length === 2 && day.length === 2) return `${year}-${month}-${day}`
  }
  const date = new Date(time)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 一个月里的每一天 YYYY-MM-DD;非法月份返回 []。 */
export function monthDates(month) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(typeof month === 'string' ? month : '')
  if (match === null) return []
  const year = Number(match[1])
  const index = Number(match[2])
  const count = new Date(Date.UTC(year, index, 0)).getUTCDate()
  return Array.from({ length: count }, (_, offset) => `${match[1]}-${match[2]}-${pad(offset + 1)}`)
}

function emptyTotals() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

function addInto(target, entry) {
  target.calls += 1
  target.input += entry[0]
  target.output += entry[1]
  target.cacheRead += entry[2]
  target.cacheWrite += entry[3]
  target.total += entry[0] + entry[1] + entry[2] + entry[3]
}

function sessionKey(sessionId, key) {
  return sessionId + '\u0000' + key
}

function liveDay(date, row) {
  return {
    date,
    total: row === undefined ? 0 : row.total,
    calls: row === undefined ? 0 : row.calls,
    input: row === undefined ? 0 : row.input,
    output: row === undefined ? 0 : row.output,
    cacheRead: row === undefined ? 0 : row.cacheRead,
    cacheWrite: row === undefined ? 0 : row.cacheWrite,
  }
}

/**
 * 历史日只有 total + 命中率,拆成四桶:
 * input = round(total*(1-hitRate)),cacheRead 吃掉取整残差,保证四桶之和 == total。
 */
function seededDay(date, seedDay) {
  const total = Math.max(0, Math.round(seedDay.total))
  const input = Math.round(total * (1 - seedDay.hitRate))
  return {
    date,
    total,
    calls: 0,
    input,
    output: 0,
    cacheRead: total - input,
    cacheWrite: 0,
    approx: true,
  }
}

/**
 * 会话 id 归一化:去掉开头的 `session-` / `core-` 前缀(可叠加,循环剥离)。
 * 数据源可能存裸 id、也可能带前缀,比较前两边都归一化。
 */
function normalizeSessionId(id) {
  let value = typeof id === 'string' ? id : ''
  let stripped = true
  while (stripped) {
    stripped = false
    for (const prefix of ['session-', 'core-']) {
      if (value.startsWith(prefix)) {
        value = value.slice(prefix.length)
        stripped = true
      }
    }
  }
  return value
}

export class UsageLedger {
  constructor(file, options = {}) {
    this.path = file
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.scheduleMs = Number.isFinite(options.scheduleMs) ? options.scheduleMs : 250
    this.logger = options.logger ?? console
    this.historySeedPath = typeof options.historySeedPath === 'string' && options.historySeedPath.length > 0
      ? options.historySeedPath
      : resolveHistorySeedPath()
    this.history = loadHistorySeed(this.historySeedPath)
    this.data = { version: LEDGER_VERSION, updatedAt: 0, days: {}, backfill: null, scan: null }
    this.index = new Map()
    this.timer = null
    this.closed = false
    this.load()
    /* 历史日账一次性并入账本:之后只认账本里的 backfill,外部 seed 文件只是导入源。 */
    this.importBackfill()
  }

  static open(options = {}) {
    const file = typeof options.file === 'string' && options.file.length > 0 ? options.file : resolveLedgerPath(options.home)
    const settings = { scheduleMs: options.scheduleMs, logger: options.logger }
    if (options.now !== undefined) settings.now = options.now
    if (typeof options.historySeedPath === 'string') settings.historySeedPath = options.historySeedPath
    return new UsageLedger(file, settings)
  }

  load() {
    let parsed = null
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') this.quarantine(error)
      this.rebuildIndex()
      return
    }
    if (parsed !== null && typeof parsed === 'object' && parsed.version === LEDGER_VERSION && parsed.days !== null && typeof parsed.days === 'object') {
      this.data = {
        version: LEDGER_VERSION,
        updatedAt: Number(parsed.updatedAt) || 0,
        days: parsed.days,
        backfill: parsed.backfill !== null && typeof parsed.backfill === 'object' ? parsed.backfill : null,
        scan: parsed.scan !== null && typeof parsed.scan === 'object' ? parsed.scan : null,
      }
    } else {
      this.quarantine(new Error('unsupported ledger format'))
    }
    this.rebuildIndex()
  }

  quarantine(error) {
    try {
      renameSync(this.path, `${this.path}.corrupt-${Date.now()}`)
    } catch {
      // 文件不存在或无法改名时直接重新开始。
    }
    this.logger.warn?.(`[meru-usage] 账本不可用,已隔离旧文件并重新开始:${String(error?.message ?? error)}`)
  }

  rebuildIndex() {
    this.index = new Map()
    for (const [date, sessions] of Object.entries(this.data.days)) {
      for (const [sessionId, record] of Object.entries(sessions)) {
        for (const key of Object.keys(record?.calls ?? {})) this.index.set(sessionKey(sessionId, key), date)
      }
    }
  }

  identityKey({ buckets, turn, step, provider, model, time }) {
    if (Number.isFinite(turn) && Number.isFinite(step)) return `t${turn}:s${step}`
    const window = Math.floor(time / USAGE_DEDUP_WINDOW_MS)
    const providerKey = String(provider ?? '').toLowerCase()
    const modelKey = String(model ?? '')
    return `f:${providerKey}:${modelKey}:${buckets.input}:${buckets.output}:${buckets.cacheRead}:${buckets.cacheWrite}:${window}`
  }

  /**
   * 记一笔 usage。同 (会话, 身份键) 的旧条目先删再加,所以重复投递是替换而非累加。
   * @returns {{date:string, sessionId:string, key:string, replaced:boolean}|null}
   */
  account(usage, details = {}) {
    if (this.closed) return null
    const buckets = bucketsOf(usage)
    if (buckets.input + buckets.output + buckets.cacheRead + buckets.cacheWrite === 0) return null
    const time = Number.isFinite(details.atMs) ? details.atMs : this.now()
    const sessionId = typeof details.sessionId === 'string' ? details.sessionId : ''
    const key = this.identityKey({ buckets, turn: details.turn, step: details.step, provider: details.provider, model: details.model, time })
    const previousDate = this.index.get(sessionKey(sessionId, key))
    const replaced = previousDate !== undefined
    if (replaced) this.removeEntry(previousDate, sessionId, key)
    const date = dateKeyInTz(time, details.tz)
    const daySessions = this.data.days[date] ?? (this.data.days[date] = {})
    const record = daySessions[sessionId] ?? (daySessions[sessionId] = { calls: {} })
    record.calls[key] = [buckets.input, buckets.output, buckets.cacheRead, buckets.cacheWrite, time, String(details.model ?? '')]
    this.index.set(sessionKey(sessionId, key), date)
    this.scheduleWrite()
    return { date, sessionId, key, replaced }
  }

  removeEntry(date, sessionId, key) {
    const day = this.data.days[date]
    const record = day?.[sessionId]
    if (record === undefined || record.calls[key] === undefined) return
    delete record.calls[key]
    if (Object.keys(record.calls).length === 0) delete day[sessionId]
    if (Object.keys(day).length === 0) delete this.data.days[date]
    this.index.delete(sessionKey(sessionId, key))
  }

  /**
   * 会话 id 归一化:去掉开头的 `session-` / `core-` 前缀(可叠加,循环剥离)。
   * 数据源存的可能是裸 id、也可能带前缀,比较前两边都要归一化。
   */
  /**
   * 把外部历史 seed 一次性并入账本(`this.data.backfill`),之后读侧只认账本。
   * 已经是 backfill 的账本直接跳过;seed 不可用也跳过。**并入 ≠ 相加**:
   * 日层与会话层各自与实时取 max,重叠日绝不两份相加。
   */
  importBackfill() {
    if (this.data.backfill !== null) return false
    const seed = this.history
    if (seed === null) return false
    this.data.backfill = {
      importedAt: this.now(),
      source: seed.source,
      generatedAt: seed.generatedAt,
      coverage: seed.coverage,
      totals: seed.totals ?? null,
      days: seed.days ?? {},
      sessions: seed.sessions ?? {},
      unmatched: Array.isArray(seed.unmatched) ? seed.unmatched : [],
    }
    this.flush()
    return true
  }

  /** 账本里的历史日表;老账本还没并入时退回外部 seed(只读,不写)。 */
  historyDays() {
    if (this.data.backfill !== null) return this.data.backfill.days ?? null
    return this.history === null ? null : this.history.days
  }

  historySessions() {
    if (this.data.backfill !== null) return this.data.backfill.sessions ?? {}
    return this.history === null ? {} : this.history.sessions
  }

  /** 现扫日志得到的会话总量(由 recalibrate 写入);只纠正会话统计,不动日账。 */
  scannedSessionTotal(sessionId) {
    const scan = this.data.scan
    if (scan === null || typeof sessionId !== 'string' || sessionId.length === 0) return 0
    const sessions = scan.sessions ?? {}
    if (Object.prototype.hasOwnProperty.call(sessions, sessionId)) {
      return Math.max(0, Math.round(finiteNumber(sessions[sessionId]?.total, 0)))
    }
    const target = normalizeSessionId(sessionId)
    if (target.length === 0) return 0
    for (const [id, entry] of Object.entries(sessions)) {
      if (normalizeSessionId(id) === target) return Math.max(0, Math.round(finiteNumber(entry?.total, 0)))
    }
    return 0
  }

  /**
   * 用「现扫」结果覆盖会话统计(不动 `days`、不动 `backfill`)。
   * 口径与账本一致:四桶相加;`hitRate = cacheRead/(input+cacheRead)`。
   */
  applyScan(result) {
    const sessions = {}
    for (const [id, entry] of Object.entries(result?.sessions ?? {})) {
      const total = Math.max(0, Math.round(finiteNumber(entry?.total, 0)))
      if (total === 0) continue
      sessions[id] = {
        total,
        input: Math.max(0, Math.round(finiteNumber(entry?.input, 0))),
        output: Math.max(0, Math.round(finiteNumber(entry?.output, 0))),
        cacheRead: Math.max(0, Math.round(finiteNumber(entry?.cacheRead, 0))),
        cacheWrite: Math.max(0, Math.round(finiteNumber(entry?.cacheWrite, 0))),
        calls: Math.max(0, Math.round(finiteNumber(entry?.calls, 0))),
        hitRate: entry?.hitRate === null || entry?.hitRate === undefined ? null : ratioOf(entry.hitRate),
      }
    }
    this.data.scan = {
      generatedAt: this.now(),
      files: Math.max(0, Math.round(finiteNumber(result?.files, 0))),
      bytes: Math.max(0, Math.round(finiteNumber(result?.bytes, 0))),
      durationMs: Math.max(0, Math.round(finiteNumber(result?.durationMs, 0))),
      errorCount: Array.isArray(result?.errors) ? result.errors.length : 0,
      sessions,
    }
    this.flush()
    return this.data.scan
  }

  /** 现扫状态(给界面/校准接口回显)。 */
  scanStatus() {
    const scan = this.data.scan
    if (scan === null) {
      return { available: false, generatedAt: null, sessions: 0, files: 0, bytes: 0, durationMs: 0, errorCount: 0 }
    }
    return {
      available: true,
      generatedAt: Number(scan.generatedAt) || null,
      sessions: Object.keys(scan.sessions ?? {}).length,
      files: Math.max(0, Math.round(finiteNumber(scan.files, 0))),
      bytes: Math.max(0, Math.round(finiteNumber(scan.bytes, 0))),
      durationMs: Math.max(0, Math.round(finiteNumber(scan.durationMs, 0))),
      errorCount: Math.max(0, Math.round(finiteNumber(scan.errorCount, 0))),
    }
  }

  historicalSessionTotal(sessionId) {
    const sessions = this.historySessions()
    if (sessionId.length === 0) return 0
    const target = normalizeSessionId(sessionId)
    if (target.length === 0) return 0
    let best = 0
    for (const [prefix, entry] of Object.entries(sessions)) {
      const full = normalizeSessionId(entry.sessionId)
      const key = normalizeSessionId(prefix)
      const matched = (full.length > 0 && (full === target || full.startsWith(target)))
        || (key.length > 0 && (target === key || target.startsWith(key)))
      if (matched && entry.total > best) best = entry.total
    }
    return best
  }

  /**
   * 一个会话跨天相加的 token 总计;includeSubagents 时并入 `<sessionId>/…` 子会话。
   * `total = max(recorded, historical, scanned)`,三者永不相加;approx 表示含补算成分。
   */
  readSessionUsage(sessionId, options = {}) {
    const target = typeof sessionId === 'string' ? sessionId : ''
    const includeSubagents = options?.includeSubagents === true
    const result = { sessionId: target, ...emptyTotals(), byModel: {} }
    if (target.length === 0) {
      return { ...result, recorded: 0, historical: 0, scanned: 0, total: 0, approx: false }
    }
    const prefix = target + '/'
    for (const day of Object.values(this.data.days)) {
      for (const [id, record] of Object.entries(day)) {
        if (id !== target && !(includeSubagents && id.startsWith(prefix))) continue
        for (const entry of Object.values(record?.calls ?? {})) {
          addInto(result, entry)
          const model = typeof entry[5] === 'string' && entry[5].length > 0 ? entry[5] : 'unknown'
          const bucket = result.byModel[model] ?? (result.byModel[model] = emptyTotals())
          addInto(bucket, entry)
        }
      }
    }
    const recorded = result.total
    const historical = this.historicalSessionTotal(target)
    const scanned = this.scannedSessionTotal(target)
    return {
      ...result,
      recorded,
      historical,
      scanned,
      total: Math.max(recorded, historical, scanned),
      approx: historical > 0 || scanned > 0,
    }
  }

  /** 历史账本(已并入的部分优先;老账本没并入时退回外部 seed)。不写账本。 */
  readHistory() {
    const backfill = this.data.backfill
    const seed = this.history
    const source = backfill !== null
      ? { source: backfill.source, generatedAt: backfill.generatedAt, coverage: backfill.coverage, totals: backfill.totals, days: backfill.days ?? {}, sessions: backfill.sessions ?? {}, unmatched: backfill.unmatched ?? [] }
      : seed === null ? null : seed
    if (source === null) return { available: false }
    return {
      available: true,
      coverage: source.coverage,
      totals: source.totals,
      days: Object.entries(source.days)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([date, day]) => ({ date, total: day.total, hitRate: day.hitRate, approx: day.approx })),
      sessions: Object.entries(source.sessions).map(([prefix, session]) => ({
        prefix,
        sessionId: session.sessionId,
        title: session.title,
        total: session.total,
        hitRate: session.hitRate,
      })),
      unmatched: (source.unmatched ?? []).map(item => ({ ...item })),
    }
  }

  /**
   * 某月每天的 token 用量;按 tz(缺省本地)重新归日,零用量日也返回。
   * 传了 day 时只返回那一天的会话明细(该月之外按零值返回,不抛错)。
   */
  readCalendar(month, timeZone, day) {
    const dates = monthDates(month)
    if (dates.length === 0) throw new Error('invalid month')
    if (typeof day === 'string' && day.length > 0) return this.readCalendarDay(month, timeZone, day, dates)
    const days = new Map(dates.map(date => [date, { date, ...emptyTotals(), sessions: 0 }]))
    const seen = new Map(dates.map(date => [date, new Set()]))
    for (const dayBucket of Object.values(this.data.days)) {
      for (const [id, record] of Object.entries(dayBucket)) {
        for (const entry of Object.values(record?.calls ?? {})) {
          const date = dateKeyInTz(entry[4], timeZone)
          const row = days.get(date)
          if (row === undefined) continue
          addInto(row, entry)
          if (id.length > 0) seen.get(date).add(id)
        }
      }
    }
    for (const row of days.values()) row.sessions = seen.get(row.date).size
    return { month, days: [...days.values()] }
  }

  /** 单日会话明细:当天每个会话一行,合计等于当天总量。 */
  readCalendarDay(month, timeZone, day, dates) {
    const detail = { month, date: day, ...emptyTotals(), sessions: [] }
    if (!dates.includes(day)) return detail
    const rows = new Map()
    for (const dayBucket of Object.values(this.data.days)) {
      for (const [id, record] of Object.entries(dayBucket)) {
        for (const entry of Object.values(record?.calls ?? {})) {
          if (dateKeyInTz(entry[4], timeZone) !== day) continue
          addInto(detail, entry)
          if (id.length === 0) continue
          let row = rows.get(id)
          if (row === undefined) {
            row = { sessionId: id, title: '', ...emptyTotals() }
            rows.set(id, row)
          }
          addInto(row, entry)
        }
      }
    }
    detail.sessions = [...rows.values()].sort((left, right) => right.total - left.total || left.sessionId.localeCompare(right.sessionId))
    return detail
  }

  /**
   * 热力图:最近 weeks 周(含本周)的按日总量,列=周、行=星期(周日起)。
   * 首列补齐到周日,末列补齐到本周六;未来日给 0(客户端画成空格)。
   * 每日带四桶(热力图浮层要算命中率),另给整年合计。
   * 历史 seed 存在时按「两个分区、各自权威、永不互加」合并:只有历史的日子整份用 seed,
   * 重叠日取 seed/live 中较大的整份,并在该日标 approx;返回体另带 history 可用性。
   * @returns {{startDate:string, endDate:string, days:Array<{date:string,total:number,calls:number,input:number,output:number,cacheRead:number,cacheWrite:number,approx?:boolean}>, max:number, total:number, totals:{total:number,input:number,output:number,cacheRead:number,cacheWrite:number}, history:{available:boolean, source:string|null, generatedAt:string|null, coverage:{from:string,to:string,dayCount:number}|null}}}
   */
  readHeatmap(timeZone, weeks, endDate) {
    const want = Number.isFinite(weeks) ? Math.floor(weeks) : HEATMAP_WEEKS
    const span = Math.min(HEATMAP_WEEKS, Math.max(4, want))
    const totals = new Map()
    for (const dayBucket of Object.values(this.data.days)) {
      for (const record of Object.values(dayBucket)) {
        for (const entry of Object.values(record?.calls ?? {})) {
          const date = dateKeyInTz(entry[4], timeZone)
          const row = totals.get(date) ?? { total: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
          row.input += entry[0]
          row.output += entry[1]
          row.cacheRead += entry[2]
          row.cacheWrite += entry[3]
          row.total += entry[0] + entry[1] + entry[2] + entry[3]
          row.calls += 1
          totals.set(date, row)
        }
      }
    }
    const today = typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate)
      ? endDate
      : dateKeyInTz(this.now(), timeZone)
    const endSeq = Math.floor(Date.parse(`${today}T00:00:00Z`) / 86_400_000)
    const endDow = new Date(endSeq * 86_400_000).getUTCDay()
    const lastSeq = endSeq + (6 - endDow)
    const firstSeq = lastSeq - span * 7 + 1
    const seedDays = this.historyDays()
    const historyMeta = this.data.backfill !== null
      ? { available: true, source: this.data.backfill.source, generatedAt: this.data.backfill.generatedAt, coverage: this.data.backfill.coverage }
      : this.history === null
        ? { available: false, source: null, generatedAt: null, coverage: null }
        : { available: true, source: this.history.source, generatedAt: this.history.generatedAt, coverage: this.history.coverage }
    const days = []
    const sum = { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    let max = 0
    for (let seq = firstSeq; seq <= lastSeq; seq += 1) {
      const date = new Date(seq * 86_400_000).toISOString().slice(0, 10)
      const row = totals.get(date)
      const liveTotal = row === undefined ? 0 : row.total
      const seedDay = seedDays !== null && Object.prototype.hasOwnProperty.call(seedDays, date) ? seedDays[date] : null
      let day
      if (seedDay !== null && (row === undefined || liveTotal === 0)) {
        // 只有历史:整份采用 seed。
        day = seededDay(date, seedDay)
      } else if (seedDay !== null && liveTotal > 0 && seedDay.total >= liveTotal) {
        // 重叠日:取两者中大的整份,绝不相加。
        day = seededDay(date, seedDay)
      } else {
        // 无历史,或重叠日实时更大:保留实时;重叠时标 approx。
        day = liveDay(date, row)
        if (seedDay !== null) day.approx = true
      }
      if (day.total > max) max = day.total
      sum.total += day.total
      sum.input += day.input
      sum.output += day.output
      sum.cacheRead += day.cacheRead
      sum.cacheWrite += day.cacheWrite
      days.push(day)
    }
    return { startDate: days[0].date, endDate: today, days, max, total: sum.total, totals: sum, history: historyMeta }
  }

  scheduleWrite() {
    if (this.closed || this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.scheduleMs)
    this.timer.unref?.()
  }

  /** 落盘:临时文件 + fsync + rename,断电不会留下半个 JSON。 */
  flush() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const payload = JSON.stringify({
      version: LEDGER_VERSION,
      updatedAt: this.now(),
      days: this.data.days,
      backfill: this.data.backfill ?? null,
      scan: this.data.scan ?? null,
    })
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const temporary = this.path + '.tmp'
      writeFileSync(temporary, payload)
      try {
        const handle = openSync(temporary, 'r+')
        fsyncSync(handle)
        closeSync(handle)
      } catch {
        // fsync 尽力而为。
      }
      renameSync(temporary, this.path)
    } catch (error) {
      this.logger.warn?.(`[meru-usage] 账本写入失败:${String(error?.message ?? error)}`)
    }
  }

  async close() {
    this.closed = true
    this.flush()
  }
}

export default UsageLedger
