/**
 * meru-usage 校准(recalibrate)单测:扫会话日志 → 纠正会话级总量 → 不动日账。
 * 运行:node test\usage\recalibrate.test.mjs(不要用 node --test,本机会 spawn EPERM)。
 *
 * 合成一个会话日志(3 帧):
 *   session-header
 *   assistant/message turn1 step1 100/20/30/40 → 190
 *   assistant/message turn1 step2   5/ 6/ 7/ 8 →  26
 * 手算:total = 216,calls = 2,hitRate = 37/(105+37) = 37/142。
 *
 * 断言重点:
 *   1. 校准前账本里没有这个会话的实时记录 → total 0;
 *   2. 校准后 total/scanned = 216,recorded 仍为 0(现扫不是「记账」);
 *   3. 热力图(日账)一点没变 —— 现扫只纠正会话统计;
 *   4. 第二次校准 changed 为空(幂等);
 *   5. scanStatus 反映扫了几个文件、几个会话。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

// 统计断言条数,收尾时打印出来。
let assertions = 0
for (const key of ['equal', 'ok', 'deepEqual']) {
  const original = assert[key]
  assert[key] = (...args) => {
    assertions += 1
    return original.apply(assert, args)
  }
}

const home = mkdtempSync(join(tmpdir(), 'meru-usage-recal-'))
process.env.DSH_HOME = home

const sessionDir = join(home, 'sessions', 'session-scan-0001')
mkdirSync(sessionDir, { recursive: true })

const frame = (payload) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(payload) + '\n', 'utf8'))
const logPath = join(sessionDir, 'session.v4.jsonl.zstd')
writeFileSync(logPath, Buffer.concat([
  frame({ type: 'session', seq: 1, data: { cwd: 'C:/work' } }),
  frame({ type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 } } }),
  frame({ type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, usage: { inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8 } } }),
]))

const { apply } = await import('../../usage/index.js')
const { resolveLedgerPath } = await import('../../usage/ledger-store.js')
const manifest = await import('../../usage/typert.host.js')

const services = new Map()
const ctx = {
  on() { return () => {} },
  effect() { return () => {} },
  provide(key, value) { services.set(key, value) },
  inject(dependencies, callback) {
    if (dependencies.includes('typert')) {
      callback({ typert: { getPackage: () => undefined, register: () => {} } })
    }
  },
  logger() { return { info: () => {}, warn: () => {} } },
}

/* 用不存在的 seed:让 backfill 为空,好确认「校准不会伪造历史」。 */
apply(ctx, { historySeedPath: join(home, 'no-seed.json') })
const service = services.get('meruUsage')
assert.ok(service !== undefined, 'apply() 必须提供 meruUsage 服务')

const before = await service.getSessionUsage({ sessionId: 'session-scan-0001' })
assert.equal(before.total, 0, '校准前账本里没有这个会话')
assert.equal(before.recorded, 0)
assert.equal(before.scanned, 0)

const recal = await service.recalibrate({})
assert.equal(recal.files, 1, '扫到一个日志文件')
assert.equal(recal.sessions, 1, '一个会话')
assert.equal(recal.errors, 0, '合成日志不该有坏帧')
assert.equal(recal.changed.length, 1, '这个会话的总量应该被纠正')
assert.equal(recal.changed[0].sessionId, 'session-scan-0001')
assert.equal(recal.changed[0].before, 0)
assert.equal(recal.changed[0].after, 216)
assert.equal(manifest.recalibrateResultSchema.safeParse(recal).success, true, '返回体必须过 typert schema')

const after = await service.getSessionUsage({ sessionId: 'session-scan-0001' })
assert.equal(after.total, 216, '现扫结果成为会话总量')
assert.equal(after.scanned, 216)
assert.equal(after.recorded, 0, '现扫不写实时账本,recorded 保持 0')
assert.equal(after.approx, true, '含补算成分要标 approx')

/* 现扫只纠正会话统计:日账(热力图)必须一个字节都不变。 */
const heat = await service.getHeatmap({ tz: 'UTC' })
assert.equal(heat.total, 0, '校准不得写日账')
assert.equal(heat.days.every(day => day.total === 0), true, '每一天都还是 0')

const history = await service.getHistory()
assert.equal(history.available, false, '校准不得伪造历史')

/* 幂等:再扫一次,没有改动的会话。 */
const again = await service.recalibrate({})
assert.equal(again.changed.length, 0, '第二次校准不该再有改动')
assert.equal(again.sessions, 1)

const status = await service.getScanStatus()
assert.equal(status.available, true)
assert.equal(status.sessions, 1)
assert.equal(status.files, 1)
assert.equal(manifest.scanStatusSchema.safeParse(status).success, true, 'scanStatus 必须过 typert schema')

/* 账本文件里 scan 块落地了,且 backfill 仍是 null(没有 seed)。 */
const persisted = JSON.parse((await import('node:fs')).readFileSync(resolveLedgerPath(home), 'utf8'))
assert.equal(persisted.scan.sessions['session-scan-0001'].total, 216)
assert.equal(persisted.backfill, null)
assert.equal(Object.keys(persisted.days).length, 0)

rmSync(home, { recursive: true, force: true })

console.log(`recalibrate.test: 全部断言通过(${assertions} 条;scan=216/calls2, 日账不动, 幂等, scanStatus 一致)`)
