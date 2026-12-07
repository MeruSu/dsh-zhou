/* 3.24.x `/meru-temp/*`：胶囊问「这个会话会被自动清理吗」的那两条路由。

   这一组测的是**真写的文件**：`POST /meru-temp/mark` 必须落到
   `storages/temp-pending.json` 里 —— 也就是清扫器真正读的那张表。
   旧的浏览器半边只写 `localStorage`，点「永久」之后宿主队列行还在、照样被扫，
   而这组用例在改之前是红的（没有路由、文件里什么都不会出现）。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const host = await import(pathToFileURL(join(root, 'temp-queue-host.js')).href)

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
    setImmediate(() => { req.emit('end') })
  }
  req.destroy = () => {}
  return req
}

function mount() {
  const home = mkdtempSync(join(tmpdir(), 'zhou-temp-queue-'))
  mkdirSync(join(home, 'storages'), { recursive: true })
  process.env.DSH_HOME = home
  const routes = new Map()
  const ctx = {
    effect(fn) { fn(); return () => {} },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } },
  }
  host.apply(ctx)
  return { routes, home, file: join(home, 'storages', 'temp-pending.json') }
}

async function call(routes, path, body, url) {
  const handler = routes.get(path)
  assert.ok(handler, `${path} must be registered`)
  const res = fakeResponse()
  await handler(fakeRequest(body, url), res)
  return { status: res.status, json: res.body === '' ? null : JSON.parse(res.body) }
}

function tableOf(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed?.entries) ? parsed.entries : []
  } catch {
    return []
  }
}

test('the two routes are mounted, and nothing else', () => {
  const { routes } = mount()
  assert.deepEqual([...routes.keys()].sort(), ['/meru-temp/mark', '/meru-temp/state'])
})

test('state answers from the Host queue, not from the browser', async () => {
  const { routes } = mount()
  const { status, json } = await call(routes, '/meru-temp/state', undefined, '/meru-temp/state?id=s-quiet')

  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.temp, false, 'an unlisted Session is permanent by default')
  assert.equal(json.idleHours, 3)
  assert.equal(json.enabled, true)
  assert.equal(json.source, 'host')
})

test('marking temporary really writes the row the sweeper reads', async () => {
  const { routes, file } = mount()
  const marked = await call(routes, '/meru-temp/mark', { sessionId: 's-marked', temp: true })

  assert.equal(marked.status, 200)
  assert.equal(marked.json.ok, true)
  assert.equal(marked.json.temp, true)

  const rows = tableOf(file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sessionId, 's-marked')
  assert.equal(rows[0].reason, 'manual', 'a hand mark is distinguishable from a sweep enrolment')
  assert.equal(typeof rows[0].addedAt, 'number')

  const read = await call(routes, '/meru-temp/state', undefined, '/meru-temp/state?id=s-marked')
  assert.equal(read.json.temp, true, 'the same queue answers the panel after the click')
  assert.equal(read.json.reason, 'manual')
})

test('marking permanent deletes the row, which is the only thing that keeps the sweeper away', async () => {
  const { routes, file } = mount()
  await call(routes, '/meru-temp/mark', { sessionId: 's-keep', temp: true })
  assert.equal(tableOf(file).length, 1)

  const kept = await call(routes, '/meru-temp/mark', { sessionId: 's-keep', temp: false })
  assert.equal(kept.status, 200)
  assert.equal(kept.json.temp, false)
  assert.deepEqual(tableOf(file), [])

  const read = await call(routes, '/meru-temp/state', undefined, '/meru-temp/state?id=s-keep')
  assert.equal(read.json.temp, false)
})

test('a mark carries an optional per-Session threshold into the row', async () => {
  const { routes, file } = mount()
  await call(routes, '/meru-temp/mark', { sessionId: 's-short', temp: true, minutes: 45 })

  const rows = tableOf(file)
  assert.equal(rows[0].minutes, 45)
})

test('a malformed mark is refused instead of silently doing nothing', async () => {
  const { routes, file } = mount()
  const noId = await call(routes, '/meru-temp/mark', { temp: true })
  assert.equal(noId.status, 400)
  assert.equal(noId.json.code, 'E_TEMP_BAD_REQUEST')

  const noFlag = await call(routes, '/meru-temp/mark', { sessionId: 's-x' })
  assert.equal(noFlag.status, 400)

  assert.deepEqual(tableOf(file), [])
})

test('a state question without an id is a bad request, not a guess', async () => {
  const { routes } = mount()
  const { status, json } = await call(routes, '/meru-temp/state', undefined, '/meru-temp/state')
  assert.equal(status, 400)
  assert.equal(json.code, 'E_TEMP_BAD_REQUEST')
})

test('an unreadable table is reported as a failure, not as "permanent"', async () => {
  const { routes, file } = mount()
  writeFileSync(file, '{ this is not json', 'utf8')

  const { status, json } = await call(routes, '/meru-temp/state', undefined, '/meru-temp/state?id=s-any')
  assert.equal(status, 503)
  assert.equal(json.ok, false)
  assert.equal(json.code, 'E_TEMP_TABLE_UNREADABLE')
})
