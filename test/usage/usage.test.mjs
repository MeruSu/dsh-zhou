/**
 * dsh-meru-usage 单测:llm/stream 包装 → 账本 → 两个 typert RPC。
 * 运行:node test/usage.test.mjs(不要用 node --test,本机会 spawn EPERM)。
 *
 * 合成数据(同一天 2026-11-10,时区取宿主本地):
 *   A  S1 M1 turn1 step1  100/200/300/400  → 1000
 *   B  S1 M1 turn1 step2   10/ 20/ 30/ 40  →  100
 *   A' 再投递一次 A(同 turn/step)→ 替换,不得翻倍
 *   C  S2 M2 turn1 step1     5/  6/  7/  8 →   26,落在 2026-11-11
 *   D  S3 M3 turn1 step1    50/ 60/ 70/ 80 →  260,同一天 2026-11-10
 * 手算:S1 = calls 2, 110/220/330/440, total 1100;S2 = calls 1, total 26;S3 = calls 1, total 260。
 *   日历 2026-11-10 = calls 3 / total 1360 / sessions 2;
 *   日历 2026-11-11 = calls 1 / total 26 / sessions 1。
 * 再加一笔无 sessionId 的匿名调用(1/2/3/4)落在 11-11:日历该日 total 36、calls 2,
 *   但 sessions 仍为 1,且不影响任何会话总计。
 * 带 day 的明细:2026-11-10 两个会话各自 1100 / 260,合计 1360 == 当天总量;
 *   2026-11-11 只有 S2 一行(匿名调用不进会话行);空白天与月外日期返回零值 + 空数组。
 */

import assert from 'node:assert/strict'

// 统计断言条数,收尾时打印出来。
let assertions = 0
for (const key of ['equal', 'ok', 'deepEqual', 'rejects']) {
  const original = assert[key]
  assert[key] = (...args) => {
    assertions += 1
    return original.apply(assert, args)
  }
}
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const usageRoot = resolve(packageRoot, 'usage')

const home = mkdtempSync(join(tmpdir(), 'meru-usage-test-'))
process.env.DSH_HOME = home

const { apply } = await import('../../usage/index.js')
const { UsageLedger, resolveLedgerPath } = await import('../../usage/ledger-store.js')
const manifest = await import('../../usage/typert.host.js')

// 固定时钟:llm/stream 包装默认用 Date.now 作为调用发生时刻,这里整体钉到合成日期上。
const dayOne = new Date(2026, 10, 10, 12, 0, 0, 0).getTime()
const dayTwo = new Date(2026, 10, 11, 9, 0, 0, 0).getTime()
const realNow = Date.now
let clock = dayOne
Date.now = () => clock

const handlers = []
const services = new Map()
const registrations = []
const effects = []

const ctx = {
  on(event, handler) {
    handlers.push({ event, handler })
    return () => {}
  },
  effect(callback) {
    effects.push(callback)
    return () => {}
  },
  provide(key, value) {
    services.set(key, value)
  },
  inject(dependencies, callback) {
    if (dependencies.includes('typert')) {
      callback({ typert: { getPackage: () => undefined, register: definition => registrations.push(definition) } })
    }
  },
  logger() {
    return { info: () => {}, warn: () => {} }
  },
}

apply(ctx)

const wrapper = handlers.find(entry => entry.event === 'llm/stream')
assert.ok(wrapper !== undefined, 'apply() 必须注册 llm/stream')
assert.equal(wrapper.handler instanceof Function, true)

const service = services.get('meruUsage')
assert.ok(service !== undefined, 'apply() 必须以 meruUsage 提供服务')
assert.equal(services.has('costMeter'), false, '不得再注册 costMeter 服务')
assert.equal(typeof service.getSessionUsage, 'function')
assert.equal(typeof service.getCalendar, 'function')
assert.deepEqual(service.typertRemote.serviceKey, 'meruUsage')

async function deliver(options, usage) {
  const chunks = [
    { type: 'text', text: 'ok' },
    ...(usage === undefined ? [] : [{ type: 'usage', usage }]),
    { type: 'finish' },
  ]
  const next = () => (async function* () {
    for (const chunk of chunks) yield chunk
  })()
  const seen = []
  for await (const chunk of wrapper.handler(options, next)) seen.push(chunk)
  return seen
}

const base = { provider: 'P1', model: 'M1' }

const seenA = await deliver({ ...base, sessionId: 'S1', turn: 1, step: 1 }, { inputTokens: 100, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 400 })
assert.equal(seenA.length, 3, '透传必须原样给出所有块')
await deliver({ ...base, sessionId: 'S1', turn: 1, step: 2 }, { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 })
await deliver({ ...base, sessionId: 'S1', turn: 1, step: 1 }, { inputTokens: 100, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 400 })
await deliver({ ...base, sessionId: 'S1', turn: 1, step: 1 }, { inputTokens: 100, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 400 })
await deliver({ ...base, sessionId: 'S1', turn: 1, step: 2 }, { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 })

// 同一天的第二、第三个会话:用来验证「点某天看当天各会话」。
await deliver({ provider: 'P3', model: 'M3', sessionId: 'S3', turn: 1, step: 1 }, { inputTokens: 50, outputTokens: 60, cacheReadTokens: 70, cacheWriteTokens: 80 })

clock = dayTwo
await deliver({ provider: 'P2', model: 'M2', sessionId: 'S2', turn: 1, step: 1 }, { inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8 })
await deliver({ provider: 'P2', model: 'M2' }, { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 })

const s1 = await service.getSessionUsage({ sessionId: 'S1' })
assert.equal(s1.sessionId, 'S1')
assert.equal(s1.calls, 2, 'A′ 是替换,B 是第二笔')
assert.equal(s1.input, 110)
assert.equal(s1.output, 220)
assert.equal(s1.cacheRead, 330)
assert.equal(s1.cacheWrite, 440)
assert.equal(s1.total, 1100)
assert.equal(s1.byModel.M1.calls, 2)
assert.equal(s1.byModel.M1.total, 1100)

const s1Subagents = await service.getSessionUsage({ sessionId: 'S1', includeSubagents: true })
assert.equal(s1Subagents.total, s1.total, '没有子会话时 includeSubagents 不改变结果')

const s2 = await service.getSessionUsage({ sessionId: 'S2' })
assert.equal(s2.calls, 1)
assert.equal(s2.total, 26)

const s3 = await service.getSessionUsage({ sessionId: 'S3' })
assert.equal(s3.calls, 1)
assert.equal(s3.input, 50)
assert.equal(s3.output, 60)
assert.equal(s3.cacheRead, 70)
assert.equal(s3.cacheWrite, 80)
assert.equal(s3.total, 260)

const unknown = await service.getSessionUsage({ sessionId: 'nope' })
assert.equal(unknown.calls, 0)
assert.equal(unknown.total, 0)

const anonymous = await service.getSessionUsage({})
assert.equal(anonymous.sessionId, '')
assert.equal(anonymous.total, 0)

const calendar = await service.getCalendar({ month: '2026-11' })
assert.equal(calendar.month, '2026-11')
assert.equal(calendar.days.length, 30)
assert.equal(calendar.days[0].date, '2026-11-01')
assert.equal(calendar.days[29].date, '2026-11-30')

const day10 = calendar.days.find(day => day.date === '2026-11-10')
assert.equal(day10.calls, 3)
assert.equal(day10.input, 160)
assert.equal(day10.output, 280)
assert.equal(day10.cacheRead, 400)
assert.equal(day10.cacheWrite, 520)
assert.equal(day10.total, 1360)
assert.equal(day10.sessions, 2)

const day11 = calendar.days.find(day => day.date === '2026-11-11')
assert.equal(day11.calls, 2, 'C + 匿名调用')
assert.equal(day11.total, 36)
assert.equal(day11.sessions, 1, '匿名调用不计入会话数')

const day09 = calendar.days.find(day => day.date === '2026-11-09')
assert.equal(day09.total, 0)

await assert.rejects(() => service.getCalendar({ month: '2026-13' }), /invalid month/)

// 带 day:只返回那一天的会话明细,合计等于当天总量(不带 day 的月网格行为不变)。
const detail10 = await service.getCalendar({ month: '2026-11', day: '2026-11-10' })
assert.equal(detail10.month, '2026-11')
assert.equal(detail10.date, '2026-11-10')
assert.equal(detail10.calls, 3)
assert.equal(detail10.input, 160)
assert.equal(detail10.output, 280)
assert.equal(detail10.cacheRead, 400)
assert.equal(detail10.cacheWrite, 520)
assert.equal(detail10.total, 1360)
assert.equal(detail10.sessions.length, 2, '当天有 S1 与 S3 两个会话')
const rowS1 = detail10.sessions.find(row => row.sessionId === 'S1')
const rowS3 = detail10.sessions.find(row => row.sessionId === 'S3')
assert.equal(rowS1.calls, 2)
assert.equal(rowS1.total, 1100)
assert.equal(rowS1.title, '', '账本不存标题,拿不到就给空串')
assert.equal(rowS3.calls, 1)
assert.equal(rowS3.total, 260)
assert.equal(rowS1.total + rowS3.total, detail10.total, '各会话合计必须等于当天总量')

const detail11 = await service.getCalendar({ month: '2026-11', day: '2026-11-11' })
assert.equal(detail11.calls, 2, '含匿名调用')
assert.equal(detail11.total, 36)
assert.equal(detail11.sessions.length, 1, '匿名调用不进会话行')
assert.equal(detail11.sessions[0].sessionId, 'S2')
assert.equal(detail11.sessions[0].total, 26)

const detail09 = await service.getCalendar({ month: '2026-11', day: '2026-11-09' })
assert.equal(detail09.date, '2026-11-09')
assert.equal(detail09.total, 0)
assert.equal(detail09.calls, 0)
assert.deepEqual(detail09.sessions, [])

const detailOut = await service.getCalendar({ month: '2026-11', day: '2026-12-01' })
assert.equal(detailOut.month, '2026-11', '月外日期原样回显 month')
assert.equal(detailOut.date, '2026-12-01')
assert.equal(detailOut.total, 0)
assert.deepEqual(detailOut.sessions, [])

// 清单自检:按 typert-loader 的注册规则检查形状(strict codec + 两个 method),并验证 zod schema 能真的校验。
assert.equal(registrations.length, 1, 'typert 只注册一次')
const registered = registrations[0]
assert.equal(registered, manifest.TYPERT)
assert.equal(manifest.TYPERT.package, 'dsh-meru-usage')
assert.equal(manifest.TYPERT.face, 'host')
assert.equal(manifest.TYPERT.model.services.length, 1)
assert.equal(manifest.TYPERT.model.services[0].key, 'meruUsage')
assert.deepEqual(manifest.TYPERT.model.services[0].members.map(member => member.name), ['getSessionUsage', 'getCalendar', 'getHeatmap', 'getHistory', 'recalibrate', 'getScanStatus'])
assert.deepEqual(manifest.TYPERT.invocations.map(invocation => invocation.method), ['getSessionUsage', 'getCalendar', 'getHeatmap', 'getHistory', 'recalibrate', 'getScanStatus'])
for (const invocation of manifest.TYPERT.invocations) {
  assert.equal(invocation.service, 'meruUsage')
  assert.equal(invocation.namespace, 'meruUsage')
  const codecs = [invocation.result, ...invocation.parameters.map(parameter => parameter.codec)]
  for (const codec of codecs) {
    assert.equal(codec.mode, 'strict')
    assert.equal(typeof codec.typeSymbol, 'string')
    assert.equal(typeof codec.create, 'function')
    assert.equal(codec.create().safeParse === undefined, false)
  }
}
assert.equal(manifest.sessionUsageSchema.safeParse(s1).success, true, s1)
assert.equal(manifest.usageCalendarSchema.safeParse(calendar).success, true)
assert.equal(manifest.usageCalendarResultSchema.safeParse(calendar).success, true)
assert.equal(manifest.usageCalendarResultSchema.safeParse(detail10).success, true)
assert.equal(manifest.usageCalendarSchema.safeParse(detail10).success, false, '日明细不是月网格')
assert.equal(manifest.sessionUsageQuerySchema.safeParse({}).success, true)
assert.equal(manifest.calendarQuerySchema.safeParse({ month: '2026-11' }).success, true)
assert.equal(manifest.calendarQuerySchema.safeParse({ month: '2026-11', day: '2026-11-10' }).success, true)
assert.equal(manifest.calendarQuerySchema.safeParse({ month: '2026-11', day: '11-10' }).success, false)
assert.equal(manifest.calendarQuerySchema.safeParse({ month: '2026-13' }).success, false)

// 热力图：53 周(371 天)、首列是周日、按日总量与月历相加一致。
const heat = await service.getHeatmap({})
assert.equal(heat.days.length, 371, '热力图默认 53 周 = 371 天')
assert.equal(new Date(heat.days[0].date + 'T00:00:00Z').getUTCDay(), 0, '首列必须是周日')
assert.equal(heat.days.reduce((sum, day) => sum + day.total, 0), heat.total)
assert.ok(heat.total > 0 && heat.max > 0)
const heatDay = heat.days.find(day => day.date === '2026-11-10')
assert.ok(heatDay !== undefined && heatDay.total > 0, '11-10 必须落在近一年窗口里')
const heatShort = await service.getHeatmap({ weeks: 8 })
assert.equal(heatShort.days.length, 56)
assert.equal(typeof heat.totals.total, 'number', '整年合计要带 totals')
assert.equal(heat.totals.total, heat.total)
assert.equal(heat.days.reduce((sum, day) => sum + day.input + day.output + day.cacheRead + day.cacheWrite, 0), heat.total, '四桶合计 = 总量')
assert.ok(heatDay.cacheRead > 0, '11-10 的缓存读要能被浮层算命中率')
assert.equal(heat.totals.cacheRead, heat.days.reduce((sum, day) => sum + day.cacheRead, 0))
assert.equal(manifest.usageHeatmapSchema.safeParse(heat).success, true)
assert.equal(manifest.heatmapQuerySchema.safeParse({ weeks: 8 }).success, true)
assert.equal(manifest.heatmapQuerySchema.safeParse({ weeks: 99 }).success, false)
// 落盘 + 重开:账本里没有金额字段,重开后总量不翻倍。
await new Promise(resolvePromise => setTimeout(resolvePromise, 400))
const raw = readFileSync(resolveLedgerPath(home), 'utf8')
assert.equal(/"(cost|apiCost|costCny|price|currency|balance|quota)"/.test(raw), false, '账本不得出现金额字段')
assert.equal(/"reasoning"/.test(raw), false, '账本不得单独记 reasoning 桶')

const reopened = UsageLedger.open({ file: resolveLedgerPath(home) })
const reloaded = reopened.readSessionUsage('S1')
assert.equal(reloaded.calls, 2)
assert.equal(reloaded.total, 1100)
await reopened.close()

Date.now = realNow
rmSync(home, { recursive: true, force: true })

console.log(`usage.test: 全部断言通过(${assertions} 条;S1=1100/calls2, S2=26/calls1, S3=260/calls1, 日历归日正确, 单日明细合计=当天总量, 账本无金额字段)`)
