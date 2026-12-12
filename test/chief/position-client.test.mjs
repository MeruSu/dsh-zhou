/* 职位胶囊的浏览器半边：会话标题那一排的胶囊显示当前会话绑定的职位，
   点开列职位、选一个改绑。判断逻辑全是纯函数，这里用真的 client.js 跑
   （照 speech-client.test.mjs 的办法载入），测的是发布出去的那份代码。

   五组：胶囊文案 / 表单两行与「不分配」行 / 抢别处的职位要先问 / 结果文案分档 /
   从 slot props 取 sessionId。渲染层的三条（表单首行、「失败不渲染」）用源码
   守卫钉住——它们是组件里的分支，纯函数测不到。 */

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

const source = readFileSync(join(root, 'client.js'), 'utf8')
import { boardOf } from '../../lib/position/host.js'

const client = loadClientHalf()
const api = client.positionSwitch
assert.ok(api, 'client.js must export the positionSwitch helpers')

test('the capsule writes the current position label, and only hides when there is no board at all', () => {
  assert.equal(api.positionChipLabel({ id: 'p1', label: '写测试的' }), '写测试的')
  assert.equal(api.positionChipLabel({ id: 'p1', label: '   ' }), '')
  assert.equal(api.positionChipLabel(null), '', 'no card and no Temp card means no capsule')
  assert.equal(api.positionChipLabel(undefined), '')
  assert.ok(!source.includes('未分配'), 'the header never shows a placeholder label')
  assert.match(source, /board === null\) return null/u)
  assert.match(source, /const shown = positionShown\(board\)/u)
})

/* These run on the Host's own boardOf output, not on a fixture: the capsule's
   Temp entry must not depend on the position list carrying a `temp` row. */
test('an unbound session shows Temp 临时 from the constant, even when the list is empty', () => {
  const board = boardOf(() => ({ positions: {}, bindings: {}, groups: [], problems: [] }), 's-unbound')
  assert.deepEqual(board.positions, [])
  assert.equal(board.current, null)
  const shown = api.positionShown(board)
  // The helper comes from a vm realm: its Object.prototype differs, so compare fields.
  assert.equal(shown.id, 'temp')
  assert.equal(shown.label, 'Temp 临时')
  assert.equal(api.positionChipLabel(shown), 'Temp 临时')
})

test('a bound session shows the card it is bound to, not Temp', () => {
  const board = boardOf(
    () => ({ positions: { prunus: { label: 'Prunus 开发' } }, bindings: { 's-1': 'prunus' }, groups: [], problems: [] }),
    's-1',
  )
  assert.equal(api.positionChipLabel(api.positionShown(board)), 'Prunus 开发')
})

test('showing Temp writes nothing; only picking a different card does', () => {
  const board = boardOf(() => ({ positions: {}, bindings: {}, groups: [], problems: [] }), 's-unbound')
  const shown = api.positionShown(board)
  assert.equal(api.positionWriteNeeded(shown, 'temp'), false, 'opening the menu on Temp is not a write')
  assert.equal(api.positionWriteNeeded(shown, 'prunus'), true)
  assert.equal(api.positionWriteNeeded({ id: 'prunus', label: '开发席' }, 'prunus'), false)
})

test('an option shows its label and falls back to the id when the label is empty', () => {
  assert.equal(api.positionOptionLabel({ id: 'p1', label: '写测试的' }), '写测试的')
  assert.equal(api.positionOptionLabel({ id: 'p1', label: '  ' }), 'p1')
  assert.equal(api.positionOptionLabel({ id: 'p1' }), 'p1')
  assert.equal(api.positionOptionLabel({}), '')
  assert.equal(api.positionOptionLabel(null), '')
})

test('the second line of an option is the description, empty when there is none', () => {
  assert.equal(api.positionOptionHint({ description: '只写测试，不改代码' }), '只写测试，不改代码')
  assert.equal(api.positionOptionHint({ description: '   ' }), '')
  assert.equal(api.positionOptionHint({ id: 'p1' }), '')
  assert.equal(api.positionOptionHint(null), '')
})

test('the first row is 不分配 and its value is null', () => {
  assert.equal(api.POSITION_UNASSIGNED.id, null)
  assert.match(api.POSITION_UNASSIGNED.label, /不分配/u)
})

test('the form lists 不分配 first, then every position with its second line', () => {
  const first = { id: 'p1', label: '写测试的', description: '只写测试，不改代码', boundTo: 'session-other' }
  const second = { id: 'p2', label: '整组守门的', description: '' }
  const rows = api.positionFormRows({ positions: [first, second], current: { id: 'p1', label: '写测试的' } })
  assert.equal(rows.length, 3)
  assert.equal(rows[0].id, null)
  assert.match(rows[0].label, /不分配/u)
  assert.equal(rows[0].checked, false, 'a bound session does not tick the unassigned row')
  assert.equal(rows[1].id, 'p1')
  assert.equal(rows[1].label, '写测试的')
  assert.equal(rows[1].hint, '只写测试，不改代码')
  assert.equal(rows[1].boundTo, 'session-other')
  assert.equal(rows[1].checked, true)
  assert.equal(rows[1].item, first, 'the row keeps the object the server sent')
  assert.equal(rows[2].hint, '', 'no description means no second line')
  assert.equal(rows[2].checked, false)
})

test('with nothing bound the unassigned row is the ticked one', () => {
  const rows = api.positionFormRows({ positions: [{ id: 'p1', label: '写测试的' }], current: null })
  assert.equal(rows[0].checked, true)
  assert.equal(rows[1].checked, false)
  const empty = api.positionFormRows({ positions: [], current: null })
  assert.equal(empty.length, 1)
  assert.equal(empty[0].checked, true)
  const bare = api.positionFormRows(null)
  assert.equal(bare.length, 1)
  assert.equal(bare[0].id, null)
})

test('a position held elsewhere asks first and names the holder', () => {
  const text = api.positionConfirmText({ id: 'p1', label: '写测试的', boundTo: 'session-0123456789abcdef' })
  assert.match(text, /这个职位现在归/u)
  assert.match(text, /session-012/u)
  assert.match(text, /写测试的/u)
  const short = api.positionConfirmText({ id: 'p1', label: '写测试的', boundTo: 's1' })
  assert.match(short, /s1 会话/u)
  assert.equal(api.positionConfirmText({ id: 'p1', boundTo: '   ' }).includes('另一个'), true)
})

test('a landed bind says it takes effect on the next open, not now', () => {
  const text = api.positionResultText({ ok: true, previous: null, current: { id: 'p1', label: '写测试的' } }, { id: 'p1', label: '写测试的' })
  assert.equal(text.kind, 'ok')
  assert.match(text.text, /写测试的/u)
  assert.match(text.text, /下次打开这个会话后生效/u)
  assert.ok(!/立即/u.test(text.text))
})

test('a landed rebind mentions that the other session was unbound', () => {
  const text = api.positionResultText({ ok: true, rebound: 'session-other' }, { id: 'p1', label: '写测试的' })
  assert.equal(text.kind, 'ok')
  assert.match(text.text, /另一个会话已自动解绑/u)
})

test('unbinding says 不分配, not a position name', () => {
  const text = api.positionResultText({ ok: true, current: null }, api.POSITION_UNASSIGNED)
  assert.equal(text.kind, 'ok')
  assert.match(text.text, /不分配/u)
  assert.match(text.text, /下次打开/u)
})

test('a refusal keeps its code visible instead of pretending nothing happened', () => {
  const unknown = api.positionResultText({ ok: false, code: 'E_POSITION_UNKNOWN' })
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /不存在/u)
  const other = api.positionResultText({ ok: false, code: 'E_POSITION_BODY' })
  assert.equal(other.kind, 'error')
  assert.match(other.text, /E_POSITION_BODY/u)
  assert.equal(api.positionResultText({ ok: false }).kind, 'error')
})

test('an unreadable board renders nothing — no capsule, no error', () => {
  assert.match(source, /if \(sessionId === '' \|\| dead \|\| board === null\) return null/u)
  assert.match(source, /\.catch\(\(\) => setDead\(true\)\)/u)
})

test('the capsule reads and writes only the two dsh-position routes', () => {
  assert.match(source, /'\/dsh-position\/positions\?sessionId=' \+ encodeURIComponent\(sessionId\)/u)
  assert.match(source, /fetch\('\/dsh-position\/bind', \{/u)
  assert.ok(!/\/dsh-zhou\/preset\/list/u.test(source), 'the old preset routes must not be read by the capsule')
})

test('the capsule sits on the header-actions seat the token number used to own', () => {
  assert.match(source, /place\('conversation\.session\.header\.actions', 'dsh-zhou-position-switch', 10, PositionSwitch\)/u)
  assert.ok(!source.includes('SessionUsageEntry'), 'the token entry is gone, not hidden')
  assert.ok(!source.includes('mu-inline'), 'the header token span has no renderer left')
})

test('the preset capsule is back on the utilities seat, next to the position capsule', () => {
  assert.match(source, /place\('conversation\.session\.header\.actions', 'dsh-zhou-position-switch', 10, PositionSwitch\)/u)
  assert.match(source, /place\('conversation\.session\.header\.utilities', 'dsh-zhou-preset-switch', 20, PresetSwitch\)/u)
  assert.ok(!/slots\.register\(\{[^}]*dsh-zhou-preset-switch/su.test(source), 'registered through the shell place() helper, not a raw slots.register')
  assert.ok(source.includes('installPresetStyles()'), 'preset stylesheet is installed again')
  assert.ok(client.presetSwitch, 'the preset helpers reach the outer module too')
})

test('choosing the position a session already has writes nothing', () => {
  assert.equal(api.positionWriteNeeded({ id: 'p1', label: '写测试的' }, 'p1'), false)
  assert.equal(api.positionWriteNeeded({ id: 'p1', label: '写测试的' }, 'p2'), true)
  assert.equal(api.positionWriteNeeded(null, 'p1'), true)
  assert.equal(api.positionWriteNeeded(null, null), false, 'already unassigned: nothing to unbind')
  assert.equal(api.positionWriteNeeded({ id: 'p1' }, null), true, 'unbinding a bound session is a write')
  assert.equal(api.positionWriteNeeded({ id: 'p1' }, undefined), true)
  assert.ok(source.includes('if (!positionWriteNeeded(shown, positionId))'), 'the component must check before the POST')
})

test('the session id comes from whichever prop the slot supplies', () => {
  assert.equal(api.positionSessionIdFromProps({ sessionId: 'a' }), 'a')
  assert.equal(api.positionSessionIdFromProps({ session: { id: 'b' } }), 'b')
  assert.equal(api.positionSessionIdFromProps({ id: 'c' }), 'c')
  assert.equal(api.positionSessionIdFromProps({}), '')
  assert.equal(api.positionSessionIdFromProps(undefined), '')
})
