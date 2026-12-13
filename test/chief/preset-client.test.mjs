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

/* The seat is only real if it is registered inside __usageShell — the shell the host
   actually mounts. mountSeats() is a separate shell that never renders, so a
   registration placed there looks correct and shows nothing.

   header.actions under OUR OWN id is the one seat proven to activate: the live slot
   tree reports `dsh-zhou-position-switch` active there, while both earlier attempts
   stayed inactive (the utilities seat, and taking over the kernel's `agent-preset`
   cell). The kernel cell is therefore left alone, so a missing capsule now points at
   the component rather than the seat. */
test('the preset capsule takes its own cell on header.actions', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const shellStart = source.indexOf('function __usageShell')
  const shellEnd = source.indexOf('const __usageExports')
  assert.ok(shellStart > 0 && shellEnd > shellStart, 'the usage shell is where it should be')
  const shell = source.slice(shellStart, shellEnd)
  assert.ok(
    shell.includes("place('conversation.session.header.actions', 'dsh-zhou-preset-switch', 0, PresetSwitch)"),
    'the capsule is registered on the active header seat through the shell\'s place() helper',
  )
  assert.ok(!shell.includes('conversation.session.header.utilities'), 'nothing is registered on the inactive utilities seat')
  assert.ok(!shell.includes("'agent-preset', -10, PresetSwitch"), 'the kernel preset cell is no longer taken over')
  assert.equal(source.split("'dsh-zhou-preset-switch', 0, PresetSwitch").length - 1, 1, 'registered exactly once')
  assert.doesNotMatch(source, /slots\.register\(\{[^}]*PresetSwitch/su, 'no raw slots.register for this seat')
})
