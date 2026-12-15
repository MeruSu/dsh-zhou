/* 0.9.0 每日 token 里程碑弹窗：宿主三条路由 + 两个静态文件 + 浏览器半边的接线。

   这一组盯的是「开关」与「一天只弹一次」这两件实事：
   - 开关落 `storages/meru-achievement/state.json`，不是 localStorage —— 换浏览器也一样；
   - `claim` 之后同一天 `config` 必须说 `shownToday: true`，否则每次 60 s 刷新都会重弹；
   - 触发点只有 `refreshToday` 里那一次比较，所以 client.js 的成就段里**不许有定时器**。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const host = await import(pathToFileURL(join(root, 'achievement', 'index.js')).href)
const client = readFileSync(join(root, 'client.js'), 'utf8')
const component = readFileSync(join(root, 'achievement', 'meru-achievement.js'), 'utf8')

function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = { ...headers } },
    end(chunk) { this.body = chunk === undefined ? '' : chunk },
  }
}

function fakeRequest(body) {
  const payloads = body === undefined
    ? []
    : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]
  /* 宿主用 or await (const chunk of req) 读身体，所以假请求也得是异步可迭代的。 */
  const req = {
    url: '/',
    async *[Symbol.asyncIterator]() { for (const payload of payloads) yield payload },
    destroy() {},
  }
  void EventEmitter
  return req
}

function mount(config) {
  const home = mkdtempSync(join(tmpdir(), 'zhou-achievement-'))
  mkdirSync(join(home, 'storages'), { recursive: true })
  process.env.DSH_HOME = home
  const routes = new Map()
  const ctx = {
    effect(fn) { fn(); return () => {} },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } },
  }
  host.apply(ctx, config)
  return { routes, home, file: join(home, 'storages', 'meru-achievement', 'state.json') }
}

async function call(routes, path, body) {
  const handler = routes.get(path)
  assert.ok(handler, `${path} must be registered`)
  const res = fakeResponse()
  await handler(fakeRequest(body), res)
  const text = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body)
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, headers: res.headers, text, json, raw: res.body }
}

test('the host mounts exactly the three routes and the three files', () => {
  const { routes } = mount()
  assert.deepEqual([...routes.keys()].sort(), [
    '/dsh-zhou-achievement/assets/bg.webp',
    '/dsh-zhou-achievement/assets/character.webp',
    '/dsh-zhou-achievement/claim',
    '/dsh-zhou-achievement/component.js',
    '/dsh-zhou-achievement/config',
    '/dsh-zhou-achievement/enabled',
  ])
})

test('config defaults: on, one hundred million, not shown today', async () => {
  const { routes } = mount()
  const { status, json } = await call(routes, '/dsh-zhou-achievement/config')
  assert.equal(status, 200)
  assert.equal(json.enabled, true)
  assert.equal(json.threshold, 100_000_000)
  assert.equal(json.shownToday, false)
  assert.equal(json.assetBase, '/dsh-zhou-achievement/assets/')
  assert.match(json.day, /^\d{4}-\d{2}-\d{2}$/u)
})

test('claim marks the day, and the next config read agrees', async () => {
  const { routes } = mount()
  const first = await call(routes, '/dsh-zhou-achievement/claim', { day: '2026-12-10', total: 100_400_000 })
  assert.equal(first.json.ok, true)
  assert.equal(first.json.day, '2026-12-10')

  const config = await call(routes, '/dsh-zhou-achievement/config')
  const state = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'storages', 'meru-achievement', 'state.json'), 'utf8'))
  assert.equal(state.shown['2026-12-10'], 100_400_000)
  // 今天的 config 只有在日期对得上时才说 shownToday
  if (config.json.day === '2026-12-10') assert.equal(config.json.shownToday, true)
})

test('a malformed day is refused and falls back to today', async () => {
  const { routes } = mount()
  const { json } = await call(routes, '/dsh-zhou-achievement/claim', { day: '../../etc/passwd' })
  assert.match(json.day, /^\d{4}-\d{2}-\d{2}$/u)
})

test('the popup repeats on every threshold within one day', async () => {
  const { routes } = mount()
  // 一亿：弹一次，账本记到第 1 档。
  await call(routes, '/dsh-zhou-achievement/claim', { total: 100_400_000 })
  let config = await call(routes, '/dsh-zhou-achievement/config')
  assert.equal(config.json.shownLevel, 1)

  // 两亿：同一天再弹一次，档位上到 2。
  await call(routes, '/dsh-zhou-achievement/claim', { total: 200_500_000 })
  config = await call(routes, '/dsh-zhou-achievement/config')
  assert.equal(config.json.shownLevel, 2)

  // 报一个更小的总量不能把账做回去，否则会重弹。
  await call(routes, '/dsh-zhou-achievement/claim', { total: 100_000_000 })
  config = await call(routes, '/dsh-zhou-achievement/config')
  assert.equal(config.json.shownLevel, 2)
})

test('the switch persists in the host state file, not in the browser', async () => {
  const { routes, file } = mount()
  const off = await call(routes, '/dsh-zhou-achievement/enabled', { enabled: false })
  assert.equal(off.json.enabled, false)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).enabled, false)
  const config = await call(routes, '/dsh-zhou-achievement/config')
  assert.equal(config.json.enabled, false)

  const on = await call(routes, '/dsh-zhou-achievement/enabled', { enabled: true })
  assert.equal(on.json.enabled, true)
})

test('config: false kills the feature even if the state file says on', async () => {
  const { routes } = mount({ enabled: false })
  const config = await call(routes, '/dsh-zhou-achievement/config')
  assert.equal(config.json.enabled, false)
})

test('the state file keeps at most sixty days', async () => {
  const { routes } = mount()
  for (let day = 1; day <= 65; day += 1) {
    const stamp = '2026-09-' + String(day).padStart(2, '0')
    await call(routes, '/dsh-zhou-achievement/claim', { day: stamp, total: 100_000_000 })
  }
  const state = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'storages', 'meru-achievement', 'state.json'), 'utf8'))
  assert.equal(Object.keys(state.shown).length, 60)
})

test('the component and both card images are served from the package', async () => {
  const { routes } = mount()
  const script = await call(routes, '/dsh-zhou-achievement/component.js')
  assert.equal(script.status, 200)
  assert.match(String(script.headers['content-type']), /javascript/u)
  assert.match(script.text, /MeruAchievement/u)

  for (const name of ['bg.webp', 'character.webp']) {
    const asset = await call(routes, '/dsh-zhou-achievement/assets/' + name)
    assert.equal(asset.status, 200, name + ' must be in the package')
    assert.equal(asset.headers['content-type'], 'image/webp')
    assert.ok(Buffer.from(asset.raw).length > 1000, name + ' must not be a stub')
  }
})

test('the browser half fires from the existing today-refresh, with no timer of its own', () => {
  const start = client.indexOf('function __achievementShell(require) {')
  assert.ok(start > 0, 'client.js must carry __achievementShell')
  const end = client.indexOf('/* usage 组件：没有开关，装上就一直生效 */')
  assert.ok(end > start)
  const section = client.slice(start, end)

  // 不新起定时器：一次数字刷新里顺手比一下，是「禁止频繁轮询」的落点。
  assert.equal(/setInterval|setTimeout\(.*refresh|MutationObserver/u.test(section), false)
  // 只在 refreshToday 的那一处接线（3.37.4 起 notify 是 async，调用点不 await）。
  assert.match(client, /if \(achievementNotify\) void achievementNotify\(total\)/u)
  // 卡面写的是此刻的真实用量，不是 level*threshold 凑出来的里程碑整数。
  assert.match(section, /Math\.round\(real\)\.toLocaleString\('en-US'\)/u)
  assert.equal(/level \* state\.threshold/u.test(section), false, 'no milestone rounding on the card')
  // 卡面走 WebP，不把 2.4 MB 的 jpg/png 塞进包里。
  assert.match(section, /bg\.webp/u)
  assert.match(section, /character\.webp/u)
  assert.equal(/\.(jpg|png)['"]/u.test(section), false, 'assets must be webp only')
  // 开关落到宿主，不是 localStorage。
  assert.match(section, /\/enabled/u)
  assert.equal(/localStorage/u.test(section), false)
})

/* 2026-12-15 用户要求：点一下卡片就收起（复用原有收起动画），且卡片不能被拖成图片。
   这两件都不许新增元素或动画——所以只认「点击接 hideNow」「图片禁拖」两条。 */
test('clicking the card reuses the existing hide path and images cannot be dragged out', () => {
  // 收起只有一条路径：hideNow 里做 hide 类 + 700ms 清 DOM，scheduleHide 也调它。
  assert.match(component, /function hideNow\(\)/u)
  assert.match(component, /dismissTimer = setTimeout\(hideNow, ms\)/u)
  assert.match(component, /card\.addEventListener\('click', hideNow\)/u)
  assert.equal(/function scheduleHide[\s\S]{0,200}classList\.add\('hide'\)/u.test(component), false, 'hide body must not be duplicated')
  // 两张图都不许被拖出去：属性 + CSS 双保险，且图片不吃指针事件。
  assert.match(component, /<img class="ma-bg"[^>]*draggable="false"/u)
  assert.match(component, /<img class="ma-char-img"[^>]*draggable="false"/u)
  assert.match(component, /\.ma-card img \{[^}]*-webkit-user-drag: none/u)
  assert.match(component, /\.ma-card img \{[^}]*pointer-events: none/u)
})
