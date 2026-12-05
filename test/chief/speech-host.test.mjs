/* 3.21.0 语音的 Host 路由：五条 `/meru-speak/*`。

   用假的 webServer 收下路由表，用假的 req/res 直接调 handler —— 这样测的是
   真正注册进去的那几个函数，不需要起宿主。重点有两件：静音走的是持久化路径
   （speech.json 真被改写），以及任何回执里都不出现密钥。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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

test('the seven routes are registered and nothing else', () => {
  const { routes } = mount()
  assert.deepEqual([...routes.keys()].sort(), [
    '/meru-speak/config',
    '/meru-speak/hot',
    '/meru-speak/message',
    '/meru-speak/mute',
    '/meru-speak/pending',
    '/meru-speak/report',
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
