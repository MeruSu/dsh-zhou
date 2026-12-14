/* 3.34.8 「扔一个 emoji 到屏幕上」。

   宿主那半边直接 import lib/chief/emoji.js（真模块）；浏览器那半边与
   focus.test.mjs 同一套办法载入真 client.js，取 factory 导出的
   module.exports.emoji —— 测的是发布出去的那份代码，不是副本。

   浏览器那半边把 fetch / 时钟 / 可见性全部注入，所以「这一拍会不会画」是一个
   纯判决，不依赖定时器，也不联网。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  EMOJI_CARRY,
  EMOJI_MAX_COUNT,
  EMOJI_ON_SCREEN,
  EMOJI_PATH,
  FACE_POOL,
  createEmojiMailbox,
  emojiHandler,
  emojiMailbox,
  expandRequests,
  firstEmoji,
  installEmojiRoute,
  normalizeCount,
  notifyEmoji,
  pickFace,
  resolveEmoji,
} from '../../lib/chief/emoji.js'
import { registerTools } from '../../lib/chief/tools.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/* 邮箱是宿主进程共享的那一个，前一个用例留下的 pop 会让「queued」变成 0。 */
const drain = () => { emojiMailbox().take() }
const queuedNow = () => emojiMailbox().size

function fakeRes() {
  const out = { status: 0, headers: null, body: '' }
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers },
    end(text) { out.body = String(text ?? '') },
  }
}

/* --- 宿主：哪一个 emoji ------------------------------------------------- */

test('emoji: the title emoji is taken whole, so a family stays a family', () => {
  assert.equal(firstEmoji('👨‍👩‍👧 带娃写代码'), '👨‍👩‍👧')
  assert.equal(firstEmoji('🏳️‍🌈 彩虹'), '🏳️‍🌈')
  assert.equal(firstEmoji('文字 😴 睡眠'), '😴')
  assert.equal(firstEmoji('🛠️ 修补'), '🛠️')
  assert.equal(firstEmoji('🇨🇳 国旗'), '🇨🇳')
})

test('emoji: a title with no emoji, or no title, yields an empty string', () => {
  for (const value of ['纯中文标题', 'plain ascii title', '', undefined, null, 42, {}, []]) {
    assert.equal(firstEmoji(value), '', `${String(value)} must carry no emoji`)
  }
})

test('emoji: explicit wins over the title, the title wins over the face', () => {
  assert.equal(resolveEmoji({ emoji: '🎉', title: '😴 睡觉' }), '🎉')
  assert.equal(resolveEmoji({ emoji: '  🎉  ', title: '😴 睡觉' }), '🎉')
  assert.equal(resolveEmoji({ title: '😴 睡觉' }), '😴')
  const face = resolveEmoji({ title: 'no emoji here' })
  assert.ok(FACE_POOL.includes(face), `${face} must come from the face pool`)
})

test('emoji: the fallback face is drawn from the pool, deterministically injected', () => {
  assert.equal(pickFace(() => 0), FACE_POOL[0])
  assert.equal(pickFace(() => 0.999999), FACE_POOL[FACE_POOL.length - 1])
  assert.equal(resolveEmoji({ rng: () => 0 }), '😀')
  assert.ok(FACE_POOL.length >= 8 && FACE_POOL.length <= 12, 'the pool stays small on purpose')
  for (const face of FACE_POOL) assert.ok(/\p{Extended_Pictographic}/u.test(face), `${face} is a pictograph`)
})

/* --- 宿主：两个上限 ------------------------------------------------------ */

test('emoji: count defaults to 1, accepts 1..99, refuses 100 with the limit in the message', () => {
  assert.deepEqual(normalizeCount(undefined), { ok: true, count: 1 })
  assert.deepEqual(normalizeCount(null), { ok: true, count: 1 })
  assert.deepEqual(normalizeCount(1), { ok: true, count: 1 })
  assert.deepEqual(normalizeCount(EMOJI_MAX_COUNT), { ok: true, count: 99 })

  const over = normalizeCount(EMOJI_MAX_COUNT + 1)
  assert.equal(over.ok, false)
  assert.equal(over.code, 'E_EMOJI_COUNT')
  assert.match(over.message, /99/)

  for (const bad of [0, -3, 2.5, '3', Number.NaN, Number.POSITIVE_INFINITY]) {
    const refused = normalizeCount(bad)
    assert.equal(refused.ok, false, `${String(bad)} must be refused`)
    assert.equal(refused.code, 'E_EMOJI_COUNT')
  }
})

test('emoji: batch expands to one request per item, and stays all-or-nothing', () => {
  assert.deepEqual(expandRequests({}).requests, [{ sessionId: undefined, emoji: undefined, count: 1 }])
  assert.deepEqual(
    expandRequests({ sessionId: 's-1', emoji: '🎯', count: 2 }).requests,
    [{ sessionId: 's-1', emoji: '🎯', count: 2 }],
  )

  const batch = expandRequests({ batch: [{ count: 3 }, { sessionId: 's-2', emoji: '🔥' }, {}] })
  assert.equal(batch.ok, true)
  assert.equal(batch.requests.length, 3)
  assert.deepEqual(batch.requests.map((row) => row.count), [3, 1, 1])
  assert.equal(batch.requests[1].sessionId, 's-2')
  assert.equal(batch.requests[1].emoji, '🔥')

  for (const bad of [{ batch: [] }, { batch: 'nope' }, { batch: [null] }, { batch: [{ count: 100 }] }]) {
    const refused = expandRequests(bad)
    assert.equal(refused.ok, false, `${JSON.stringify(bad)} must be refused`)
  }
  assert.equal(expandRequests({ batch: [{ count: 100 }] }).code, 'E_EMOJI_COUNT')
  assert.match(expandRequests({ batch: [{}, { count: 500 }] }).message, /batch\[1\]/)
})

/* --- 宿主：邮箱 ---------------------------------------------------------- */

test('emoji mailbox: 111 pops may wait, the rest are dropped and counted', () => {
  const box = createEmojiMailbox({ now: () => 1_000 })
  const many = Array.from({ length: EMOJI_CARRY + 5 }, () => ({ emoji: '😀' }))
  const receipt = box.push(many)
  assert.equal(receipt.accepted, 111)
  assert.equal(receipt.dropped, 5)
  assert.equal(box.size, 111)
  assert.equal(EMOJI_CARRY, 3 * EMOJI_ON_SCREEN)
})

test('emoji mailbox: a read takes everything, oldest first, and takes it only once', () => {
  const box = createEmojiMailbox({ now: () => 1_000 })
  box.push([{ sessionId: 's-1', emoji: '🎯' }, { sessionId: 's-2', emoji: '🔥' }])
  const first = box.take()
  assert.equal(first.items.length, 2)
  assert.deepEqual(first.items.map((row) => row.emoji), ['🎯', '🔥'])
  assert.deepEqual(first.items.map((row) => row.sessionId), ['s-1', 's-2'])
  assert.ok(first.items[0].seq < first.items[1].seq, 'sequence numbers grow')
  assert.equal(box.take().items.length, 0)
})

test('emoji mailbox: a pop older than the freshness window is not worth animating', () => {
  let now = 1_000
  const box = createEmojiMailbox({ now: () => now, freshMs: 30_000 })
  box.push([{ emoji: '😴' }])
  now = 1_000 + 30_000 + 1
  assert.equal(box.take().items.length, 0)
})

test('emoji mailbox: junk entries are dropped, not queued', () => {
  const box = createEmojiMailbox({ now: () => 1_000 })
  const receipt = box.push([null, 'x', { emoji: '' }, { emoji: 42 }, { emoji: '😀' }])
  assert.equal(receipt.accepted, 1)
  assert.equal(receipt.dropped, 4)
})

/* --- 宿主：路由 ---------------------------------------------------------- */

test('emoji route: GET drains the mailbox, POST is refused', async () => {
  assert.equal(EMOJI_PATH, '/dsh-zhou/emoji')
  const box = createEmojiMailbox({ now: () => 2_000 })
  const handler = emojiHandler(box)

  const read = async (method) => {
    const res = fakeRes()
    await handler({ method }, res)
    return { status: res.out.status, body: JSON.parse(res.out.body) }
  }

  assert.deepEqual(await read('GET'), { status: 200, body: { ok: true, seq: 0, items: [] } })
  box.push([{ sessionId: 's-1', emoji: '🎯' }])
  const one = await read('GET')
  assert.equal(one.status, 200)
  assert.equal(one.body.items.length, 1)
  assert.equal(one.body.items[0].emoji, '🎯')
  assert.equal(one.body.items[0].sessionId, 's-1')
  assert.equal((await read('GET')).body.items.length, 0, 'a second read gets nothing')

  const refused = await read('POST')
  assert.equal(refused.status, 405)
  assert.equal(refused.body.code, 'E_EMOJI_METHOD')
})

test('emoji route: install registers one exact GET path inside an effect', () => {
  const registered = []
  let effects = 0
  const ctx = {
    effect(run) { effects += 1; run(); return () => {} },
    webServer: { register(route) { registered.push(route); return () => {} } },
  }
  installEmojiRoute(ctx, createEmojiMailbox())
  assert.equal(effects, 1)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].kind, 'exact')
  assert.equal(registered[0].path, EMOJI_PATH)
  assert.equal(typeof registered[0].handler, 'function')
})

/* --- 宿主：给别的工具用的钩子 -------------------------------------------- */

test('hook notifyEmoji: no tool schema, reports what was queued and dropped', () => {
  const box = createEmojiMailbox({ now: () => 3_000 })
  const thrown = notifyEmoji({ sessionId: 's-9', emoji: '🎉', count: 3 }, { mailbox: box })
  assert.deepEqual(thrown, { ok: true, emoji: '🎉', count: 3, queued: 3, dropped: 0 })
  assert.equal(box.size, 3)
  assert.ok(box.take().items.every((row) => row.sessionId === 's-9'))

  const face = notifyEmoji({ title: 'no emoji' }, { mailbox: box, rng: () => 0 })
  assert.equal(face.emoji, FACE_POOL[0], 'a title without an emoji falls back to a face')

  const refused = notifyEmoji({ count: 100 }, { mailbox: box })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'E_EMOJI_COUNT')
  assert.equal(box.size, 1, 'a refused hook queued nothing')
})

/* --- 宿主：工具本体 ------------------------------------------------------ */

function makeCore() {
  return {
    config: { deliveryTimeoutMs: 1_000, allowSelf: false },
    async resolveTarget(reference, options = {}) {
      if (reference === 'ghost') throw new Error('no Session with that id or name')
      if (reference === options.selfId) return { sessionId: reference, title: '🎯 自己' }
      return { sessionId: reference, title: reference === 's-target' ? '🧪 测试目标' : 'plain title' }
    },
  }
}

function emojiTool() {
  const regs = []
  const ctx = {
    tools: { register(definition) { regs.push(definition); return () => {} } },
    get() { return undefined },
    logger: { info() {}, warn() {} },
  }
  registerTools(ctx, makeCore())
  const found = regs.find((definition) => definition.name === 'mps_emoji')
  assert.ok(found, 'mps_emoji must be registered')
  return found
}

/** The exec a tool call receives: an id, plus a title the Host would report. */
function execWith(id, title) {
  return {
    agent: {
      id,
      session: {
        header: {},
        snapshotEvents: () => (title === undefined ? [] : [{ type: 'session/title', data: { title } }]),
      },
    },
    signal: undefined,
  }
}

test('mps_emoji: the declaration names both limits', () => {
  const tool = emojiTool()
  assert.equal(tool.parameters.properties.count.maximum, 99)
  assert.deepEqual(tool.parameters.properties.batch.items.properties.count.maximum, 99)
  assert.match(tool.description, /\b99\b/)
  assert.match(tool.description, /\b37\b/)
  assert.match(tool.description, /\b111\b/)
  assert.equal(tool.parameters.required.length, 0, 'every argument is optional')
})

test('mps_emoji: no arguments throws the caller\'s own emoji', async () => {
  drain()
  const result = await emojiTool().execute({}, execWith('agent-1', '🎯 打靶'))
  assert.equal(result.ok, true)
  assert.equal(result.emoji, '🎯')
  assert.equal(result.count, 1)
  assert.equal(result.queued, 1)
  assert.equal(result.dropped, 0)
  assert.equal(result.targets[0].sessionId, 'agent-1')
  assert.equal(result.targets[0].title, '🎯 打靶')
  assert.equal(queuedNow(), 1)
  drain()
})

test('mps_emoji: an explicit emoji and count ignore the title', async () => {
  drain()
  const result = await emojiTool().execute({ emoji: '🎉', count: 4 }, execWith('agent-1', '😴 睡觉'))
  assert.equal(result.emoji, '🎉')
  assert.equal(result.count, 4)
  assert.equal(result.queued, 4)
  drain()
})

test('mps_emoji: a title with no emoji still throws a face', async () => {
  drain()
  const result = await emojiTool().execute({}, execWith('agent-2', 'plain title'))
  assert.ok(FACE_POOL.includes(result.emoji), `${result.emoji} must come from the face pool`)
  drain()
})

test('mps_emoji: count above 99 is refused before anything is queued', async () => {
  drain()
  const result = await emojiTool().execute({ count: 100 }, execWith('agent-1', '🎯 打靶'))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_EMOJI_COUNT')
  assert.match(result.message, /99/)
  assert.equal(queuedNow(), 0, 'a refused call must not leave a pop behind')
})

test('mps_emoji: batch throws one pop per item, per-target counts respected', async () => {
  drain()
  const result = await emojiTool().execute({
    batch: [{ count: 2 }, { sessionId: 's-target', count: 3 }],
  }, execWith('agent-1', '🎯 打靶'))
  assert.equal(result.ok, true)
  assert.equal(result.targets.length, 2)
  assert.deepEqual(result.targets.map((row) => row.count), [2, 3])
  assert.equal(result.targets[1].emoji, '🧪', 'the target title supplies its own emoji')
  assert.equal(result.queued, 5)
  assert.equal(result.dropped, 0)
  assert.equal(queuedNow(), 5)
  drain()
})

test('mps_emoji: a target that does not resolve is skipped and said so', async () => {
  drain()
  const result = await emojiTool().execute({ batch: [{ sessionId: 'ghost' }, { emoji: '🔥' }] }, execWith('agent-1'))
  assert.equal(result.ok, true, 'the one good target still throws')
  assert.equal(result.targets.length, 1)
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].sessionId, 'ghost')
  assert.match(result.skipped[0].reason, /no Session/)
  drain()

  const none = await emojiTool().execute({ sessionId: 'ghost' }, execWith('agent-1'))
  assert.equal(none.ok, false)
  assert.equal(none.code, 'E_EMOJI_TARGET')
  assert.match(none.message, /nothing was thrown/)
})

test('mps_emoji: a full mailbox reports exactly how many pops it dropped', async () => {
  drain()
  const box = emojiMailbox()
  box.push(Array.from({ length: EMOJI_CARRY }, () => ({ emoji: '😀' })))
  const result = await emojiTool().execute({ count: 5 }, execWith('agent-1', '🎯 打靶'))
  assert.equal(result.ok, true)
  assert.equal(result.queued, 0)
  assert.equal(result.dropped, 5)
  assert.equal(result.carry, EMOJI_CARRY)
  assert.equal(result.onScreen, EMOJI_ON_SCREEN)
  drain()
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

const emoji = loadClientHalf().emoji

test('emoji client: the page enforces the same two numbers the Host does', () => {
  assert.ok(emoji, 'client.js must export the emoji helpers')
  assert.equal(emoji.EMOJI_ON_SCREEN, EMOJI_ON_SCREEN)
  assert.equal(emoji.EMOJI_CARRY, EMOJI_CARRY)
})

test('emoji client: a pop is never placed inside the 5% margin, and never off the edge', () => {
  let seed = 7
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const width = 1_020
  const height = 760
  const size = emoji.EMOJI_SIZE
  for (let round = 0; round < 200; round += 1) {
    const spot = emoji.emojiSpot({ width, height, random })
    assert.ok(spot.left >= width * 0.05, `left ${spot.left} below the margin`)
    assert.ok(spot.left <= width * 0.95 - size, `left ${spot.left} overflows the right edge`)
    assert.ok(spot.top >= height * 0.05, `top ${spot.top} below the margin`)
    assert.ok(spot.top <= height * 0.95 - size, `top ${spot.top} overflows the bottom edge`)
  }
  const left = emoji.emojiSpot({ width, height, random: () => 0 })
  const right = emoji.emojiSpot({ width, height, random: () => 0.999999 })
  assert.ok(left.left < right.left && left.top < right.top, 'the random source actually moves the pop')
  /* 动画末段上浮 EMOJI_RISE，竖直落点必须先把这段留出来，否则浮动中的 emoji 会越过 5% 线。 */
  assert.ok(emoji.EMOJI_RISE > 0, 'the float distance is part of the contract')
  assert.equal(left.top, Math.round(height * 0.05 + emoji.EMOJI_RISE))
})

test('emoji client: a window too small for both margins falls back to the corner', () => {
  const tiny = emoji.emojiSpot({ width: 40, height: 40, random: () => 0.5 })
  assert.equal(tiny.left, 2)
  assert.equal(tiny.top, 2)
  const none = emoji.emojiSpot({ width: 0, height: 0, random: () => 0.5 })
  assert.deepEqual({ left: none.left, top: none.top }, { left: 0, top: 0 })
})

/* 跨 vm realm 的对象原型不同，所以比较字段而不是原型。 */
const plan = (input) => {
  const row = emoji.emojiPlan(input)
  return { start: row.start, wait: row.wait, drop: row.drop }
}

test('emoji client: at most 37 on screen, at most 111 waiting, the rest dropped', () => {
  assert.deepEqual(plan({ incoming: 50 }), { start: 37, wait: 13, drop: 0 })
  assert.deepEqual(plan({ incoming: 50, live: 30 }), { start: 7, wait: 43, drop: 0 })
  assert.deepEqual(plan({ incoming: 50, live: 37 }), { start: 0, wait: 50, drop: 0 })
  assert.deepEqual(plan({ incoming: 200, waiting: 111 }), { start: 37, wait: 0, drop: 163 })
  assert.deepEqual(plan({ incoming: 0 }), { start: 0, wait: 0, drop: 0 })
})

test('emoji client: a malformed batch is filtered, never half-drawn', () => {
  const parsed = emoji.emojiFromBody({
    ok: true,
    seq: 9,
    items: [
      { seq: 1, sessionId: 's-1', emoji: '🎯', at: 1_000 },
      null,
      { emoji: '' },
      { sessionId: 's-2' },
      { emoji: '🔥' },
    ],
  })
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].emoji, '🎯')
  assert.equal(parsed[0].sessionId, 's-1')
  assert.equal(parsed[1].emoji, '🔥')
  assert.equal(parsed[1].sessionId, '')
  assert.equal(emoji.emojiFromBody(null).length, 0)
  assert.equal(emoji.emojiFromBody({ items: 'nope' }).length, 0)
})

test('emoji client: one poll beat — visible fetches, hidden does not, errors are silence', async () => {
  const body = { ok: true, seq: 3, items: [{ seq: 3, sessionId: 's-1', emoji: '🎯', at: 5_000 }] }
  const ok = async () => ({ ok: true, json: async () => body })

  const seen = await emoji.emojiStep({ fetchImpl: ok, now: 5_100, visibility: 'visible' })
  assert.equal(seen.entries.length, 1)
  assert.equal(seen.entries[0].emoji, '🎯')
  assert.equal(seen.lastSeq, 3)

  let calls = 0
  const counted = async () => { calls += 1; return { ok: true, json: async () => body } }
  const hidden = await emoji.emojiStep({ fetchImpl: counted, now: 5_100, visibility: 'hidden' })
  assert.equal(calls, 0, 'a hidden tab does not even ask')
  assert.equal(hidden.entries.length, 0)

  const failed = await emoji.emojiStep({ fetchImpl: async () => ({ ok: false }), now: 5_100, visibility: 'visible' })
  assert.equal(failed.entries.length, 0)
  const thrown = await emoji.emojiStep({
    fetchImpl: async () => { throw new Error('boom') },
    now: 5_100,
    visibility: 'visible',
    lastSeq: 3,
  })
  assert.equal(thrown.entries.length, 0)
  assert.equal(thrown.lastSeq, 3, 'a failed beat keeps the watermark')
})

test('emoji client: a pop older than 30 s is not animated', async () => {
  const stale = { ok: true, seq: 1, items: [{ seq: 1, sessionId: '', emoji: '😴', at: 1_000 }] }
  const seen = await emoji.emojiStep({
    fetchImpl: async () => ({ ok: true, json: async () => stale }),
    now: 1_000 + 30_000 + 1,
    visibility: 'visible',
  })
  assert.equal(seen.entries.length, 0, 'the page drops a pop nobody looked at')
})

/* --- 浏览器：接线 -------------------------------------------------------- */

test('emoji client: the pop never eats a click, but each pop stays clickable', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  // 库的根是 pointer-events:none（不挡页面），点击区是单独一块，只有它收指针。
  assert.match(source, /const hit = document\.createElement\('div'\)/)
  assert.match(source, /hit\.style\.cssText = 'position:fixed;pointer-events:auto;cursor:pointer;background:transparent;/)
  // 渲染整块交给 MeruEmojiPop：库以 Shadow DOM 隔离，样式不外泄。
  assert.match(source, /const meruEmojiPopFactory = \(global\) => \{/)
  assert.match(source, /api\.show\(\{ emoji: entry\.emoji, duration: EMOJI_LIFE_MS, sound: EMOJI_SOUND \}\)/)
  assert.match(source, /\.mep-stage/)
  // 库自己的收尾（module.exports = MeruEmojiPop）必须在内联时切掉，否则会把
  // 整个插件的出口顶掉。
  assert.doesNotMatch(source, /module\.exports = MeruEmojiPop/)
  // 实例用完即弃，库自带的 window resize 监听没人摘，内联时删掉。
  assert.doesNotMatch(source, /window\.addEventListener\('resize', resize\)/)
  // 落点仍然是「四周各留 5%、随机」，只是尺寸换成整颗硬币。
  const spawn = source.slice(source.indexOf('const emojiSpawn = (entry) => {'))
  assert.match(spawn, /emojiSpot\(\{ width: window\.innerWidth, height: window\.innerHeight, size: EMOJI_POP_SIZE, rise: 0 \}\)/)
})

test('emoji client: a pop opens its Session through the sidebar door and re-throws', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.match(source, /workspace\.openSession\(sessionId\)/)
  const spawn = source.slice(source.indexOf('const emojiSpawn = (entry) => {'))
  assert.match(spawn, /emojiOpenSession\(entry\.sessionId\)/)
  assert.match(spawn, /emojiSpawn\(\{ sessionId: entry\.sessionId, emoji: entry\.emoji \}\)/)
})

test('emoji client: the poll is a page timer before the slots guard', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.match(source, /window\.setInterval\(emojiTick, EMOJI_POLL_MS\)/)
  assert.match(source, /'\/dsh-zhou\/emoji'/)
  assert.match(source, /const EMOJI_ON_SCREEN = 37/)
  assert.match(source, /const EMOJI_CARRY = 111/)
  const focusTimer = source.indexOf('window.setInterval(focusTick, FOCUS_POLL_MS)')
  const timer = source.indexOf('window.setInterval(emojiTick, EMOJI_POLL_MS)')
  // 文件里有两处同样的 slots 守卫；要的是 focus 定时器之后那处，也就是 apply 里
  // 第一个早退。
  const guard = source.indexOf("if (!slots || typeof slots.register !== 'function') {", focusTimer)
  assert.notEqual(focusTimer, -1)
  assert.notEqual(timer, -1)
  assert.notEqual(guard, -1)
  assert.ok(focusTimer < timer, 'the emoji poll sits next to the focus poll')
  assert.ok(timer < guard, 'throwing an emoji has nothing to do with slots; the timer must survive a page without them')
})
