/* 星图（radial tree）视图：只测纯函数 + 源码守卫，加载的是发布出去的 client.js。
   布局照 flow-notes-mcp 的 layoutRadialTree（环半径 / 角度 / 叶子权重），
   视觉照 DagCanvas（根 108、其他 78、实线主树、虚线聊天对子）。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'client.js'), 'utf8')

function loadClientHalf() {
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
const star = client.star
assert.ok(star, 'client.js must export star helpers')
const { buildStar, starReadData } = star

/* 夹具：root(0) → a(1) → c(2)，root → b(1)；d 是 leaderless（应挂根、保留 leaderless）。 */
const entries = [
  { sessionId: 'root', name: '👑 主脑', rank: 0, level: 1, leader: '', tokens: 100 },
  { sessionId: 'a', name: '甲', rank: 1, level: 2, leader: 'root', tokens: 50 },
  { sessionId: 'c', name: '丙', rank: 2, level: 3, leader: 'a', tokens: 10 },
  { sessionId: 'b', name: '乙', rank: 1, level: 2, leader: 'root', tokens: 20 },
  { sessionId: 'd', name: '丁', rank: 1, level: 0, leader: '', leaderless: true, tokens: 5 },
]

test('布局：根在圆心，环半径 baseR 210 / +172，角度按叶子权重从 -π/2 起均分', () => {
  const g = buildStar(entries, 'root', [])
  assert.equal(g.rootId, 'root')
  const at = (id) => g.nodes.find((n) => n.id === id)
  const root = at('root')
  assert.equal(root.isRoot, true)
  assert.equal(root.x, 0)
  assert.equal(root.y, 0)
  assert.equal(root.r, 54, '根 108px → r=54')
  assert.equal(at('a').r, 39, '其他 78px → r=39')
  assert.equal(at('a').depth, 1)
  assert.equal(at('c').depth, 2)
  // 第一层：root 的孩子是 a、b、d（d 是 leaderless 但挂根），三个人各占 2π/3
  // 顺序按 entries：a, b, d；a 的 mid = -π/2 + π/3 = -π/6 → (cos*210, sin*210)
  const r1 = Math.hypot(at('a').x, at('a').y)
  assert.ok(Math.abs(r1 - 210) < 1e-6, `第一层半径应是 210，实际 ${r1}`)
  const r2 = Math.hypot(at('c').x, at('c').y)
  assert.ok(Math.abs(r2 - (210 + 172)) < 1e-6, `第二层半径应是 382，实际 ${r2}`)
  assert.ok(Math.abs(at('a').x - Math.cos(-Math.PI / 6) * 210) < 1e-4)
  assert.ok(Math.abs(at('a').y - Math.sin(-Math.PI / 6) * 210) < 1e-4)
  // c 是 a 的唯一孩子，继承 a 的整个 span，mid 不变 → 同角度更远
  assert.ok(Math.abs(at('c').x - Math.cos(-Math.PI / 6) * 382) < 1e-4)
  // d: leaderless 保留属性，depth 1
  assert.equal(at('d').leaderless, true)
  assert.equal(at('d').depth, 1)
  // 根色：蓝→靛（border 蓝），其余用 LEVEL_STYLE 的 rank 色作 border
  assert.equal(root.border, '#2563eb')
  assert.equal(at('b').border, '#9B72CB')
  assert.equal(at('c').border, '#6a9bcc')
  // 名字剥掉 emoji glyph
  assert.equal(root.name, '主脑')
  assert.equal(root.glyph, '👑')
})

test('环半径：同层节点多时按 count*124/(2π) 撑开', () => {
  const many = [{ sessionId: 'root', rank: 0, level: 1, leader: '' }]
  for (let i = 0; i < 11; i += 1) many.push({ sessionId: 'n' + i, rank: 1, level: 2, leader: 'root' })
  const g = buildStar(many, 'root', [])
  const expected = (11 * 124) / (2 * Math.PI)
  const first = g.nodes.find((n) => n.id === 'n0')
  const r = Math.hypot(first.x, first.y)
  assert.ok(r > 210, '11 个节点时 minCircR 应超过 210')
  assert.ok(Math.abs(r - expected) < 1e-6, `半径应等于 minCircR=${expected}，实际 ${r}`)
})

test('实线只来自 leader 主树：每条边 parent→child，chatPairs 不产生实线', () => {
  const pairs = [{ a: 'a', b: 'b', count: 3, lastAt: 1 }]
  const g = buildStar(entries, 'root', pairs)
  assert.equal(g.treeLinks.length, g.nodes.length - 1, '每个非根节点恰好一条实线')
  assert.equal(g.treeLinks.every((l) => l.kind === 'tree'), true)
  const byId = new Map(g.treeLinks.map((l) => [l.target, l]))
  assert.equal(byId.get('a').source, 'root', 'a 的 leader 是 root')
  assert.equal(byId.get('c').source, 'a', 'c 的 leader 是 a')
  assert.equal(byId.get('b').source, 'root')
  assert.equal(byId.get('d').source, 'root', 'leaderless 挂根')
  // a–b 只是聊天对子，不能变成实线（b 的 leader 仍是 root）
  assert.equal(byId.get('b').source === 'a', false)
  // 样式：根边 1.75/0.75，其余 1.6/0.8，色 #94a3b8，高亮 #2563eb/2.4
  assert.equal(byId.get('a').stroke, '#94a3b8')
  assert.equal(byId.get('a').width, 1.75)
  assert.equal(byId.get('a').opacity, 0.75)
  assert.equal(byId.get('c').width, 1.6)
  assert.equal(byId.get('c').opacity, 0.8)
  assert.equal(byId.get('c').onStroke, '#2563eb')
  assert.equal(byId.get('c').onWidth, 2.4)
})

test('虚线只来自 chatPairs 且两端在图中，dash 为 [5,5]', () => {
  const pairs = [
    { a: 'a', b: 'b', count: 2, lastAt: 100 },
    { a: 'a', b: 'ghost', count: 9, lastAt: 200 }, // ghost 不在图里 → 丢
    { a: 'c', b: 'c', count: 1, lastAt: 300 },      // 自环 → 丢
    { a: 'a', b: 'b', count: 5, lastAt: 400 },      // 重复对子 → 去重
  ]
  const g = buildStar(entries, 'root', pairs)
  assert.equal(g.chatLinks.length, 1)
  const l = g.chatLinks[0]
  assert.equal(l.kind, 'chat')
  assert.equal(l.source, 'a')
  assert.equal(l.target, 'b')
  assert.equal(l.count, 2, '重复对子保留第一条')
  assert.deepEqual(Array.from(l.dash), [5, 5])
  assert.equal(l.stroke, '#a5b4fc')
  assert.equal(l.width, 1.3)
  assert.equal(l.opacity, 0.7)
  assert.equal(l.onStroke, '#6366f1')
  assert.equal(l.onWidth, 2)
  // links 合并了实线 + 虚线
  assert.equal(g.links.length, g.treeLinks.length + g.chatLinks.length)
  // 无 chatPairs 时没有虚线
  assert.equal(buildStar(entries, 'root', []).chatLinks.length, 0)
})

test('7 天窗口字段读取：chatPairs / chatDays 缺失时优雅退化、不报错', () => {
  const r1 = starReadData({ chatPairs: [{ a: 'a', b: 'b', count: 1, lastAt: 5 }], chatDays: 7 })
  assert.equal(r1.days, 7)
  assert.equal(r1.pairs.length, 1)
  assert.equal(r1.pairs[0].a, 'a')
  assert.equal(r1.pairs[0].b, 'b')
  const r2 = starReadData({ chatPairs: [], chatDays: 3 })
  assert.equal(r2.days, 3)
  assert.equal(r2.pairs.length, 0)
  // 缺字段 / 坏值
  assert.equal(starReadData({}).days, 7)
  assert.equal(starReadData({}).pairs.length, 0)
  assert.equal(starReadData(null).pairs.length, 0)
  assert.equal(starReadData(undefined).days, 7)
  assert.equal(starReadData({ chatPairs: 'oops', chatDays: 'x' }).pairs.length, 0)
  assert.equal(starReadData({ chatPairs: 'oops' }).days, 7)
  // 坏对子被过滤
  const r3 = starReadData({ chatPairs: [{ a: 'a' }, { a: 'a', b: 'a' }, null, { a: 'a', b: 'b' }] })
  assert.equal(r3.pairs.length, 1)
  // buildStar 直接传 undefined 也不抛
  const g = buildStar(entries, 'root', undefined)
  assert.equal(g.chatLinks.length, 0)
  assert.equal(g.nodes.length, 5)
  // 空 entries
  const empty = buildStar([], 'root', [])
  assert.equal(empty.nodes.length, 0)
  assert.equal(empty.treeLinks.length, 0)
})

test('根的选择：chiefId 优先，缺失回退 rank===0 / level===0', () => {
  const g1 = buildStar(entries, 'a', [])
  assert.equal(g1.rootId, 'a')
  const g2 = buildStar(entries, '', [])
  assert.equal(g2.rootId, 'root', 'rank===0 的作根')
  const noRank = entries
    .filter((e) => e.sessionId !== 'd')
    .map((e) => (e.sessionId === 'root' ? { ...e, rank: 5, level: 0 } : e))
  const g3 = buildStar(noRank, '', [])
  assert.equal(g3.rootId, 'root', 'rank 没有 0 时回退到 level===0 的 sessionId')
})

test('leader 成环时不丢节点：挂根、树边仍是 n-1 条、坐标有限', () => {
  const cyc = [
    { sessionId: 'root', rank: 0, level: 1, leader: '' },
    { sessionId: 'x', rank: 1, level: 2, leader: 'y' },
    { sessionId: 'y', rank: 1, level: 2, leader: 'x' },
  ]
  const g = buildStar(cyc, 'root', [])
  assert.equal(g.nodes.length, 3)
  assert.equal(g.treeLinks.length, 2)
  for (const n of g.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), `节点 ${n.id} 坐标必须有限`)
  }
  // 每个非根都有且只有一条实线
  assert.equal(new Set(g.treeLinks.map((l) => l.target)).size, 2)
})

test('源码守卫：工具条有 力导/星图 切换，viewMode 默认 force 并持久化，虚线用 [5,5]', () => {
  assert.match(source, /data-view="force"/)
  assert.match(source, /data-view="star"/)
  assert.match(source, /savedSettings\.viewMode === 'star' \? 'star' : 'force'/)
  assert.match(source, /Object\.assign\(current, \{ alpha: ballAlpha, labels: showLabels, size: sizeScale, link: linkScale, viewMode \}\)/)
  assert.match(source, /const chat = starReadData\(data\)/)
  assert.match(source, /chatPairs = chat\.pairs/)
  assert.match(source, /star = buildStar\(data\.entries, data\.chiefId, chatPairs\)/)
  assert.match(source, /setLineDash\(\[5 \/ k, 5 \/ k\]\)/)
  assert.match(source, /module\.exports\.star = Object\.freeze\(\{/)
  // 星图点击仍走 bridge.open
  assert.match(source, /pressed\.star && pressed\.node/)
  // 现有 force 视图的关键函数没被删
  assert.match(source, /function buildFromSessions\(entries, chiefId\)/)
  assert.match(source, /function drawNode\(n\)/)
  assert.match(source, /function pick\(px, py\)/)
})

test('starZoomAt: 以光标为锚点缩放，光标下的世界坐标保持不变', () => {
  const W = 800, H = 600, baseK = 0.5
  const start = { scale: 1, tx: 0, ty: 0 }
  const px = 500, py = 200
  const before = { wx: (px - (W / 2 + start.tx)) / (baseK * start.scale), wy: (py - (H / 2 + start.ty)) / (baseK * start.scale) }
  const next = star.starZoomAt(start, baseK, px, py, W, H, 2)
  assert.ok(Math.abs(next.scale - 2) < 1e-9)
  const after = { wx: (px - (W / 2 + next.tx)) / (baseK * next.scale), wy: (py - (H / 2 + next.ty)) / (baseK * next.scale) }
  assert.ok(Math.abs(after.wx - before.wx) < 1e-9)
  assert.ok(Math.abs(after.wy - before.wy) < 1e-9)
})

test('starZoomAt: 缩放倍率夹在 0.2 到 8 之间', () => {
  const start = { scale: 1, tx: 0, ty: 0 }
  assert.equal(star.starZoomAt(start, 0.5, 400, 300, 800, 600, 100).scale, 8)
  assert.equal(star.starZoomAt(start, 0.5, 400, 300, 800, 600, 0.001).scale, 0.2)
})

test('源码守卫：工具条只有 动态树/静态树 两个按钮，颜色继承主题，平移缩放只在静态树', () => {
  // 只有两个 data-view 按钮；旧的其它按钮都删掉了
  const buttons = source.match(/<button[^>]*>/g) || []
  assert.equal(buttons.length, 2, '工具条应当只剩两个按钮')
  assert.match(source, />动态树</)
  assert.match(source, />静态树</)
  assert.ok(!/data-relax|data-up|data-down|data-labels|data-set|data-reset/.test(source), '旧按钮不应残留')
  // 主题色：没有写死的白色底/白按钮，走 CSS 变量
  assert.ok(!source.includes('is-light .msv-bar'), '不应再写死浅色条样式')
  assert.match(source, /\.msv-bar\{[^}]*background:transparent/)
  assert.match(source, /--dsw-alias-label-primary/)
  // 平移与滚轮缩放在静态树分支里
  assert.match(source, /let starView = \{ scale: 1, tx: 0, ty: 0 \}/)
  assert.match(source, /cv\.addEventListener\('wheel'/)
  assert.match(source, /if \(viewMode !== 'star' \|\| !star\) return/)
  assert.match(source, /panStar = \{ x: p\.x, y: p\.y, tx: starView\.tx, ty: starView\.ty \}/)
})
