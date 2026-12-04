/**
 * usage/scan.js 单测:多帧 zstd 合成会话日志 → 按会话汇总 token。
 * 运行:node test/usage/scan.test.mjs(不要用 node --test,本机会 spawn EPERM)。
 *
 * 合成数据(写入 os.tmpdir() 下的临时 sessionsRoot,结构与真实一致):
 *   session-aaaa  3 帧  t1s1 = 100/20/30/40 → 190,t1s2 = 5/6/7/8 → 26
 *                合计 216 / calls 2 / hitRate = 37/(105+37)
 *   session-bbbb  单帧  t1s1 先 100/20/30/40 再 1/2/3/4 → 替换,只剩后者 10 / calls 1
 *   session-cccc  单帧  t1s1 只有 input 10 / output 5 / cacheWrite 7 → 22(缺省 cacheRead=0)
 *   session-dddd  3 帧  中间一帧截断 → 记 errors,前后两帧照常算(40+80=120)
 *   session-eeee  单帧  只有 output 9 → hitRate 分母为 0 → null
 */

import assert from 'node:assert/strict'

// 统计断言条数,收尾时打印出来。
let assertions = 0
for (const key of ['equal', 'ok', 'deepEqual']) {
  const original = assert[key]
  assert[key] = (...args) => {
    assertions += 1
    return original.apply(assert, args)
  }
}
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { frameStarts, scanSessionUsage } from '../../usage/scan.js'

const SESSION_FILE = 'session.v4.jsonl.zstd'

const root = mkdtempSync(join(tmpdir(), 'meru-scan-test-'))
let seq = 0
let writtenBytes = 0

function event(type, data) {
  seq += 1
  return { type, seq, time: 1762000000000 + seq, data }
}

function usageEvent(turn, step, usage) {
  return event('assistant/message', { turn, step, message: { role: 'assistant' }, usage })
}

function frame(events) {
  return zstdCompressSync(Buffer.from(events.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8'))
}

function writeSession(sessionId, frames) {
  const directory = join(root, sessionId)
  mkdirSync(directory, { recursive: true })
  const payload = Buffer.concat(frames)
  writeFileSync(join(directory, SESSION_FILE), payload)
  writtenBytes += payload.length
  return join(directory, SESSION_FILE)
}

// session-aaaa:3 帧,两个 usage 分别落在帧 1、帧 2,帧 3 放不相关事件。
const aaaaPath = writeSession('session-aaaa', [
  frame([
    event('session', { id: 'aaaa', version: 4 }),
    usageEvent(1, 1, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 }),
  ]),
  frame([
    usageEvent(1, 2, { inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8 }),
  ]),
  frame([
    event('user/message', { turn: 1, step: 3, message: { role: 'user', content: 'hi' } }),
    event('assistant/message', { turn: 1, step: 4, message: { role: 'assistant', content: 'no usage' } }),
  ]),
])
assert.equal(frameStarts(readFileSync(aaaaPath)).length, 3, 'aaaa 必须是 3 帧')

// session-bbbb:同一 (turn, step) 两份 usage,后者替换前者;单帧文件也要能处理。
writeSession('session-bbbb', [
  frame([
    usageEvent(1, 1, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 }),
    usageEvent(1, 1, { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }),
  ]),
])

// session-cccc:cacheReadTokens 缺省按 0,cacheWriteTokens 计入 total。
writeSession('session-cccc', [
  frame([
    usageEvent(1, 1, { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 7 }),
  ]),
])

// session-dddd:中间一帧被截断(保留 magic 但不完整)→ Node 解出空串,按坏帧记 errors。
const corruptable = frame([
  ...Array.from({ length: 200 }, (_, index) => event('user/message', { turn: 9, step: index, message: { role: 'user', content: 'x'.repeat(40) } })),
  usageEvent(1, 2, { inputTokens: 999, outputTokens: 999, cacheReadTokens: 999, cacheWriteTokens: 999 }),
])
const corrupted = corruptable.subarray(0, Math.floor(corruptable.length / 2))
writeSession('session-dddd', [
  frame([usageEvent(1, 1, { inputTokens: 10, outputTokens: 10, cacheReadTokens: 10, cacheWriteTokens: 10 })]),
  corrupted,
  frame([usageEvent(2, 1, { inputTokens: 20, outputTokens: 20, cacheReadTokens: 20, cacheWriteTokens: 20 })]),
])

// session-eeee:只有 output,cacheRead/input 都是 0 → hitRate 为 null。
writeSession('session-eeee', [
  frame([usageEvent(1, 1, { outputTokens: 9 })]),
])

const result = scanSessionUsage({ sessionsRoot: root })

assert.equal(result.files, 5, '五个会话日志都要扫到')
assert.equal(result.bytes, writtenBytes, 'bytes = 实际读到的日志总字节数')
assert.equal(typeof result.durationMs, 'number')
assert.equal(result.durationMs >= 0, true)

// 断言 1:两条 usage 四桶相加(turn1/step1 190 + turn1/step2 26 = 216,不是 226 —— 手算别加错)。
const aaaa = result.sessions['session-aaaa']
assert.ok(aaaa !== undefined, '必须按父目录名作为会话 id')
assert.equal(aaaa.total, 216)
assert.equal(aaaa.input, 105)
assert.equal(aaaa.output, 26)
assert.equal(aaaa.cacheRead, 37)
assert.equal(aaaa.cacheWrite, 48)
assert.equal(aaaa.calls, 2)
// 口径:hitRate = cacheRead / (input + cacheRead),按去重后的全部调用聚合。
assert.equal(aaaa.hitRate, 37 / (105 + 37))

// 断言 2:同 (turn, step) 是替换不是累加 —— 累加会得到 200,替换只剩后一份 10。
const bbbb = result.sessions['session-bbbb']
assert.equal(bbbb.calls, 1, '同一 t1:s1 只算一条')
assert.equal(bbbb.total, 10, '后者替换前者;累加会得到 200')
assert.ok(bbbb.total !== 200, '绝不能是累加')
assert.equal(bbbb.input, 1)
assert.equal(bbbb.cacheRead, 3)

// 断言 3:cacheReadTokens 缺省按 0,cacheWriteTokens 计入 total。
const cccc = result.sessions['session-cccc']
assert.equal(cccc.cacheRead, 0)
assert.equal(cccc.cacheWrite, 7)
assert.equal(cccc.total, 22)
assert.equal(cccc.hitRate, 0)

// 断言 4:坏帧只进 errors,前后好帧照常累加。
assert.equal(result.errors.length, 1, '截断帧必须被记下来')
assert.ok(result.errors[0].path.endsWith(SESSION_FILE))
assert.equal(result.errors[0].path.includes('session-dddd'), true)
assert.equal(typeof result.errors[0].message, 'string')
assert.equal(result.errors[0].message.length > 0, true)
const dddd = result.sessions['session-dddd']
assert.equal(dddd.calls, 2, '坏帧里的事件不算,好帧各一条')
assert.equal(dddd.total, 120, '10+10+10+10 + 20+20+20+20;坏帧的 999 绝不能混进来')

// 边界:hitRate 分母为 0 → null。
const eeee = result.sessions['session-eeee']
assert.equal(eeee.total, 9)
assert.equal(eeee.hitRate, null)

// 断言 6:各会话独立汇总,且按 sessionId 字典序插入。
assert.deepEqual(Object.keys(result.sessions), ['session-aaaa', 'session-bbbb', 'session-cccc', 'session-dddd', 'session-eeee'])
assert.ok(aaaa.total !== bbbb.total && bbbb.total !== eeee.total, '会话之间互不串账')
assert.equal(Object.values(result.sessions).reduce((sum, session) => sum + session.total, 0), 216 + 10 + 22 + 120 + 9)

// 断言 5:sessionsRoot 不存在 → 空结果,不抛错、不记错误。
const empty = scanSessionUsage({ sessionsRoot: join(root, 'no-such-directory') })
assert.deepEqual(empty.sessions, {})
assert.equal(empty.files, 0)
assert.equal(empty.bytes, 0)
assert.deepEqual(empty.errors, [])
assert.equal(typeof empty.durationMs, 'number')

rmSync(root, { recursive: true, force: true })

console.log(`scan.test: 全部断言通过(${assertions} 条;aaaa=216/calls2/hitRate 37÷142, bbbb=10/calls1(替换非累加), cccc=22(缺省 cacheRead=0), dddd=120(坏帧进 errors), eeee hitRate=null, 空目录=空结果)`)
