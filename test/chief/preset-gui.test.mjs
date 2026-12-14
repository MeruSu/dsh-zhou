/* 预设切换胶囊：两条 Host 路由 + 共用的写入函数。

   路由这一层没法从外面注入 core：`preset-gui-host.js` 读的是
   `lib/chief/index.js` 的模块级单例 `activeCore()`，只有 chief 自己的
   `apply()` 会写它。所以这里走的是「真的把它装上」这条路：用假 ctx 调一次
   chief 的 `apply()`（关掉工具/备忘/审计/持久化），再把拿到的那一个 core
   实例上的 `listSessions` / `isRunning` 盖成假的。路由自己不知道区别。

   不联网、不碰真实 DSH_HOME；临时目录一律 mkdtemp + finally 删除。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const chief = await import(pathToFileURL(join(root, 'lib', 'chief', 'index.js')).href)
const host = await import(pathToFileURL(join(root, 'preset-gui-host.js')).href)
const { applyPreset } = await import(pathToFileURL(join(root, 'lib', 'chief', 'preset-apply.js')).href)
const { lastSelectedPresetInLedger } = await import(pathToFileURL(join(root, 'lib', 'chief', 'preset-write.js')).href)

const REGISTRY = [
  { id: 'prunus', name: 'Prunus 开发' },
  { id: 'standard', name: '标准' },
]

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
  req.destroy = () => {}
  if (body !== undefined) {
    const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    setImmediate(() => { req.emit('data', payload); req.emit('end') })
  } else {
    setImmediate(() => req.emit('end'))
  }
  return req
}

/* 一个假的 live Session 存储：append 同步改 seq，flush 记一笔。 */
function liveStore(rows) {
  const appended = []
  const flushed = []
  const live = {
    seq: 5,
    append(type, data) {
      appended.push({ type, data })
      live.seq += 1
      return { seq: live.seq }
    },
  }
  const id = rows[0]?.sessionId ?? 's1'
  const sessions = {
    get: (sessionId) => (sessionId === id ? live : undefined),
    flush: async (session) => { flushed.push(session); return true },
  }
  return { sessions, appended, flushed }
}

/* `running` 可以是数组（按次序回放），也可以是函数（永远同一个答案）。 */
function mount({ rows = [], running = [], presets = REGISTRY, presetMode = 'registry', sessions } = {}) {
  const routes = new Map()
  const ctx = {
    effect(fn) { fn(); return () => {} },
    on() { return () => {} },
    logger: {},
    get(name, fallback) {
      if (name === 'sessions') return sessions
      if (name === 'agentPresets') {
        if (presetMode === 'throw') throw new Error('registry unavailable')
        if (presetMode === 'missing') return undefined
        // 表单读的是 service.list() 或 service.presets；这里给后者。
        return { presets }
      }
      return fallback
    },
    webServer: {
      register({ path, handler }) {
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
  }
  // 这一句只是为了让 chief 的 activeCore() 指向一个实例；其余能力全关。
  chief.apply(ctx, {
    tools: false,
    memo: false,
    clockLine: false,
    taskTimeouts: false,
    persistState: false,
    audit: false,
    messages: { enabled: false },
  })
  const core = chief.activeCore()
  const queue = Array.isArray(running) ? [...running] : null
  core.listSessions = async () => ({ total: rows.length, shown: rows.length, entries: rows })
  core.isRunning = async () => {
    if (typeof running === 'function') return running()
    return queue.length > 0 ? queue.shift() === true : false
  }
  host.apply(ctx)
  return { routes, core }
}

async function call(routes, path, body, url) {
  const handler = routes.get(path)
  assert.ok(handler, `${path} must be registered`)
  const res = fakeResponse()
  await handler(fakeRequest(body, url), res)
  return { res, body: res.body === '' ? '' : JSON.parse(res.body) }
}

const row = (extra = {}) => ({ sessionId: 's1', preset: 'prunus', name: 'A', state: 'open', cwd: 'C:\\work', ...extra })

test('list names the current preset and the registry source', async () => {
  const { routes } = mount({ rows: [row()], running: [false], presets: REGISTRY })
  const { res, body } = await call(routes, '/meru-preset/list', undefined, '/meru-preset/list?sessionId=s1')
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.current, 'prunus')
  assert.equal(body.source, 'registry')
  assert.equal(body.busy, false)
  assert.equal(body.presets.length, 2)
  // 3.36.5: the form shows `id name`, because the id is what a write sends and
  // the name is what a reader recognises. Neither alone is enough.
  assert.equal(body.presets[0].label, 'prunus Prunus 开发')
  assert.equal(body.presets[0].id, 'prunus', 'the write still sends the bare id')
  assert.deepEqual(host.inject, ['webServer'])
})

test('list falls back to the built-in candidates when the registry is unreadable', async () => {
  const expected = ['standard', 'cordis', 'temp', 'ptc', 'minimal']
  for (const presetMode of ['missing', 'throw']) {
    const { routes } = mount({ rows: [row()], running: [false], presetMode })
    const { body } = await call(routes, '/meru-preset/list', undefined, '/meru-preset/list?sessionId=s1')
    assert.equal(body.source, 'fallback', presetMode)
    assert.deepEqual(body.presets.map((item) => item.id), expected, presetMode)
  }
})

test('list refuses a request without a sessionId', async () => {
  const { routes } = mount({ rows: [row()], running: [false] })
  const { res, body } = await call(routes, '/meru-preset/list', undefined, '/meru-preset/list')
  assert.equal(res.status, 400)
  assert.equal(body.code, 'E_PRESET_BAD_REQUEST')
})

test('set waits for a running turn and then writes', async () => {
  const rows = [row()]
  const { sessions, appended, flushed } = liveStore(rows)
  const { routes } = mount({ rows, running: [true, true, false], sessions })
  const { res, body } = await call(routes, '/meru-preset/set', { sessionId: 's1', preset: 'wisteria', waitMs: 3000 })
  assert.equal(res.status, 200)
  assert.equal(body.via, 'user')
  assert.ok(body.waitedMs >= 700, `waited at least one poll, got ${body.waitedMs}`)
  // 写入真的发生了：一次 append + 一次 flush，内容就是新预设。
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'agent-preset/selected')
  assert.deepEqual(appended[0].data, { agentPreset: 'wisteria' })
  await new Promise((done) => setImmediate(done))
  assert.equal(flushed.length, 1)
  // 回执必须说得清这次真的落了盘：await 修好之后 `applied`/`wrote` 都是真的。
  assert.equal(body.ok, true)
  assert.equal(body.applied, true)
  assert.equal(body.wrote, true)
  assert.equal(body.channel, 'live')
  assert.equal(body.recordChanged, true)
  assert.equal(body.from, 'prunus')
  assert.equal(body.to, 'wisteria')
})

test('set gives up after the wait window and writes nothing', async () => {
  const rows = [row()]
  const { sessions, appended } = liveStore(rows)
  const { routes } = mount({ rows, running: () => true, sessions })
  const { res, body } = await call(routes, '/meru-preset/set', { sessionId: 's1', preset: 'wisteria', waitMs: 200 })
  assert.equal(res.status, 200)
  assert.equal(body.code, 'E_PRESET_STILL_RUNNING')
  assert.equal(body.wrote, false)
  assert.equal(body.to, 'wisteria')
  assert.equal(appended.length, 0)
  assert.ok(body.waitedMs >= 200)
})

test('set reports no change when the preset is already recorded', async () => {
  const rows = [row({ preset: 'prunus' })]
  const { sessions, appended } = liveStore(rows)
  const { routes } = mount({ rows, running: [false], sessions })
  const { body } = await call(routes, '/meru-preset/set', { sessionId: 's1', preset: 'prunus' })
  assert.equal(body.noChange, true)
  assert.equal(body.applied, false)
  assert.equal(body.wrote, false)
  assert.equal(appended.length, 0)
})

test('set refuses an archived session', async () => {
  const rows = [row({ state: 'archived', preset: 'standard' })]
  const { sessions, appended } = liveStore(rows)
  const { routes } = mount({ rows, running: [false], sessions })
  const { body } = await call(routes, '/meru-preset/set', { sessionId: 's1', preset: 'prunus' })
  assert.equal(body.code, 'E_PRESET_ARCHIVED')
  assert.equal(body.wrote, false)
  assert.equal(appended.length, 0)
})

/* 工具那条路（mps_set_preset）里 agent 改自己会被 E_PRESET_SELF 拒；
   这条路是「用户点的」，没有 caller，因此不受那条规矩约束——这里只证明
   它能写成功，工具本身不在本文件里测。 */
test('the user route is not gated by the self rule', async () => {
  const rows = [row({ sessionId: 's-self', preset: 'standard' })]
  const { sessions, appended } = liveStore(rows)
  const { routes } = mount({ rows, running: [false], sessions })
  const { res, body } = await call(routes, '/meru-preset/set', { sessionId: 's-self', preset: 'prunus' })
  assert.equal(res.status, 200)
  assert.equal(body.via, 'user')
  assert.notEqual(body.code, 'E_PRESET_SELF')
  assert.equal(appended.length, 1)
  assert.deepEqual(appended[0].data, { agentPreset: 'prunus' })
  // 「人是发起者」：没有 caller，就没有「不能改自己」这条；写入照常发生。
  assert.equal(body.ok, true)
  assert.equal(body.applied, true)
  assert.equal(body.wrote, true)
})

/* 冷会话：在临时 home 里放一个真的 zstd 账本。目录 slug 与
   preset-write.js 的 slugForCwd 同一算法（--C-work-- 这种形状）。 */
function coldLedger(home, cwd, sessionId) {
  const slug = `--${cwd.replace(/^([A-Za-z]):/, '$1').replace(/[\\/]+/g, '-').replace(/^-+|-+$/g, '')}--`
  const dir = join(home, 'sessions', slug, sessionId)
  mkdirSync(dir, { recursive: true })
  const text = [
    { type: 'session', seq: 0, agentPreset: 'standard', data: { cwd } },
    { type: 'user/message', seq: 1, data: { id: 'u-1' } },
  ].map((event) => JSON.stringify(event)).join('\n') + '\n'
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, zstdCompressSync(Buffer.from(text, 'utf8')))
  return file
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

const noRegistry = { get: (_name, fallback) => fallback }

test('a dry run on a cold ledger writes no bytes', async () => {
  const home = tempDir('zhou-preset-dry-')
  try {
    const cwd = 'C:\\work\\preset-gui-dry'
    const file = coldLedger(home, cwd, 'session-cold')
    const before = statSync(file).size
    const result = await applyPreset({
      core: { sessionStore: { get: () => undefined } },
      ctx: noRegistry,
      entry: { sessionId: 'session-cold', cwd, title: 'Cold' },
      sessionId: 'session-cold',
      from: 'standard',
      to: 'prunus',
      dryRun: true,
      home,
      warnings: [],
    })
    assert.equal(result.channel, 'file')
    assert.equal(result.applied, false)
    assert.equal(result.dryRun, true)
    assert.equal(result.seqAfter, result.seqBefore + 1)
    assert.ok(result.steps.includes('dry-run'))
    assert.equal(statSync(file).size, before)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a cold write appends exactly one frame and reports it', async () => {
  const home = tempDir('zhou-preset-cold-')
  const backups = tempDir('zhou-preset-backups-')
  try {
    const cwd = 'C:\\work\\preset-gui-cold'
    const file = coldLedger(home, cwd, 'session-cold')
    const before = statSync(file).size
    const result = await applyPreset({
      core: { sessionStore: { get: () => undefined } },
      ctx: noRegistry,
      entry: { sessionId: 'session-cold', cwd, title: 'Cold' },
      sessionId: 'session-cold',
      from: 'standard',
      to: 'prunus',
      dryRun: false,
      callerLabel: 'user',
      home,
      backupRoot: { ok: true, root: backups },
      warnings: [],
    })
    assert.equal(result.channel, 'file')
    assert.equal(result.applied, true)
    assert.equal(result.recordChanged, true)
    assert.equal(result.seqBefore, 1)
    assert.equal(result.seqAfter, 2)
    assert.ok(result.bytesAfter > before)
    assert.ok(statSync(file).size > before)
    const tail = lastSelectedPresetInLedger(file)
    assert.equal(tail.ok, true)
    assert.equal(tail.preset, 'prunus')
    assert.ok(result.backupPath.startsWith(backups))
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(backups, { recursive: true, force: true })
  }
})

test('list shows id plus the registry name, and the built-in name when the registry has none', async () => {
  const registry = [
    { id: 'chat', name: '聊天模式' },
    { id: 'standard' },
    { id: 'minimal', name: 'minimal' },
  ]
  const { routes } = mount({ rows: [row()], running: [false], presets: registry })
  const { body } = await call(routes, '/meru-preset/list', undefined, '/meru-preset/list?sessionId=s1')
  const labels = body.presets.map((item) => item.label)
  assert.deepEqual(labels, ['chat 聊天模式', 'standard 标准模式', 'minimal 极简模式'])
  assert.deepEqual(body.presets.map((item) => item.id), ['chat', 'standard', 'minimal'])
})

test('an id nobody knows is shown as itself rather than given an invented name', async () => {
  const { routes } = mount({ rows: [row()], running: [false], presets: [{ id: 'my-preset' }] })
  const { body } = await call(routes, '/meru-preset/list', undefined, '/meru-preset/list?sessionId=s1')
  assert.equal(body.presets[0].label, 'my-preset')
})
