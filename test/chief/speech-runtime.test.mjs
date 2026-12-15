/* 3.21.0 语音队列（Host 侧内存邮箱）：入队、取走、回执、等待、静音、队列上限。

   这里跑的是真 runtime（`createSpeechRuntime`），home 用临时目录，所以
   speech.json 的读写与静音持久化都按生产的路径走一遍。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const runtimeModule = await import(pathToFileURL(join(root, 'lib', 'chief', 'speech-runtime.js')).href)
const speech = await import(pathToFileURL(join(root, 'lib', 'chief', 'speech.js')).href)

function makeRuntime(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'zhou-speech-rt-'))
  const path = speech.speechConfigPath(home)
  speech.readSpeechConfig({ home })
  writeFileSync(path, JSON.stringify({ ...speech.SPEECH_DEFAULTS, enabled: true, apiKey: 'test-key', ...overrides }), 'utf8')
  const runtime = runtimeModule.createSpeechRuntime({ home: () => home })
  return { runtime, home, path }
}

test('enqueue returns an id and refuses what the config forbids', () => {
  const { runtime, home } = makeRuntime()
  const queued = runtime.enqueue({ text: '先说一句。' })
  assert.equal(queued.ok, true)
  assert.equal(queued.priority, 2)
  assert.match(queued.id, /^[0-9a-f-]{36}$/)

  const long = runtime.enqueue({ text: '字'.repeat(301) })
  assert.equal(long.code, 'E_SPEAK_TOO_LONG')

  const off = runtimeModule.createSpeechRuntime({ home: () => home })
  off.publicConfig()
  assert.equal(runtime.enqueue({ text: '  ' }).code, 'E_SPEAK_TEXT')
})

test('takeNext hands items out in arrival order, then says null', () => {
  const { runtime } = makeRuntime()
  const first = runtime.enqueue({ text: '第一条。' })
  const second = runtime.enqueue({ text: '第二条。' })
  assert.equal(runtime.takeNext().id, first.id)
  assert.equal(runtime.takeNext().id, second.id)
  assert.equal(runtime.takeNext(), null)
})

test('report settles a waiting caller, and an unknown id is ignored', () => {
  const { runtime } = makeRuntime()
  const { id } = runtime.enqueue({ text: '读这句。' })
  runtime.takeNext()

  const waiting = runtime.waitFor(id, 5000)
  const ack = runtime.report({ id, status: 'played', playedMs: 1200 })
  assert.equal(ack.ok, true)
  assert.equal(ack.status, 'played')
  return waiting.then((entry) => {
    assert.equal(entry.status, 'played')
    assert.equal(entry.playedMs, 1200)
    assert.equal(runtime.report({ id: 'nope', status: 'played' }).code, 'E_SPEAK_UNKNOWN_ITEM')
  })
})

/* waitFor 的定时器是 unref 的（宿主里不该靠一次朗读把进程撑住），所以测试要
   自己拿一个 ref 的句柄撑住事件循环，否则测试跑完之前循环就空了。 */
function keepAlive(promise) {
  const timer = setInterval(() => {}, 5)
  return promise.finally(() => clearInterval(timer))
}

test('waitFor gives up when the window closes, without leaking a timer', async () => {
  const { runtime } = makeRuntime()
  const { id } = runtime.enqueue({ text: '没人播。' })
  runtime.takeNext()
  const result = await keepAlive(runtime.waitFor(id, 20))
  assert.equal(result, null)
})

test('an interrupted clip counts as finished and is never re-queued', async () => {
  const { runtime } = makeRuntime()
  const { id } = runtime.enqueue({ text: '半句。' })
  runtime.takeNext()
  const waiting = keepAlive(runtime.waitFor(id, 5000))
  runtime.report({ id, status: 'interrupted', playedMs: 300, reason: 'preempted' })
  const entry = await waiting
  assert.equal(entry.status, 'interrupted')
  assert.equal(entry.reason, 'preempted')
  assert.equal(runtime.takeNext(), null, 'nothing was put back')
})

test('the queue is bounded: an auto reading is dropped before a requested one', () => {
  const { runtime } = makeRuntime({ queueLimit: 2 })
  const asked = runtime.enqueue({ text: '被要求的那条。', priority: 2 })
  assert.equal(asked.ok, true)
  const auto = runtime.enqueue({ text: '自动朗读一。', priority: 3 })
  assert.equal(auto.ok, true)

  const third = runtime.enqueue({ text: '自动朗读二。', priority: 3 })
  assert.equal(third.ok, true, 'the oldest auto reading made room')
  assert.equal(runtime.takeNext().id, asked.id, 'the requested item kept its place')
  assert.equal(runtime.takeNext().id, third.id)
  assert.notEqual(runtime.takeNext(), auto.id)
})

test('the queue refuses a newcomer when every queued item was asked for', () => {
  const { runtime } = makeRuntime({ queueLimit: 1 })
  assert.equal(runtime.enqueue({ text: '一条。', priority: 2 }).ok, true)
  const refused = runtime.enqueue({ text: '两条。', priority: 2 })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'E_SPEAK_QUEUE_FULL')
  assert.match(refused.message, /queueLimit/)
})

test('a queue nobody polled expires instead of jamming at queueLimit', async () => {
  /* 2026-12-15: three clips sat in the mailbox because the page never polled, and
     every later call got E_SPEAK_QUEUE_FULL forever. `autoExpireSeconds` was in
     the config and in publicConfig but nothing read it. */
  const { runtime } = makeRuntime({ queueLimit: 3, autoExpireSeconds: 1 })
  for (const text of ['一。', '二。', '三。']) assert.equal(runtime.enqueue({ text, priority: 2 }).ok, true)
  assert.equal(runtime.enqueue({ text: '四。', priority: 2 }).code, 'E_SPEAK_QUEUE_FULL', 'full while fresh')

  await new Promise((done) => setTimeout(done, 1100))
  const late = runtime.enqueue({ text: '四。', priority: 2 })
  assert.equal(late.ok, true, 'stale items made room')
  assert.equal(runtime.takeNext().id, late.id, 'the stale ones are gone, not spoken')
  assert.equal(runtime.takeNext(), null)
})

test('pending() reports the live backlog, not the stale one', async () => {
  /* 2026-12-15 用户报「一直显示 3 个在排队」：面板读的是 pending()，而之前
     只有 enqueue/takeNext 会清过期项，于是没人播的时候数字就冻在 3。 */
  const { runtime } = makeRuntime({ queueLimit: 3, autoExpireSeconds: 1 })
  for (const text of ['一。', '二。', '三。']) assert.equal(runtime.enqueue({ text, priority: 2 }).ok, true)
  assert.equal(runtime.pending(), 3, 'fresh backlog is reported as is')

  await new Promise((done) => setTimeout(done, 1100))
  assert.equal(runtime.pending(), 0, 'stale backlog is cleared by the read itself')
  assert.equal(runtime.pending(), 0, 'and it stays cleared')
})

test('publicConfig never carries the key', () => {
  const { runtime } = makeRuntime({ apiKey: 'sk-live-secret' })
  const view = runtime.publicConfig()
  assert.equal(view.hasKey, true)
  assert.equal(view.enabled, true)
  assert.equal('apiKey' in view, false)
  assert.doesNotMatch(JSON.stringify(view), /sk-live-secret/)
})

test('muting writes speech.json, is idempotent, and unmute removes the id', () => {
  const { runtime, path } = makeRuntime()
  const on = runtime.setMuted('session-a', true)
  assert.equal(on.ok, true)
  assert.deepEqual(on.mutedSessions, ['session-a'])
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).mutedSessions.length, 1)

  runtime.setMuted('session-a', true)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mutedSessions, ['session-a'], 'no duplicate entry')

  const off = runtime.setMuted('session-a', false)
  assert.equal(off.muted, false)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mutedSessions, [])
  assert.equal(runtime.setMuted('', true).code, 'E_SPEAK_BAD_SESSION')
})

test('a broken speech.json surfaces as E_SPEAK_CONFIG instead of a crash', () => {
  const { runtime, path } = makeRuntime()
  writeFileSync(path, '{ nope', 'utf8')
  const refused = runtime.enqueue({ text: '你好。' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'E_SPEAK_CONFIG')
})
