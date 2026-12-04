/**
 * dsh-meru-usage 的 Host 面 Typert 清单。
 * 只有两个只读端点:单会话 token 总计、token 日历;没有任何金额/汇率/余额/额度方法。
 */

import { z } from './vendor/zod/index.js'

const count = z.number()

/** 宿主 typert 网关的 strict codec 形状(旧宿主读 schema,新宿主调 create())。 */
const strictCodec = (name, schema) => ({
  mode: 'strict',
  typeSymbol: 'dsh-meru-usage#' + name,
  schema,
  create: () => schema,
})

const counters = { calls: count, input: count, output: count, cacheRead: count, cacheWrite: count, total: count }

export const sessionUsageQuerySchema = z.object({
  sessionId: z.string().min(1).max(512).optional(),
  includeSubagents: z.boolean().optional(),
})

export const sessionUsageSchema = z.object({
  sessionId: z.string(),
  ...counters,
  /** 账本实时记账的总量(= 旧 total)。 */
  recorded: count.optional(),
  /** seed 里按完整 sessionId 或前缀匹配到的历史总量。 */
  historical: count.optional(),
  /** 现扫会话日志得到的会话总量(recalibrate 写入)。 */
  scanned: count.optional(),
  /** 该会话含补算成分(历史或现扫)。 */
  approx: z.boolean().optional(),
  byModel: z.record(z.string(), z.object({ ...counters })).optional(),
})

export const calendarQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  tz: z.string().min(1).max(64).optional(),
  /** 带 day 时只返回那一天的会话明细(不带 day 时返回整月网格)。 */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

export const calendarDaySchema = z.object({
  date: z.string(),
  ...counters,
  /** 当天有量的会话个数(数字,月网格用)。 */
  sessions: count,
})

export const usageCalendarSchema = z.object({
  month: z.string(),
  days: z.array(calendarDaySchema),
})

export const sessionUsageRowSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  ...counters,
})

/** 带 day 时 getCalendar 的返回:当天各会话明细。 */
export const calendarDayDetailSchema = z.object({
  month: z.string(),
  date: z.string(),
  ...counters,
  sessions: z.array(sessionUsageRowSchema),
})

/** getCalendar 的返回是二选一:整月网格,或单日会话明细。 */
export const usageCalendarResultSchema = z.union([usageCalendarSchema, calendarDayDetailSchema])

export const heatmapQuerySchema = z.object({
  tz: z.string().min(1).max(64).optional(),
  /** 周数:默认 53(近一年),范围 4..53。 */
  weeks: z.number().int().min(4).max(53).optional(),
  /** 截止日(YYYY-MM-DD),缺省=服务端当天。 */
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

export const usageHeatmapSchema = z.object({
  startDate: z.string(),
  endDate: z.string(),
  days: z.array(z.object({
    date: z.string(),
    total: count,
    calls: count,
    input: count,
    output: count,
    cacheRead: count,
    cacheWrite: count,
    /** 该日含历史成分:整份采用 seed,或与 seed 重叠但保留实时。 */
    approx: z.boolean().optional(),
  })),
  max: count,
  total: count,
  /** 整年四桶合计(浮层显示总命中率用)。 */
  totals: z.object({ total: count, input: count, output: count, cacheRead: count, cacheWrite: count }),
  /** 历史 seed 可用性;没有 seed 时 available=false,其余为 null。 */
  history: z.object({
    available: z.boolean(),
    source: z.string().nullable(),
    generatedAt: z.string().nullable(),
    coverage: z.object({ from: z.string(), to: z.string(), dayCount: count }).nullable(),
  }).optional(),
})

/** getHistory 的返回:seed 不可用时只有 { available:false }。 */
export const historyDaySchema = z.object({
  date: z.string(),
  total: count,
  hitRate: count,
  approx: z.boolean(),
})

export const historySessionSchema = z.object({
  prefix: z.string(),
  sessionId: z.string().nullable(),
  title: z.string(),
  total: count,
  hitRate: count,
})

export const historyUnmatchedSchema = z.object({
  prefix: z.string(),
  title: z.string(),
})

export const usageHistorySchema = z.union([
  z.object({ available: z.literal(false) }),
  z.object({
    available: z.literal(true),
    coverage: z.object({ from: z.string(), to: z.string(), dayCount: count }).nullable(),
    totals: z.object({ days: count, sessions: count }),
    days: z.array(historyDaySchema),
    sessions: z.array(historySessionSchema),
    unmatched: z.array(historyUnmatchedSchema),
  }),
])

/** 现扫状态(账本里 scan 块的摘要)。 */
export const scanStatusSchema = z.object({
  available: z.boolean(),
  generatedAt: count.nullable(),
  sessions: count,
  files: count,
  bytes: count,
  durationMs: count,
  errorCount: count,
})

export const recalibrateQuerySchema = z.object({
  /** 覆盖会话日志根目录(测试用);缺省 <home>/sessions。 */
  sessionsRoot: z.string().min(1).max(1024).optional(),
})

/** 校准结果:扫了什么、改了几个会话、每个会话改前改后。 */
export const recalibrateResultSchema = z.object({
  scannedAt: count,
  files: count,
  bytes: count,
  durationMs: count,
  sessions: count,
  errors: count,
  changed: z.array(z.object({ sessionId: z.string(), before: count, after: count })),
  status: scanStatusSchema,
})

export const TYPERT = {
  package: 'dsh-meru-usage',
  face: 'host',
  schemas: [],
  invocations: [
    {
      id: 'dsh-meru-usage#meruUsage/getSessionUsage',
      service: 'meruUsage',
      namespace: 'meruUsage',
      method: 'getSessionUsage',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'query', wire: 'query', source: 'json', codec: strictCodec('SessionUsageQuery', sessionUsageQuerySchema) }],
      result: strictCodec('SessionUsage', sessionUsageSchema),
    },
    {
      id: 'dsh-meru-usage#meruUsage/getCalendar',
      service: 'meruUsage',
      namespace: 'meruUsage',
      method: 'getCalendar',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'query', wire: 'query', source: 'json', codec: strictCodec('CalendarQuery', calendarQuerySchema) }],
      result: strictCodec('UsageCalendar', usageCalendarResultSchema),
    },
    {
      id: 'dsh-meru-usage#meruUsage/getHeatmap',
      service: 'meruUsage',
      namespace: 'meruUsage',
      method: 'getHeatmap',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'query', wire: 'query', source: 'json', codec: strictCodec('HeatmapQuery', heatmapQuerySchema) }],
      result: strictCodec('UsageHeatmap', usageHeatmapSchema),
    },
    {
      id: 'dsh-meru-usage#meruUsage/getHistory',
      service: 'meruUsage',
      namespace: 'meruUsage',
      method: 'getHistory',
      invocation: { kind: 'direct' },
      parameters: [],
      result: strictCodec('UsageHistory', usageHistorySchema),
    },
    {
      id: 'dsh-meru-usage#meruUsage/recalibrate',
      service: 'meruUsage',
      namespace: 'meruUsage',
      method: 'recalibrate',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'query', wire: 'query', source: 'json', codec: strictCodec('RecalibrateQuery', recalibrateQuerySchema) }],
      result: strictCodec('RecalibrateResult', recalibrateResultSchema),
    },
    {
      id: 'dsh-meru-usage#meruUsage/getScanStatus',
      service: 'meruUsage',
      namespace: 'meruUsage',
      method: 'getScanStatus',
      invocation: { kind: 'direct' },
      parameters: [],
      result: strictCodec('ScanStatus', scanStatusSchema),
    },
  ],
  model: {
    services: [
      {
        key: 'meruUsage',
        exportName: 'MeruUsageService',
        description: 'dsh-meru-usage 账本服务(ctx.meruUsage):单会话 token 总计与 token 日历,只有 token,没有金额。',
        summary: 'dsh-meru-usage 账本服务 (dsh-meru-usage usage ledger service)。',
        tags: [],
        jsDoc: '/** dsh-meru-usage 账本服务(ctx.meruUsage)。dsh-meru-usage usage ledger service (ctx.meruUsage). */',
        members: [
          {
            kind: 'method',
            name: 'getSessionUsage',
            signature: 'getSessionUsage(query: SessionUsageQuery): Promise<SessionUsage>',
            summary: '读取一个会话跨天的 token 总计。Read one session\'s token totals across days.',
            jsDoc: '/** 读取一个会话跨天的 token 总计。 */',
          },
          {
            kind: 'method',
            name: 'getCalendar',
            signature: 'getCalendar(query: CalendarQuery): Promise<UsageCalendar | CalendarDayDetail>',
            summary: '按月读取每天的 token 用量;带 day 时读那一天的会话明细。Read per-day token usage for one month; with `day`, read that day\'s per-session breakdown.',
            jsDoc: '/** 按月读取每天的 token 用量。 */',
          },
          {
            kind: 'method',
            name: 'getHeatmap',
            signature: 'getHeatmap(query: HeatmapQuery): Promise<UsageHeatmap>',
            summary: '读取最近若干周(默认 53 周)的按日 token 总量,给热力图用。Read the last N weeks (default 53) of per-day token totals for a contribution-style heatmap.',
            jsDoc: '/** 读取最近若干周的按日 token 总量。 */',
          },
          {
            kind: 'method',
            name: 'getHistory',
            signature: 'getHistory(): Promise<UsageHistory>',
            summary: '只读历史 seed(按日总量/命中率与会话历史总量);没有 seed 时返回 { available: false }。Read the read-only historical seed (per-day totals/hit rate and per-session historical totals); returns { available: false } when no seed exists.',
            jsDoc: '/** 只读历史 seed。 */',
          },
          {
            kind: 'method',
            name: 'recalibrate',
            signature: 'recalibrate(query: RecalibrateQuery): Promise<RecalibrateResult>',
            summary: '扫一轮本机会话日志,用现扫结果纠正会话级 token 总量(不动日账);返回每个会话改前改后。Rescan local session logs and correct per-session token totals (the daily ledger is untouched); returns the per-session before/after diff.',
            jsDoc: '/** 扫一轮会话日志,纠正会话级 token 总量。 */',
          },
          {
            kind: 'method',
            name: 'getScanStatus',
            signature: 'getScanStatus(): Promise<ScanStatus>',
            summary: '查看上次现扫的时间与规模。Read when the last rescan ran and how much it covered.',
            jsDoc: '/** 查看上次现扫的状态。 */',
          },
        ],
      },
    ],
    events: [],
    objects: [],
  },
}

export default TYPERT
