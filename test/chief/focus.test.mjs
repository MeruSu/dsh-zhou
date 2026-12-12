/* 3.31.1 「谁在说话就把谁的会话切到眼前」：宿主那半边读数，浏览器那半边判决。

   宿主半边直接 import lib/chief/focus.js（真模块，不是副本）；浏览器半边用
   speech-client.test.mjs 同一套办法载入真 client.js，取 factory 导出的
   module.exports.focus —— 测的是发布出去的那份代码。

   浏览器那半边把 fetch / 时钟 / 可见性 / openSession 全部注入，所以「会不会
   切」是一个纯判决，不依赖定时器，也不联网。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { FOCUS_PATH, focusHandler, focusPath, readFocus } from '../../lib/chief/focus.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'zhou-focus-'))
  return {
    home,
    write(value) {
      mkdirSync(join(home, 'dsh-meru'), { recursive: true })
      writeFileSync(focusPath(home), typeof value === 'string' ? value : JSON.stringify(value))
    },
    drop() { rmSync(home, { recursive: true, force: true }) },
  }
}

function fakeRes() {
  const out = { status: 0, headers: null, body: '' }
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers },
    end(text) { out.body = String(text ?? '') },
  }
}

/* --- 宿主：读数 ---------------------------------------------------------- */

test('focus: a written request reads back as an object', () => {
  const box = freshHome()
  try {
    box.write({ sessionId: 's-1', at: 1000, reason: 'speak' })
    assert.deepEqual(readFocus(box.home), { sessionId: 's-1', at: 1000 })
  } finally { box.drop() }
})

test('focus: nothing written is null, not an error', () => {
  const box = freshHome()
  try {
    assert.equal(readFocus(box.home), null)
    assert.equal(readFocus(''), null)
    assert.equal(readFocus(undefined), null)
  } finally { box.drop() }
})

test('focus: half-written JSON and wrong field types are null', () => {
  const box = freshHome()
  try {
    box.write('{"sessionId":"s-1",')
    assert.equal(readFocus(box.home), null)
    box.write({ sessionId: '', at: 1000 })
    assert.equal(readFocus(box.home), null)
    box.write({ sessionId: 's-1', at: '1000' })
    assert.equal(readFocus(box.home), null)
    box.write({ sessionId: 42, at: 1000 })
    assert.equal(readFocus(box.home), null)
    box.write([1, 2, 3])
    assert.equal(readFocus(box.home), null)
  } finally { box.drop() }
})

/* --- 宿主：路由 ---------------------------------------------------------- */

async function call(handler, method) {
  const res = fakeRes()
  await handler({ method }, res)
  return { status: res.out.status, body: JSON.parse(res.out.body) }
}

test('focus route: GET answers ok+focus, POST is refused', async () => {
  assert.equal(FOCUS_PATH, '/dsh-zhou/focus')
  const box = freshHome()
  try {
    const handler = focusHandler(() => box.home)
    assert.deepEqual(await call(handler, 'GET'), { status: 200, body: { ok: true, focus: null } })
    box.write({ sessionId: 's-2', at: 2000 })
    assert.deepEqual(await call(handler, 'GET'), { status: 200, body: { ok: true, focus: { sessionId: 's-2', at: 2000 } } })
    const refused = await call(handler, 'POST')
    assert.equal(refused.status, 405)
    assert.equal(refused.body.code, 'E_FOCUS_METHOD')
  } finally { box.drop() }
})

/* --- 浏览器：判决 -------------------------------------------------------- */

function loadClientHalf() {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const document = {
    createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, setAttribute() {}, addEventListener() {} }),
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    visibilityState: 'visible',
  }
  const window = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setInterval: () => 1,
  }
  let captured
  window.__ModuleLoader__ = { load: (entry) => { captured = entry } }
  const sandbox = {
    window,
    document,
    localStorage: window.localStorage,
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL,
    fetch: async () => { throw new Error('no network in tests') },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(captured, 'client.js must register itself with __ModuleLoader__')
  const react = {
    createElement: () => null,
    Fragment: 'Fragment',
    useEffect() {},
    useState: (value) => [value, () => {}],
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
    useSyncExternalStore: () => undefined,
  }
  return captured.factory((spec) => (spec === 'react' ? react : {}))
}

const client = loadClientHalf()
const focus = client.focus
assert.ok(focus, 'client.js must export the focus helpers')

const focused = (sessionId, at) => async () => ({ ok: true, json: async () => ({ ok: true, focus: { sessionId, at } }) })

test('focus step: a fresh request opens that Session once', async () => {
  const opened = []
  const next = await focus.focusStep({
    fetchImpl: focused('s-open', 1_000),
    openSession: (id) => opened.push(id),
    now: 5_000,
    visibility: 'visible',
    lastAt: 0,
  })
  assert.deepEqual(opened, ['s-open'])
  // the value comes from the vm realm, so compare its fields, not its prototype
  assert.equal(next.opened, true)
  assert.equal(next.lastAt, 1_000)
})

test('focus step: an older or already-handled request is ignored', async () => {
  const opened = []
  const base = { openSession: (id) => opened.push(id), now: 5_000, visibility: 'visible' }
  assert.equal((await focus.focusStep({ ...base, fetchImpl: focused('s-old', 1_000), lastAt: 1_000 })).opened, false)
  assert.equal((await focus.focusStep({ ...base, fetchImpl: focused('s-old', 900), lastAt: 1_000 })).opened, false)
  assert.deepEqual(opened, [])
})

test('focus step: a request older than 60 s is ignored', async () => {
  const opened = []
  const next = await focus.focusStep({
    fetchImpl: focused('s-stale', 1_000),
    openSession: (id) => opened.push(id),
    now: 1_000 + 60_000 + 1,
    visibility: 'visible',
    lastAt: 0,
  })
  assert.deepEqual(opened, [])
  assert.equal(next.opened, false)
})

test('focus step: a hidden tab skips the beat without even fetching', async () => {
  let calls = 0
  const opened = []
  const next = await focus.focusStep({
    fetchImpl: async (url) => { calls += 1; return { ok: true, json: async () => ({ ok: true, focus: { sessionId: 's-hidden', at: 1_000 } }) } },
    openSession: (id) => opened.push(id),
    now: 5_000,
    visibility: 'hidden',
    lastAt: 0,
  })
  assert.equal(calls, 0)
  assert.deepEqual(opened, [])
  assert.equal(next.opened, false)
})

test('focus step: no uiWorkspace, a broken response, or a network error is silence', async () => {
  const base = { now: 5_000, visibility: 'visible', lastAt: 0 }
  assert.equal((await focus.focusStep({ ...base, fetchImpl: focused('s-x', 1_000) })).opened, false)
  assert.equal((await focus.focusStep({ ...base, fetchImpl: async () => ({ ok: false }) })).opened, false)
  assert.equal((await focus.focusStep({ ...base, fetchImpl: async () => { throw new Error('boom') } })).opened, false)
  assert.equal((await focus.focusStep({ ...base, fetchImpl: async () => ({ ok: true, json: async () => null }) })).opened, false)
})

test('focus: the page wires the poll on a timer, not on a component', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.match(source, /window\.setInterval\(focusTick, FOCUS_POLL_MS\)/)
  assert.match(source, /'\/dsh-zhou\/focus'/)
  assert.match(source, /const FOCUS_POLL_MS = 1500/)
  assert.match(source, /const FOCUS_FRESH_MS = 60000/)
})

test('focus: the timer is registered before the slots guard, so a page without slots still follows', () => {
  // Following the Session that spoke has nothing to do with slots or React; if the
  // timer ever slips back below either `return`, those pages silently stop switching.
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const timer = source.indexOf('window.setInterval(focusTick, FOCUS_POLL_MS)')
  const guards = [
    "      if (!slots || typeof slots.register !== 'function') { console.warn('dsh-zhou: slots service unavailable'); return }",
    "      if (!React) { console.warn('dsh-zhou: React unavailable'); return }",
  ]
  assert.notEqual(timer, -1)
  for (const guard of guards) {
    const at = source.indexOf(guard)
    assert.notEqual(at, -1, `guard not found: ${guard.slice(0, 40)}`)
    assert.ok(timer < at, 'the focus timer must be registered before this early return')
  }
})
