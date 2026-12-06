/* 3.21.0 语音的 Host 路由：五条 `/meru-speak/*`。

   用假的 webServer 收下路由表，用假的 req/res 直接调 handler —— 这样测的是
   真正注册进去的那几个函数，不需要起宿主。重点有两件：静音走的是持久化路径
   （speech.json 真被改写），以及任何回执里都不出现密钥。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const host = await import(pathToFileURL(join(root, 'speak-host.js')).href)
const speech = await import(pathToFileURL(join(root, 'lib', 'chief', 'speech.js')).href)

function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = { ...headers } },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
}

function fakeRequest(body, url) {
  const req = new EventEmitter()
  req.url = url ?? '/'
  if (body !== undefined) {
    const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    setImmediate(() => { req.emit('data', payload); req.emit('end') })
  } else {
    setImmediate(() => req.emit('end'))
  }
  req.destroy = () => {}
  return req
}

function mount() {
  const home = mkdtempSync(join(tmpdir(), 'zhou-speak-host-'))
  speech.readSpeechConfig({ home })
  const path = speech.speechConfigPath(home)
  writeFileSync(path, JSON.stringify({ ...speech.SPEECH_DEFAULTS, enabled: true, apiKey: 'sk-host-secret' }), 'utf8')
  process.env.DSH_HOME = home
  const routes = new Map()
  const ctx = {
    effect(fn) { fn(); return () => {} },
    webServer: { register({ path: p, handler }) { routes.set(p, handler); return () => routes.delete(p) } },
  }
  host.apply(ctx)
  return { routes, home, path }
}

async function call(routes, path, body, url) {
  const handler = routes.get(path)
  assert.ok(handler, `${path} must be registered`)
  const res = fakeResponse()
  await handler(fakeRequest(body, url), res)
  return res
}

test('the ten routes are registered and nothing else', () => {
  const { routes } = mount()
  assert.deepEqual([...routes.keys()].sort(), [
    '/meru-speak/config',
    '/meru-speak/hot',
    '/meru-speak/message',
    '/meru-speak/mute',
    '/meru-speak/new',
    '/meru-speak/owner',
    '/meru-speak/pending',
    '/meru-speak/report',
    '/meru-speak/stream',
    '/meru-speak/summary',
    '/meru-speak/synthesize',
  ])
})

test('3.21.0: message and hot read the Session ledger, and say so when there is none', async () => {
  const { routes, home } = mount()
  const missing = await call(routes, '/meru-speak/message', undefined, '/meru-speak/message?session=session-nope&message=m-1')
  const missingBody = JSON.parse(missing.body)
  assert.equal(missing.status, 200)
  assert.equal(missingBody.ok, false)
  assert.equal(missingBody.code, 'E_TRANSCRIPT_NO_LEDGER')
  assert.equal(missingBody.text, '')
  const hot = await call(routes, '/meru-speak/hot', undefined, '/meru-speak/hot?session=session-nope')
  const hotBody = JSON.parse(hot.body)
  assert.equal(hotBody.ok, false)
  assert.equal(hotBody.hot, false)
  // No parameters at all is a caller bug, not an empty ledger.
  const bad = await call(routes, '/meru-speak/message')
  assert.equal(bad.status, 400)
  assert.equal(JSON.parse(bad.body).code, 'E_SPEAK_ARGS')
  assert.ok(home.length > 0)
})

test('config is a URL-safe view: enabled, hasKey, and never the key itself', async () => {
  const { routes } = mount()
  const res = await call(routes, '/meru-speak/config')
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.hasKey, true)
  assert.equal(body.enabled, true)
  assert.match(res.headers['content-type'], /application\/json/)
  assert.doesNotMatch(res.body, /sk-host-secret/)
})

test('pending says 204 when the mailbox is empty', async () => {
  const { routes } = mount()
  const res = await call(routes, '/meru-speak/pending')
  assert.equal(res.status, 204)
  assert.equal(res.body, '')
})

test('mute writes speech.json through the runtime, and rejects an empty sessionId', async () => {
  const { routes, path } = mount()
  const res = await call(routes, '/meru-speak/mute', { sessionId: 'session-a', muted: true })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).ok, true)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mutedSessions, ['session-a'])

  const bad = await call(routes, '/meru-speak/mute', { sessionId: '', muted: true })
  assert.equal(bad.status, 400)
  assert.equal(JSON.parse(bad.body).code, 'E_SPEAK_BAD_SESSION')

  const notJson = await call(routes, '/meru-speak/mute', '{ nope')
  assert.equal(notJson.status, 400)
})

test('synthesize refuses an empty text and reports provider trouble as a code', async () => {
  const { routes } = mount()
  const empty = await call(routes, '/meru-speak/synthesize', { text: '   ' })
  assert.equal(empty.status, 400)
  assert.equal(JSON.parse(empty.body).code, 'E_SPEAK_TEXT')

  // 没有真网络：这条会走到 fetch 失败，必须回成码而不是抛。
  const failed = await call(routes, '/meru-speak/synthesize', { text: '你好。' })
  assert.ok(failed.status === 502 || failed.status === 200)
  const body = JSON.parse(failed.body)
  assert.equal(body.ok, false)
  assert.ok(typeof body.code === 'string' && body.code.startsWith('E_SPEAK_'))
  assert.doesNotMatch(failed.body, /sk-host-secret/)
})

test('report ignores an unknown id without failing the request', async () => {
  const { routes } = mount()
  const res = await call(routes, '/meru-speak/report', { id: 'not-a-real-id', status: 'played' })
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'E_SPEAK_UNKNOWN_ITEM')
})

test('a request body over the limit is refused, not buffered forever', async () => {
  const { routes } = mount()
  const big = { text: 'x'.repeat(20 * 1024) }
  const res = await call(routes, '/meru-speak/synthesize', big)
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).code, 'E_SPEAK_TEXT')
})


/* 3.21.3: the two routes the global auto-read driver needs. The ledger here is a
   real zstd frame — the index reads it the same way it reads a live Session. */
function writeLedger(home, sessionId, events) {
  const dir = join(home, 'sessions', '--C-work--', sessionId)
  mkdirSync(dir, { recursive: true })
  const text = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(text, 'utf8')))
}

test('3.21.3: new answers with the newest assistant message per Session, and only that', async () => {
  const { routes, home } = mount()
  const now = Date.now()
  writeLedger(home, 'session-two', [
    { type: 'user/message', seq: 1, time: now - 5000, data: { id: 'u-1', role: 'user', content: [{ type: 'text', text: '问一句' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, time: now - 4000, data: { message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: '第一句回答' }], source: { kind: 'model' } } } },
    { type: 'assistant/message', seq: 3, time: now - 3000, data: { message: { id: 'a-2', role: 'assistant', content: [{ type: 'text', text: '第二句回答' }], source: { kind: 'model' } } } },
  ])
  const res = await call(routes, '/meru-speak/new', undefined, '/meru-speak/new?since=' + (now - 10000))
  const body = JSON.parse(res.body)
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.enabled, true)
  assert.equal(body.items.length, 1, 'one item per Session, not one per answer')
  assert.equal(body.items[0].sessionId, 'session-two')
  assert.equal(body.items[0].messageId, 'a-2')
  assert.match(body.items[0].text, /第二句回答/)

  const bad = await call(routes, '/meru-speak/new', undefined, '/meru-speak/new?since=nope')
  assert.equal(bad.status, 400)
  assert.equal(JSON.parse(bad.body).code, 'E_SPEAK_ARGS')
})

test('3.21.3: new spends nothing when speech is switched off', async () => {
  const { routes, path } = mount()
  writeFileSync(path, JSON.stringify({ ...speech.SPEECH_DEFAULTS, enabled: false, apiKey: 'sk-host-secret' }), 'utf8')
  const res = await call(routes, '/meru-speak/new', undefined, '/meru-speak/new?since=0')
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.enabled, false)
  assert.deepEqual(body.items, [])
})

test('3.21.3: owner names the Session that holds a message, and says so when nobody does', async () => {
  const { routes, home } = mount()
  const now = Date.now()
  writeLedger(home, 'session-owner', [
    { type: 'user/message', seq: 1, time: now - 5000, data: { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, time: now - 4000, data: { message: { id: 'a-owned', role: 'assistant', content: [{ type: 'text', text: '答' }], source: { kind: 'model' } } } },
  ])
  const found = await call(routes, '/meru-speak/owner', undefined, '/meru-speak/owner?message=a-owned')
  const foundBody = JSON.parse(found.body)
  assert.equal(foundBody.ok, true)
  assert.equal(foundBody.sessionId, 'session-owner')

  const missing = await call(routes, '/meru-speak/owner', undefined, '/meru-speak/owner?message=nobody')
  const missingBody = JSON.parse(missing.body)
  assert.equal(missingBody.ok, false)
  assert.equal(missingBody.sessionId, '')

  const bad = await call(routes, '/meru-speak/owner')
  assert.equal(bad.status, 400)
  assert.equal(JSON.parse(bad.body).code, 'E_SPEAK_ARGS')
})
