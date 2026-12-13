/* 3.23.0 浏览器半边：标题旁那个换预设的胶囊，判断逻辑全是纯函数，
   这里用真的 client.js 跑（照 speech-client.test.mjs 的办法载入），
   测的是发布出去的那份代码，不是一份副本。

   四组：选项名字 / 列表来源备注 / 结果文案分档 / 从 slot props 取 sessionId。 */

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
    /* A real tree rather than null: a component that throws while rendering has to throw
       here too, otherwise "it renders" is a claim no test can make. */
    createElement: (type, props, ...children) => ({ type, props, children }),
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
const preset = client.presetSwitch
assert.ok(preset, 'client.js must export the presetSwitch helpers')

test('an option shows its label, and falls back to the id when the label is empty', () => {
  assert.equal(preset.presetOptionLabel({ id: 'prunus', label: 'Prunus 开发' }), 'Prunus 开发')
  assert.equal(preset.presetOptionLabel({ id: 'prunus', label: '  ' }), 'prunus')
  assert.equal(preset.presetOptionLabel({ id: 'prunus' }), 'prunus')
  assert.equal(preset.presetOptionLabel({}), '')
})

test('the fallback source says so, the registry source says nothing', () => {
  assert.equal(preset.presetListNote({ source: 'fallback' }), '列表来自内置候选，未能读取注册表')
  assert.equal(preset.presetListNote({ source: 'registry' }), '')
  assert.equal(preset.presetListNote({}), '')
})

test('a running target gets its own sentence, not a generic failure', () => {
  const running = preset.presetResultText({ ok: false, code: 'E_PRESET_STILL_RUNNING' })
  assert.equal(running.kind, 'warn')
  assert.equal(running.text, '这一轮还在跑，稍后再点。')
  assert.ok(!/失败/u.test(running.text))
})

test('a landed write names both presets and says when it takes effect', () => {
  const text = preset.presetResultText({ ok: true, applied: true, wrote: true, from: 'prunus', to: 'standard' })
  assert.equal(text.kind, 'ok')
  assert.match(text.text, /prunus/u)
  assert.match(text.text, /standard/u)
  assert.match(text.text, /下次打开/u)
})

test('no change is information, not an error', () => {
  const text = preset.presetResultText({ ok: true, noChange: true })
  assert.equal(text.kind, 'info')
  assert.match(text.text, /已经/u)
})

test('any other refusal is an error that keeps the code visible', () => {
  const text = preset.presetResultText({ ok: false, code: 'E_PRESET_ARCHIVED' })
  assert.equal(text.kind, 'error')
  assert.match(text.text, /E_PRESET_ARCHIVED/u)
  assert.equal(preset.presetResultText({ ok: false }).kind, 'error')
})

test('the session id comes from whichever prop the slot supplies', () => {
  assert.equal(preset.presetSessionIdFromProps({ sessionId: 'a' }), 'a')
  assert.equal(preset.presetSessionIdFromProps({ session: { id: 'b' } }), 'b')
  assert.equal(preset.presetSessionIdFromProps({ id: 'c' }), 'c')
  assert.equal(preset.presetSessionIdFromProps({}), '')
  assert.equal(preset.presetSessionIdFromProps(undefined), '')
})

/* The capsule is installed from mountSeats() through install() — the path that carries
   the temp pill and the speak button, both reported live in the slot tree.

   3.32.2–3.32.8 registered on every seat this host has and stayed invisible: the
   component was defined inside __usageShell while the registration ran in the outer
   factory, so the reference threw inside install()'s try/catch and nothing landed. The
   test that pins the fix is the one on the loaded module below (PresetCapsule must be a
   function); the source checks here keep the seat, id and order from drifting again. */
test('the preset capsule is installed on header.utilities from mountSeats', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const seatsStart = source.indexOf('const mountSeats = () => {')
  const seatsEnd = source.indexOf('const dropSeats = () => {')
  assert.ok(seatsStart > 0 && seatsEnd > seatsStart, 'mountSeats is where it should be')
  const seats = source.slice(seatsStart, seatsEnd)
  assert.ok(
    seats.includes("install('conversation.session.header.utilities', () => slots.register({"),
    'the capsule is installed on header.utilities',
  )
  assert.ok(seats.includes("id: 'dsh-zhou-preset-switch', order: 20,"), 'own id, order 20')
  assert.ok(seats.includes('}, PresetCapsule))'), 'the registration carries the exported component')
  assert.ok(!seats.includes("id: 'dsh-zhou-probe'"), 'the diagnostic dot is gone again')
  assert.ok(!source.includes("place('conversation.session.header.actions', 'dsh-zhou-preset-switch'"), 'not registered from the usage shell')
  assert.ok(source.includes('installPresetStyles()'), 'the stylesheet is installed with the seats')
})

/* The seat registration cannot carry a component it cannot see, and a component that
   throws while rendering is reported by the host as an inactive cell — an entry on the
   seat, nothing on screen. Both faults were live in 3.32.2–3.32.9: the reference resolved
   to nothing, then, once exported, the render threw on an `e` that only existed in the
   outer scope. This test renders the capsule for real. */
test('the loaded capsule renders without throwing', () => {
  const client = loadClientHalf()
  assert.equal(typeof client.PresetCapsule, 'function', 'PresetCapsule is a component, not undefined')
  const tree = client.PresetCapsule({ sessionId: 'session-under-test' })
  assert.ok(tree && tree.type === 'span', 'the capsule renders a span')
  assert.equal(tree.props.className, 'mpsw', 'with its own class')
  const button = tree.children && tree.children[0]
  assert.ok(button && button.type === 'button', 'carrying the swap button')
  assert.equal(button.props.className, 'mpsw-btn', 'styled as the capsule button')
})
