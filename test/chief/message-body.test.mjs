/* 消息 tab 的正文取数：点开消息之后，正文必须真的落地。

   3.3.1 实机坏过一次：抽屉永远停在「读取正文…」。根因是 effect 依赖了整个
   `picked` 对象——effect 里先 setPicked(loading)，对象换新 → 依赖变 → 清理把
   `alive` 置 false → 第一次 fetch 回来被丢掉，而 loading 又早退，于是死循环。

   这里用一个最小 effect 运行时复现那条依赖语义（依赖数组逐项 Object.is 比较、
   依赖变了先跑清理再跑 effect），跑真正被 client.js 导出的 messageBodyDeps /
   messageBodyLoad。第二组故意装回旧接法，证明这套装置能分出对错。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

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
  }
  const window = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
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

/* 最小 effect 运行时：只做 React 会做的那两件事——
   依赖数组逐项比较；依赖变了先跑上一次的清理，再跑新的 effect。 */
function makeRuntime(depsOf, load) {
  let state = null
  let lastDeps = null
  let cleanup = null
  let renders = 0
  let scheduled = false

  const setPicked = (updater) => {
    state = typeof updater === 'function' ? updater(state) : updater
    // React 在 effect 里 setState 不会当场重渲染：这次 effect 会先跑完、登记好
    // 清理函数，重渲染（以及清理）排在后面。这里照抄这个顺序。
    if (!scheduled) {
      scheduled = true
      Promise.resolve().then(() => { scheduled = false; render() })
    }
  }

  function render() {
    if (!state) return
    renders += 1
    const deps = depsOf(state)
    const changed = !lastDeps
      || deps.length !== lastDeps.length
      || deps.some((value, index) => !Object.is(value, lastDeps[index]))
    if (!changed) return
    if (typeof cleanup === 'function') cleanup()
    lastDeps = deps
    cleanup = load(state, setPicked) || null
  }

  return {
    open(record) { state = record; render() },
    get state() { return state },
    get renders() { return renders },
  }
}

const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

const fakeRead = (text) => (id) => Promise.resolve({ status: 'ok', data: { ok: true, id, text } })

test('点开一条消息之后，正文必须落地，且不再是 loading', async () => {
  const runtime = makeRuntime(
    client.messageBodyDeps,
    (state, setPicked) => {
      const id = state && state.messageId
      if (!id) return undefined
      return client.messageBodyLoad(id, fakeRead('收到，留档测试'), setPicked)
    },
  )
  runtime.open({ messageId: '6bbe7700600c', loading: true, fromTitle: '👑 溯' })
  await flush()
  assert.equal(runtime.state.loading, false, 'loading 必须落下')
  assert.equal(runtime.state.body, '收到，留档测试', '正文必须是接口返回的那段文字')
  assert.equal(runtime.state.bodyOk, true)
  assert.equal(runtime.state.bodyError, undefined)
})

test('反证：依赖改回整个 picked（旧接法）就该卡死，这套装置分得出对错', async () => {
  const oldDeps = (picked) => [picked]
  const oldLoad = (state, setPicked) => {
    if (!state || state.body !== undefined || state.loading) return undefined
    const id = state.messageId
    setPicked((current) => (current && current.messageId === id ? { ...current, loading: true } : current))
    return client.messageBodyLoad(id, fakeRead('收到，留档测试'), setPicked)
  }
  const runtime = makeRuntime(oldDeps, oldLoad)
  runtime.open({ messageId: '6bbe7700600c', loading: false })
  await flush()
  assert.equal(runtime.state.loading, true, '旧接法必须复现「永远读取正文…」')
  assert.equal(runtime.state.body, undefined, '旧接法拿不到正文')
})

test('迟到的答案属于另一条消息时，不许覆盖当前抽屉', async () => {
  let resolveFirst
  const slowFirst = (id) => new Promise((resolve) => {
    resolveFirst = () => resolve({ status: 'ok', data: { ok: true, id, text: '第一条的旧答案' } })
  })
  const readers = { a: slowFirst, b: fakeRead('第二条') }
  const runtime = makeRuntime(
    client.messageBodyDeps,
    (state, setPicked) => client.messageBodyLoad(state.messageId, readers[state.messageId], setPicked),
  )
  runtime.open({ messageId: 'a', loading: true })
  await flush()
  runtime.open({ messageId: 'b', loading: true })
  await flush()
  resolveFirst()
  await flush()
  assert.equal(runtime.state.messageId, 'b')
  assert.equal(runtime.state.body, '第二条')
})

test('接线：MessagesPage 的 effect 必须用 messageBodyDeps(messageId)，不许退回 [picked]', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.equal(source.includes('}, messageBodyDeps(picked))'), true, '取正文的 effect 必须走 messageBodyDeps(picked)')
  assert.equal(source.includes('picked.loading) return undefined'), false, '不许再有「loading 就早退」')
  assert.equal(source.includes('setPicked({ ...record, loading: true })'), true, '点开时就要把 loading 置起来')
  const effectAt = source.indexOf('}, messageBodyDeps(picked))')
  const window = source.slice(Math.max(0, effectAt - 400), effectAt)
  assert.equal(window.includes('MESSAGES_BODY_ENDPOINT'), true, '这一段就是取正文的那个 effect')
})
