/**
 * 历史 seed 合并单测:readHeatmap 的「两个分区、各自权威、永不互加」、
 * readSessionUsage 的 recorded/historical/total=max/approx,以及只读 RPC getHistory。
 * 运行:node test/usage/history-merge.test.mjs(不要用 node --test,本机会 spawn EPERM)。
 *
 * fixture 全部写在 os.tmpdir() 里,通过 UsageLedger 的 historySeedPath 注入;
 * 不依赖仓库里真实的 usage/history-seed.json。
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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'meru-history-test-'))
process.env.DSH_HOME = home

const { UsageLedger, resolveLedgerPath } = await import('../../usage/ledger-store.js')
const { apply } = await import('../../usage/index.js')
const manifest = await import('../../usage/typert.host.js')

const seedFile = join(home, 'seed.json')
const missingSeedFile = join(home, 'no-such-seed.json')

const seed = {
  version: 1,
  source: 'fixture-ledger',
  generatedAt: '2026-11-28T12:00:00.000Z',
  coverage: { from: '2026-10-09', to: '2026-11-28', dayCount: 3 },
  days: {
    '2026-11-10': { total: 4000, hitRate: 0.75, approx: true },
    '2026-11-20': { total: 5000, hitRate: 0.9, approx: true },
    '2026-11-28': { total: 2000, hitRate: 0.5, approx: true },
  },
  sessions: {
    AAAA1111: { sessionId: 'AAAA1111-2222-3333', title: '历史会话', total: 9000, hitRate: 0.9 },
    ZZZZ9999: { sessionId: null, title: '未匹配会话', total: 100, hitRate: 0 },
  },
  unmatched: [{ prefix: 'ZZZZ9999', title: '未匹配会话' }],
  totals: { days: 3, sessions: 2 },
}
writeFileSync(seedFile, JSON.stringify(seed), 'utf8')

const utc = 'UTC'
const endDate = '2026-11-28'
const dayOf = (heat, date) => heat.days.find(day => day.date === date)

// ---------------------------------------------------------------- 无 seed 文件
{
  const ledger = new UsageLedger(join(home, 'plain.json'), { historySeedPath: missingSeedFile })
  ledger.account(
    { input: 100, output: 200, cacheRead: 300, cacheWrite: 400 },
    { sessionId: 'PLAIN', atMs: Date.parse('2026-11-10T12:00:00Z'), model: 'M1', turn: 1, step: 1, tz: utc },
  )
  const heat = ledger.readHeatmap(utc, 4, endDate)
  const day = dayOf(heat, '2026-11-10')
  assert.equal(day.total, 1000, '无 seed 时行为与改动前一致')
  assert.equal(day.calls, 1)
  assert.equal('approx' in day, false, '无 seed 时不得出现 approx')
  assert.deepEqual(heat.history, { available: false, source: null, generatedAt: null, coverage: null })
  assert.equal(heat.total, heat.days.reduce((sum, item) => sum + item.total, 0))
  assert.deepEqual(ledger.readHistory(), { available: false }, '缺 seed 时 getHistory 只回 available:false')
  assert.equal(manifest.usageHistorySchema.safeParse(ledger.readHistory()).success, true)

  const plain = ledger.readSessionUsage('PLAIN')
  assert.equal(plain.recorded, 1000)
  assert.equal(plain.historical, 0)
  assert.equal(plain.total, 1000)
  assert.equal(plain.approx, false)
  await ledger.close()
}

// ------------------------------------------------------ 只有 seed 的日子 + 重叠日
{
  const ledger = new UsageLedger(join(home, 'merge.json'), { historySeedPath: seedFile })
  // 重叠日 11-28:实时 1000,seed 2000 → 取 seed 整份 2000。
  ledger.account(
    { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
    { sessionId: 'LIVE28', atMs: Date.parse('2026-11-28T12:00:00Z'), model: 'M1', turn: 1, step: 1, tz: utc },
  )
  const heat = ledger.readHeatmap(utc, 4, endDate)

  const seeded = dayOf(heat, '2026-11-20')
  assert.equal(seeded.total, 5000, '只有 seed 的日子整份用 seed')
  assert.equal(seeded.approx, true)
  assert.equal(seeded.calls, 0)
  assert.equal(seeded.input + seeded.cacheRead, seeded.total, '四桶之和必须等于 total')
  assert.equal(seeded.input, 500)
  assert.equal(seeded.cacheRead, 4500)
  assert.equal(seeded.output, 0)
  assert.equal(seeded.cacheWrite, 0)

  const overlap = dayOf(heat, '2026-11-28')
  assert.equal(overlap.total, 2000, '重叠日取大者,绝不相加(不是 3000)')
  assert.equal(overlap.approx, true)
  assert.equal(overlap.calls, 0, '采用 seed 时 calls 归 0')

  const overlap10 = dayOf(heat, '2026-11-10')
  assert.equal(overlap10.total, 4000, '实时为 0 的重叠日取 seed')

  assert.equal(heat.max, 5000)
  assert.equal(heat.total, heat.days.reduce((sum, item) => sum + item.total, 0))
  assert.equal(heat.total, 11000, '合并后日层合计 = 4000+5000+2000')
  assert.equal(heat.totals.total, 11000)
  assert.equal(
    heat.days.reduce((sum, item) => sum + item.input + item.output + item.cacheRead + item.cacheWrite, 0),
    heat.total,
    '四桶合计 = 合并后总量',
  )
  assert.deepEqual(heat.history, {
    available: true,
    source: 'fixture-ledger',
    generatedAt: '2026-11-28T12:00:00.000Z',
    coverage: { from: '2026-10-09', to: '2026-11-28', dayCount: 3 },
  })
  assert.equal(manifest.usageHeatmapSchema.safeParse(heat).success, true)

  // readSessionUsage:recorded / historical / total=max / approx。
  const full = ledger.readSessionUsage('AAAA1111-2222-3333')
  assert.equal(full.recorded, 0)
  assert.equal(full.historical, 9000)
  assert.equal(full.total, 9000, '历史更大时 total 取历史')
  assert.equal(full.approx, true)

  ledger.account(
    { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
    { sessionId: 'AAAA1111-2222-3333', atMs: Date.parse('2026-11-10T12:00:00Z'), model: 'M1', turn: 2, step: 1, tz: utc },
  )
  const both = ledger.readSessionUsage('AAAA1111-2222-3333')
  assert.equal(both.recorded, 1000, 'recorded 是实时记账量')
  assert.equal(both.historical, 9000)
  assert.equal(both.total, 9000, 'total = max(recorded, historical),不相加')
  assert.equal(both.approx, true)
  assert.equal(both.calls, 1, '原有字段保留')
  assert.equal(both.input, 1000)
  assert.equal(manifest.sessionUsageSchema.safeParse(both).success, true)

  const byPrefix = ledger.readSessionUsage('AAAA1111')
  assert.equal(byPrefix.historical, 9000, '8 位前缀也能匹配')
  assert.equal(byPrefix.total, 9000)

  const unmatched = ledger.readSessionUsage('ZZZZ9999')
  assert.equal(unmatched.historical, 100)
  assert.equal(unmatched.total, 100)

  const none = ledger.readSessionUsage('nope')
  assert.equal(none.recorded, 0)
  assert.equal(none.historical, 0)
  assert.equal(none.total, 0)
  assert.equal(none.approx, false)

  const history = ledger.readHistory()
  assert.equal(history.available, true)
  assert.deepEqual(history.days.map(day => day.date), ['2026-11-10', '2026-11-20', '2026-11-28'], 'days 按日期升序')
  assert.deepEqual(history.days[1], { date: '2026-11-20', total: 5000, hitRate: 0.9, approx: true })
  assert.deepEqual(history.sessions.map(item => item.prefix), ['AAAA1111', 'ZZZZ9999'])
  assert.equal(history.sessions[0].sessionId, 'AAAA1111-2222-3333')
  assert.equal(history.sessions[0].title, '历史会话')
  assert.equal(history.sessions[0].total, 9000)
  assert.equal(history.sessions[0].hitRate, 0.9)
  assert.deepEqual(history.unmatched, [{ prefix: 'ZZZZ9999', title: '未匹配会话' }])
  assert.deepEqual(history.totals, { days: 3, sessions: 2 })
  assert.equal(manifest.usageHistorySchema.safeParse(history).success, true)
  await ledger.close()
}

// ----------------------------------------------- 反向重叠:实时更大时保留实时
{
  const ledger = new UsageLedger(join(home, 'reverse.json'), { historySeedPath: seedFile })
  ledger.account(
    { input: 3000, output: 0, cacheRead: 0, cacheWrite: 0 },
    { sessionId: 'LIVE28', atMs: Date.parse('2026-11-28T12:00:00Z'), model: 'M1', turn: 1, step: 1, tz: utc },
  )
  const heat = ledger.readHeatmap(utc, 4, endDate)
  const overlap = dayOf(heat, '2026-11-28')
  assert.equal(overlap.total, 3000, '实时 3000 / seed 2000 → 3000(不是 5000)')
  assert.equal(overlap.approx, true, '保留实时但标历史成分未知')
  assert.equal(overlap.calls, 1)
  assert.equal(overlap.input, 3000)
  assert.equal(manifest.usageHeatmapSchema.safeParse(heat).success, true)
  await ledger.close()
}

// ------------------------------------- 会话 id 前缀容错(session- / core- 归一化)
{
  const normSeedFile = join(home, 'norm-seed.json')
  writeFileSync(normSeedFile, JSON.stringify({
    version: 1,
    source: 'norm-fixture',
    generatedAt: '2026-11-28T12:00:00.000Z',
    coverage: { from: '2026-10-09', to: '2026-11-28', dayCount: 0 },
    days: {},
    sessions: {
      BARE0001: { sessionId: 'feed0001-aaaa-bbbb', title: 'seed 存裸 id', total: 7000, hitRate: 0.9 },
      PREF0002: { sessionId: 'session-c0de0002-aaaa-bbbb', title: 'seed 存带前缀', total: 6000, hitRate: 0.8 },
    },
    unmatched: [],
    totals: { days: 0, sessions: 2 },
  }), 'utf8')
  const normLedger = new UsageLedger(join(home, 'norm.json'), { historySeedPath: normSeedFile })
  assert.equal(
    normLedger.readSessionUsage('session-feed0001-aaaa-bbbb').historical,
    7000,
    'seed 存裸 id、运行时传带 session- 前缀也要命中',
  )
  assert.equal(
    normLedger.readSessionUsage('c0de0002-aaaa-bbbb').historical,
    6000,
    'seed 存带前缀、运行时传裸 id 也要命中',
  )
  assert.equal(normLedger.readSessionUsage('ffff0000-zzzz').historical, 0, '既不相等也不互备前缀时应为 0')
  await normLedger.close()
}

// ---------------------------------------------- getHistory RPC:只读,不写账本
{
  const registrations = []
  const services = new Map()
  const ctx = {
    on() {
      return () => {}
    },
    effect(callback) {
      callback()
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
  apply(ctx, { historySeedPath: seedFile })
  const service = services.get('meruUsage')
  assert.equal(typeof service.getHistory, 'function')
  const history = await service.getHistory()
  assert.equal(history.available, true)
  assert.equal(history.days.length, 3)
  assert.equal(history.sessions.length, 2)
  assert.equal(manifest.usageHistorySchema.safeParse(history).success, true)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].invocations.some(invocation => invocation.method === 'getHistory'), true)
  assert.equal(
    manifest.TYPERT.model.services[0].members.some(member => member.name === 'getHistory'),
    true,
  )
  /* 新契约:历史日账在首次 open 时就并进账本(backfill),之后读侧只认账本。
     但历史补算**不进 days**(日账只放真实调用),两者互不污染。 */
  const ledgerFile = resolveLedgerPath(home)
  assert.equal(existsSync(ledgerFile), true, '历史 seed 应在 open 时并入账本')
  const persisted = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  assert.equal(Object.prototype.hasOwnProperty.call(persisted, 'backfill'), true, '账本里要有 backfill 块')
  assert.equal(Object.keys(persisted.backfill.days).length, 3)
  assert.equal(Object.keys(persisted.days).length, 0, '并入历史不得往 days 里塞东西')
}

{
  const registrations = []
  const services = new Map()
  const ctx = {
    on() {
      return () => {}
    },
    effect() {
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
  /* 历史并入后,backfill 留在账本里;seed 文件缺失也不该丢历史。
     这条只验「账本里也没有任何历史」时给 available:false —— 所以先清掉账本。 */
  rmSync(resolveLedgerPath(home), { force: true })
  apply(ctx, { historySeedPath: missingSeedFile })
  const history = await services.get('meruUsage').getHistory()
  assert.deepEqual(history, { available: false }, '账本无 backfill 且 seed 缺失时返回 { available:false },不抛错')
  assert.equal(manifest.usageHistorySchema.safeParse(history).success, true)
  assert.equal(registrations.length, 1)
}

rmSync(home, { recursive: true, force: true })

console.log(
  `history-merge.test: 全部断言通过(${assertions} 条;seed-only=5000/approx, 重叠日 1000vs2000→2000 与 3000vs2000→3000, 无 seed 行为不变, session recorded/historical/total=max, getHistory 只读)`,
)
