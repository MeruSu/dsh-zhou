/**
 * `mps_pos_list` / `mps_tool_list` / `mps_tool_ban` / `mps_tool_stats` — the
 * four management tools of a position sheet.
 *
 * Run with `node --test --experimental-test-isolation=none test/tools.test.mjs`
 * (the sandbox refuses the child process a plain `node --test` spawns).
 *
 * Every case builds its own temp directory, so nothing here touches the real
 * `~/.dsh`. Where a write is involved the expectation is checked against the
 * file on disk, not only against the returned object: "the audit blocked it"
 * and "it silently wrote anyway" look identical from the reply alone.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTools, TOP_STATS } from '../../lib/position/tools.js'
import { loadBindings, loadPositions, saveBindings, savePositions } from '../../lib/position/store.js'

/* ------------------------------------------------------------------ fixture */

/** One row of a position sheet. */
const row = (tool, tier, group = '', groupDescription = '') => ({
  tool,
  description: `${tool} 的描述`,
  group,
  groupDescription,
  tier,
})

/** A position row in the shape `lib/store.js` writes. */
const position = (id, table, overrides = {}) => ({
  id,
  label: `职位 ${id}`,
  preset: 'prunus',
  presetTools: 'ignore',
  surface: 'meru-enhanced',
  persona: null,
  table,
  stats: { backfilledAt: null },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
})

/**
 * A real store on disk plus the fake `ctx` the tools read through.
 *
 * `loadStore` hands out the plain objects `readDocs()` expects; the savers take
 * whole documents, exactly like the plugin's own wiring.
 */
function fixture(options = {}) {
  const { positions = [], bindings = {}, backfill = { backfilling: false, startedAt: null }, runtime } = options
  const groups = options.groups ?? []
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-tools-'))
  savePositions(dir, { version: 1, positions: Object.fromEntries(positions.map((entry) => [entry.id, entry])) })
  saveBindings(dir, { version: 1, bindings })

  const calls = []
  const asked = []
  let query = () => ({ total: 0, tools: [] })

  // The registry the tools validate names against; `null` means "unavailable".
  let registered = options.registered === undefined
    ? ['read', 'grep', 'edit', 'bash', 'write', 'glob', 'task', 'mps_tool_root']
    : options.registered

  const ctx = {
    dir,
    loadStore: () => {
      const stored = loadPositions(dir)
      const bound = loadBindings(dir)
      return { positions: stored.positions, bindings: bound.bindings, groups }
    },
    savePositions: (state) => savePositions(dir, state),
    saveBindings: (state) => saveBindings(dir, state),
    runtime: runtime === undefined ? { applyLoad: (...args) => { calls.push(args) } } : runtime,
    queryStats: (positionId) => {
      asked.push(positionId)
      return query(positionId)
    },
    readBackfillState: () => backfill,
    availableTools: () => registered,
    // Group resolution reads whole schemas, the same registry the Host exposes.
    availableSchemas: () => (Array.isArray(registered) ? registered.map((name) => ({ name })) : []),
  }

  const tools = createTools({ getContext: () => ctx })
  return {
    dir,
    ctx,
    tools,
    byName: Object.fromEntries(tools.map((tool) => [tool.name, tool])),
    calls,
    asked,
    setStats: (next) => { query = next },
    setRegistered: (next) => { registered = next },
    exec: (sessionId) => ({ agent: { id: sessionId } }),
    positionsFile: join(dir, 'positions.json'),
    text: () => readFileSync(join(dir, 'positions.json'), 'utf8'),
    sheet: (positionId) => JSON.parse(readFileSync(join(dir, 'positions.json'), 'utf8')).positions[positionId].table,
  }
}

async function withFixture(options, body) {
  const fx = fixture(options)
  try {
    await body(fx)
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
}

/**
 * The four tiers, printed the way `statusLines()` prints them.
 *
 * `tiers` is `[档标题, 这一档的行数, 打印出来的行]` — the header count is the
 * number of tools, while the lines below it also carry group headers.
 */
const sheetText = (label, tiers) => [
  label,
  ...tiers.flatMap(([tierLabel, count, lines]) => [`${tierLabel}（${count}）`, ...(lines.length === 0 ? ['  —'] : lines)]),
].join('\n')

/* ------------------------------------------------------------ the tool set */

test('createTools 产出四个管理工具，各自的参数与输出 schema 都声明齐全', async () => {
  await withFixture({}, async (fx) => {
    assert.deepEqual(fx.tools.map((tool) => tool.name), [
      'mps_pos_list',
      'mps_tool_list',
      'mps_tool_root',
      'mps_tool_stats',
    ])
    for (const tool of fx.tools) {
      assert.equal(typeof tool.description, 'string')
      assert.ok(tool.description.length > 0, `${tool.name} 要有描述`)
      assert.equal(tool.parameters.type, 'object')
      assert.equal(tool.parameters.additionalProperties, false)
      assert.equal(tool.output.schema.type, 'object')
      assert.equal(tool.output.schema.additionalProperties, false)
      assert.equal(typeof tool.output.render, 'function')
      assert.equal(typeof tool.execute, 'function')
    }
    assert.deepEqual(Object.keys(fx.byName.mps_pos_list.parameters.properties), [])
    assert.deepEqual(Object.keys(fx.byName.mps_tool_list.parameters.properties).sort(), ['all', 'close', 'get', 'json', 'open', 'position'])
    assert.deepEqual(Object.keys(fx.byName.mps_tool_root.parameters.properties).sort(), ['mode', 'position', 'positions', 'rows'])
    assert.deepEqual(fx.byName.mps_tool_root.parameters.required, ['mode', 'rows'])
    assert.deepEqual(Object.keys(fx.byName.mps_tool_stats.parameters.properties), ['position'])
  })
})

/* -------------------------------------------------------------- pos_list */

test('mps_pos_list：空库返回 ok、零职位与一句说明', async () => {
  await withFixture({}, async (fx) => {
    const value = await fx.byName.mps_pos_list.execute({}, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.deepEqual(value.positions, [])
    assert.equal(value.summary, '还没有任何职位。')
  })
})

test('mps_pos_list：按职位 id 排序，描述里给出工具数、组数与 preset', async () => {
  await withFixture({
    positions: [
      position('beta', [row('bash', 'base')], { preset: null }),
      position('alpha', [
        row('bash', 'base'),
        row('write', 'baseGroups', 'fs-tools'),
        row('edit', 'more', 'fs-tools'),
      ]),
    ],
  }, async (fx) => {
    const value = await fx.byName.mps_pos_list.execute({}, fx.exec('s-1'))
    assert.deepEqual(value.positions.map((entry) => entry.id), ['alpha', 'beta'])
    assert.deepEqual(value.positions[0], {
      id: 'alpha',
      label: '职位 alpha',
      description: '3 个工具 · 1 个组 · preset prunus',
    })
    // 没有 preset 的职位：描述里明写「无」，而不是留空让人以为丢了字段。
    assert.equal(value.positions[1].description, '1 个工具 · 0 个组 · preset 无')
    assert.match(value.summary, /2 个职位/)
    assert.match(value.summary, /- alpha · 职位 alpha · 3 个工具 · 1 个组 · preset prunus/)
  })
})

/* ---------------------------------------------------------------- status */

test('mps_tool_list：四档全部打印，组折叠成「组名 + 缩进工具名」，散工具单独一行', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('bash', 'base'),
      row('read', 'base'),
      row('write', 'baseGroups', 'fs-tools'),
      row('edit', 'baseGroups', 'fs-tools'),
      row('grep', 'more', 'search-tools'),
      { ...row('images', 'disabled', 'media'), restoreTier: 'more' },
    ], { label: '主职' })],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({}, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.position, 'prunus')
    assert.equal(value.writing, false)
    assert.equal(value.summary, sheetText('职位 prunus · 主职', [
      ['常驻工具', 2, ['  bash', '  read']],
      ['常驻组', 2, ['  fs-tools', '    write', '    edit']],
      ['more', 1, ['  search-tools', '    grep']],
      ['禁用', 1, ['  media', '    images']],
    ]))
  })
})

test('mps_tool_list：空档打印「—」，不打印一段空白让人以为坏了', async () => {
  await withFixture({
    positions: [position('solo', [row('bash', 'base')], { label: '单独' })],
    bindings: { 's-1': 'solo' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({}, fx.exec('s-1'))
    assert.equal(value.summary, sheetText('职位 solo · 单独', [
      ['常驻工具', 1, ['  bash']],
      ['常驻组', 0, []],
      ['more', 0, []],
      ['禁用', 0, []],
    ]))
  })
})

test('mps_tool_list：只读——positions.json 一个字节都不动', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base'), row('grep', 'more', 'search-tools')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.text()
    const beforeMtime = statSync(fx.positionsFile).mtimeMs
    await fx.byName.mps_tool_list.execute({}, fx.exec('s-1'))
    assert.equal(fx.text(), before)
    assert.equal(statSync(fx.positionsFile).mtimeMs, beforeMtime)
  })
})

test('mps_tool_list：返回的 base / groups / rows 与表一一对应', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('bash', 'base'),
      row('write', 'baseGroups', 'fs-tools'),
      row('edit', 'baseGroups', 'fs-tools'),
      row('grep', 'more', 'search-tools'),
      { ...row('images', 'disabled', 'media'), restoreTier: 'more' },
    ])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({}, fx.exec('s-1'))
    assert.deepEqual(value.base, ['bash'])
    assert.deepEqual(value.groups, [
      { group: 'fs-tools', tier: 'baseGroups', tools: ['write', 'edit'] },
      { group: 'search-tools', tier: 'more', tools: ['grep'] },
      { group: 'media', tier: 'disabled', tools: ['images'] },
    ])
    // The rows are the writable shape: `group` only where a group is legal.
    assert.deepEqual(value.rows, [
      { tool: 'bash', tier: '常驻' },
      { tool: 'write', tier: '常驻组', group: 'fs-tools' },
      { tool: 'edit', tier: '常驻组', group: 'fs-tools' },
      { tool: 'grep', tier: '不常用组', group: 'search-tools' },
      { tool: 'images', tier: '禁用' },
    ])
  })
})

test('mps_tool_list：会话没绑职位又没给 position 时明确拒绝', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({}, fx.exec('s-unbound'))
    assert.equal(value.ok, false)
    assert.equal(value.summary, '当前会话没有绑定职位，请给出职位 id。')
  })
})

test('mps_tool_list：职位不存在时点名它，不给出空表', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({ position: 'nope' }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.equal(value.summary, '没有这个职位：nope')
    assert.deepEqual(value.rows, [])
  })
})

test('mps_tool_list：空表要说「不限制任何工具」，别让人读成「没有工具」', async () => {
  await withFixture({
    positions: [position('temp', [])],
    bindings: { 's-1': 'temp' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({}, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.match(value.summary, /本卡未铺表：不限制任何工具/)
    assert.deepEqual(value.rows, [])
  })
})

test('mps_tool_list：open 作用在自己绑定的职位上，调到运行时并说「下一条消息生效」', async () => {
  await withFixture({
    positions: [position('prunus', [row('grep', 'more', 'search-tools')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({ open: 'search-tools' }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.writing, true)
    assert.match(value.summary, /已打开组 search-tools，下一条消息生效。/)
    assert.deepEqual(fx.calls, [[{ id: 's-1' }, { action: 'load', group: 'search-tools' }, fx.ctx]])
  })
})

test('mps_tool_list：get 按名领取工具，不是整组，并交给 recent 记账', async () => {
  const held = []
  await withFixture({
    positions: [position('prunus', [row('mst_word_open', 'more', 'mst_word')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    fx.ctx.recent = { markHeld: (sessionId, tools) => held.push([sessionId, tools]) }
    const value = await fx.byName.mps_tool_list.execute({ get: ['mst_word_open'] }, fx.exec('s-1'))
    assert.equal(value.writing, true)
    assert.match(value.summary, /已领取 1 个工具：mst_word_open，下一条消息生效。/)
    assert.deepEqual(fx.calls[0][1], { action: 'load', tools: ['mst_word_open'] })
    assert.deepEqual(held, [['s-1', ['mst_word_open']]])
  })
})

test('mps_tool_list：get 也只作用于自己的职位', async () => {
  await withFixture({
    positions: [
      position('prunus', [row('mst_word_open', 'more', 'mst_word')]),
      position('other', [row('mst_word_open', 'more', 'mst_word')]),
    ],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({ position: 'other', get: ['mst_word_open'] }, fx.exec('s-1'))
    assert.equal(value.writing, false)
    assert.match(value.summary, /按名领取同样是会话自己的事/)
    assert.deepEqual(fx.calls, [])
  })
})

test('mps_tool_list：close 走 unload，同样只作用于自己的职位', async () => {
  await withFixture({
    positions: [position('prunus', [row('grep', 'more', 'search-tools')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({ close: 'search-tools' }, fx.exec('s-1'))
    assert.equal(value.writing, true)
    assert.match(value.summary, /已关闭组 search-tools，下一条消息生效。/)
    assert.deepEqual(fx.calls[0][1], { action: 'unload', group: 'search-tools' })
  })
})

test('mps_tool_list：open 指向别人的职位时只说明、不改任何东西', async () => {
  await withFixture({
    positions: [
      position('prunus', [row('bash', 'base')]),
      position('other', [row('grep', 'more', 'search-tools')]),
    ],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({ position: 'other', open: 'search-tools' }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.writing, false)
    assert.deepEqual(fx.calls, [])
    assert.match(value.summary, /只有调用者所在职位（当前：prunus）能开\/关，other 不改动。/)
  })
})

test('mps_tool_list：运行时没有 applyLoad 时如实说明没有改动', async () => {
  await withFixture({
    positions: [position('prunus', [row('grep', 'more', 'search-tools')])],
    bindings: { 's-1': 'prunus' },
    runtime: {},
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({ open: 'search-tools' }, fx.exec('s-1'))
    assert.equal(value.writing, false)
    assert.match(value.summary, /运行时不可用，没有改动开闸状态。/)
  })
})

/* ------------------------------------------------------------------ root */

/** One row as a caller writes it: tier names are the sheet's words. */
const want = (tool, tier, group) => (group === undefined ? { tool, tier } : { tool, tier, group })

test('mps_tool_root：整表替换，回报写入行数、删去的行数与带组的行数', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('read', 'base'),
      row('bash', 'more', 'writers'),
      row('grep', 'more', 'writers'),
    ])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('read', '常驻'), want('grep', '常驻组', '搜索'), want('edit', '不常用组', '搜索')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.position, 'prunus')
    assert.equal(value.written, 3)
    assert.equal(value.removed, 1, 'bash 没写进 rows，就该被删掉')
    assert.equal(value.groups, 2)
    assert.match(value.summary, /整表 3 行（常驻 1 \/ 常驻组 1 \/ 不常用组 1 \/ 禁用 0），删去 1 行，2 行带组。/)
    assert.deepEqual(fx.sheet('prunus').map((entry) => [entry.tool, entry.tier, entry.group]), [
      ['read', 'base', ''],
      ['grep', 'baseGroups', '搜索'],
      ['edit', 'more', '搜索'],
    ])
  })
})

test('mps_tool_root：少写一行＝该行从表里消失，不是保留旧值', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base'), row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all', rows: [want('read', '常驻')] }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.removed, 1)
    assert.deepEqual(fx.sheet('prunus').map((entry) => entry.tool), ['read'])
  })
})

test('mps_tool_root：写回时保留原有描述与组描述，新行没有描述', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('read', 'base'),
      { ...row('grep', 'more', 'search'), groupDescription: '搜索工具' },
    ])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('read', '常驻组', 'files'), want('grep', '不常用组', 'search'), want('edit', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    const sheet = fx.sheet('prunus')
    assert.equal(sheet.find((entry) => entry.tool === 'read').description, 'read 的描述')
    assert.equal(sheet.find((entry) => entry.tool === 'grep').groupDescription, '搜索工具')
    assert.equal(sheet.find((entry) => entry.tool === 'edit').description, '')
  })
})

test('mps_tool_root：未知工具名整次拒绝，文件一个字节都不动', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.text()
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('read', '常驻'), want('teleport', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors.join('\n'), /rows\[1\]\.tool 不在当前工具清单里：teleport/)
    assert.match(value.summary, /没有写入：1 处不合法/)
    assert.equal(fx.text(), before, '校验失败时一个字节都不能落盘')
  })
})

test('mps_tool_root：非法 tier 在 schema 就被挡下，文件不动', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.text()
    await assert.rejects(
      () => fx.byName.mps_tool_root.execute({ mode: 'all', rows: [want('read', '核心')] }, fx.exec('s-1')),
      /"rows\[0\]\.tier" must be one of/,
    )
    assert.equal(fx.text(), before)
  })
})

test('mps_tool_root：同一 tool 出现两次整次拒绝', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('read', '常驻'), want('read', '不常用组', 'x')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors[0], /rows\[1\]：工具 read 与 rows\[0\] 冲突/)
  })
})

test('mps_tool_root：常驻与禁用不许带 group——带了就是拒绝，不是忽略', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.text()
    const resident = await fx.byName.mps_tool_root.execute({ mode: 'all', rows: [want('read', '常驻', 'files')] }, fx.exec('s-1'))
    assert.equal(resident.ok, false)
    assert.match(resident.errors[0], /rows\[0\]：常驻 不能带 group（收到 "files"）/)

    const banned = await fx.byName.mps_tool_root.execute({ mode: 'all', rows: [want('read', '禁用', 'files')] }, fx.exec('s-1'))
    assert.equal(banned.ok, false)
    assert.match(banned.errors[0], /rows\[0\]：禁用 不能带 group/)
    assert.equal(fx.text(), before)
  })
})

test('mps_tool_root：常驻组与不常用组必须带 group', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('read', '常驻组'), want('grep', '不常用组')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors[0], /rows\[0\]：常驻组 需要 group/)
    assert.match(value.errors[1], /rows\[1\]：不常用组 需要 group/)
  })
})

test('mps_tool_root：组名可以是中文，但空组名与带空格的组名拒绝', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const ok = await fx.byName.mps_tool_root.execute({ mode: 'all', rows: [want('read', '常驻组', '文件')] }, fx.exec('s-1'))
    assert.equal(ok.ok, true)
    assert.equal(fx.sheet('prunus')[0].group, '文件')

    const bad = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('read', '常驻组', '两个 词'), want('grep', '常驻组', '')],
    }, fx.exec('s-1'))
    assert.equal(bad.ok, false)
    assert.match(bad.errors[0], /rows\[0\]\.group 不合法："两个 词"/)
    assert.match(bad.errors[1], /rows\[1\]：常驻组 需要 group/)
  })
})

test('mps_tool_root：职位不存在时拒绝，并列出可用职位', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')]), position('winter', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all', position: 'nope', rows: [] }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.summary, /没有这个职位：nope。可用职位：prunus \/ winter/)
  })
})

test('mps_tool_root：rows 在 schema 里就是必填数组，非数组进不到 execute', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const rowsParam = fx.byName.mps_tool_root.parameters.properties.rows
    assert.equal(rowsParam.type, 'array')
    assert.deepEqual(fx.byName.mps_tool_root.parameters.required, ['mode', 'rows'])
    assert.deepEqual(rowsParam.items.required, ['tier'])
    assert.deepEqual(rowsParam.items.properties.tier.enum, ['常驻', '常驻组', '不常用组', '禁用'])
  })
})

test('mps_tool_root：审核以 must-base 拦下时 ok 为 false、文件不变、hint 指向 positions.json', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base'), row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    // 1200 次样本里 bash 占 100 次 ≈ 8.33%：热工具不能被藏进不常用组。
    fx.setStats(() => ({ total: 1200, tools: [{ tool: 'bash', count: 100, share: 0.0833 }] }))
    const before = fx.text()
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('bash', '不常用组', 'writers'), want('read', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.deepEqual(value.results, [])
    assert.match(value.summary, /审核拦下了这次写入，没有改动任何文件。/)
    assert.deepEqual(value.blocked.map((entry) => ({ tool: entry.tool, reason: entry.reason, pct: entry.pct })), [
      { tool: 'bash', reason: 'must-base', pct: 8.33 },
    ])
    assert.ok(value.hint.includes('positions.json'))
    assert.equal(fx.text(), before, '被拦下的写入一个字节都不能落盘')
  })
})

test('mps_tool_root：样本不足 1000 次时放行，但回执里写明样本不足', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    fx.setStats(() => ({ total: 500, tools: [{ tool: 'bash', count: 500, share: 1 }] }))
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('bash', '不常用组', 'writers')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.match(value.summary, /审核：样本 500 次，样本不足/)
    assert.equal(fx.sheet('prunus')[0].tier, 'more')
  })
})

test('mps_tool_root：不许把表写空，因为空表等于不限制', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all', rows: [] }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.equal(value.written, undefined, 'nothing was written')
    assert.match(value.summary, /表不能写空/)
    assert.ok(value.errors.some((line) => /prunus: 表不能写空——要全部放开就别铺表/.test(line)))
    assert.deepEqual(fx.sheet('prunus'), [row('bash', 'base')], 'the sheet is untouched')
  })
})

test('mps_tool_root：读不到工具清单时不校验工具名，但说出来', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
    registered: null,
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'all',
      rows: [want('read', '常驻'), want('mcp__odd__name', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.deepEqual(value.warnings, ['读不到工具清单，这次没有校验工具名是否已注册。'])
  })
})

test('mps_tool_list({json:true}) 的 rows 能原样回写给 mps_tool_root，表不变', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('read', 'base'),
      row('write', 'baseGroups', 'fs'),
      row('grep', 'more', 'search'),
      { ...row('images', 'disabled', 'media'), restoreTier: 'more' },
    ])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.sheet('prunus')
    const read = await fx.byName.mps_tool_list.execute({ json: true }, fx.exec('s-1'))
    assert.deepEqual(read.rows, [
      { tool: 'read', tier: '常驻' },
      { tool: 'write', tier: '常驻组', group: 'fs' },
      { tool: 'grep', tier: '不常用组', group: 'search' },
      { tool: 'images', tier: '禁用' },
    ])
    const printed = fx.byName.mps_tool_list.output.render({ json: true }, read)
    assert.deepEqual(JSON.parse(printed[0].text), read.rows)

    const written = await fx.byName.mps_tool_root.execute({ mode: 'all', rows: read.rows }, fx.exec('s-1'))
    assert.equal(written.ok, true)
    assert.equal(written.removed, 0)
    // `group` is not legal on a disabled row, so the write-back drops it: the
    // tool and its tier are what must survive the round trip.
    assert.deepEqual(
      fx.sheet('prunus').map((entry) => [entry.tool, entry.tier]),
      before.map((entry) => [entry.tool, entry.tier]),
    )
  })
})

/* ----------------------------------------------------------------- stats */

test('mps_tool_stats：按次数降序，share 打印成百分数，最多 10 行', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const tools = Array.from({ length: 12 }, (_, index) => ({
      tool: `t${String(index + 1).padStart(2, '0')}`,
      count: 1200 - index * 100,
      share: (1200 - index * 100) / 7800,
    }))
    fx.setStats(() => ({ total: 7800, tools }))

    const value = await fx.byName.mps_tool_stats.execute({ position: 'prunus' }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.position, 'prunus')
    assert.equal(value.total, 7800)
    assert.equal(value.stats.length, TOP_STATS)
    assert.deepEqual(value.stats.map((entry) => entry.tool), ['t01', 't02', 't03', 't04', 't05', 't06', 't07', 't08', 't09', 't10'])
    assert.equal(value.stats[0].count, 1200)
    assert.match(value.summary, /^统计（职位 prunus，28 天，共 7800 次调用）/)
    assert.match(value.summary, /t01 {2}1200 {2}15\.4%/)
    assert.doesNotMatch(value.summary, /t11/, '超过 10 行的部分只留在 stats 之外，不打印')
  })
})

test('mps_tool_stats：四个管理工具本身不进分子也不进分母', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    fx.setStats(() => ({
      total: 1000,
      tools: [
        { tool: 'bash', count: 950, share: 0.95 },
        { tool: 'mps_tool_list', count: 50, share: 0.05 },
      ],
    }))
    const value = await fx.byName.mps_tool_stats.execute({ position: 'prunus' }, fx.exec('s-1'))
    assert.equal(value.total, 950, '分母里也不能有管理工具')
    assert.deepEqual(value.stats, [{ tool: 'bash', count: 950, share: 1 }])
    assert.doesNotMatch(value.summary, /mps_tool_list/)
    assert.match(value.summary, /bash {2}950 {2}100%/)
  })
})

test('mps_tool_stats：不传职位＝所有职位合计', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    fx.setStats((positionId) => {
      assert.equal(positionId, undefined, '合计查询必须以「没有职位」去问')
      return {
        total: 1500,
        tools: [
          { tool: 'bash', count: 900, share: 0.6 },
          { tool: 'grep', count: 600, share: 0.4 },
        ],
      }
    })
    const value = await fx.byName.mps_tool_stats.execute({}, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.position, null, '合计时 position 为空')
    assert.equal(value.total, 1500)
    assert.deepEqual(value.stats.map((entry) => entry.tool), ['bash', 'grep'])
    assert.match(value.summary, /^统计（所有职位，28 天，共 1500 次调用）/)
  })
})

test('mps_tool_stats：职位不存在时点名拒绝', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
  }, async (fx) => {
    const value = await fx.byName.mps_tool_stats.execute({ position: 'nope' }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.equal(value.position, 'nope')
    assert.equal(value.total, 0)
    assert.deepEqual(value.stats, [])
    assert.equal(value.summary, '没有这个职位：nope')
  })
})

test('mps_tool_stats：合计带管理工具时仍然合计，不退化成 0', async () => {
  await withFixture({
    positions: [position('prunus', [row('bash', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    fx.setStats(() => ({
      total: 1000,
      tools: [
        { tool: 'bash', count: 950, share: 0.95 },
        { tool: 'mps_tool_list', count: 50, share: 0.05 },
      ],
    }))
    const value = await fx.byName.mps_tool_stats.execute({}, fx.exec('s-1'))
    assert.equal(value.total, 950, '合计也要把管理工具从分母里拿掉，但不能因此归零')
    assert.deepEqual(value.stats, [{ tool: 'bash', count: 950, share: 1 }])
    assert.match(value.summary, /共 950 次调用/)
  })
})

test('mps_tool_list：组里有一行被禁用，整组算禁用档', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('a', 'disabled', 'g'),
      row('b', 'more', 'g'),
    ])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_list.execute({}, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.deepEqual(value.groups, [{ group: 'g', tier: 'disabled', tools: ['a', 'b'] }])
  })
})

/* ------------------------------------------------------- root：mode 与批量 */

test("mps_tool_root：mode 是必填，缺了在 schema 就被挡下；非法值也一样", async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    await assert.rejects(
      () => fx.byName.mps_tool_root.execute({ rows: [want('read', '常驻')] }, fx.exec('s-1')),
      /"mode"/,
    )
    await assert.rejects(
      () => fx.byName.mps_tool_root.execute({ mode: 'merge', rows: [want('read', '常驻')] }, fx.exec('s-1')),
      /"mode" must be one of/,
    )
  })
})

test('mps_tool_root：mode "row" 只改点名的行，没提的行原样保留', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base'), row('bash', 'more', 'writers'), row('grep', 'more', 'writers')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({ mode: 'row', rows: [want('bash', '常驻')] }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.written, 3, 'row 模式写的是合并后的整张表')
    assert.equal(value.removed, 0)
    assert.deepEqual(fx.sheet('prunus').map((entry) => [entry.tool, entry.tier, entry.group]), [
      ['read', 'base', ''],
      ['bash', 'base', ''],
      ['grep', 'more', 'writers'],
    ])
  })
})

test('mps_tool_root：批量改两个职位，结果按职位分列', async () => {
  await withFixture({
    positions: [
      position('prunus', [row('read', 'base')]),
      position('winter', [row('bash', 'base')]),
    ],
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'all',
      positions: ['prunus', 'winter'],
      rows: [want('read', '常驻'), want('grep', '禁用')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.deepEqual(value.results.map((entry) => entry.position), ['prunus', 'winter'])
    assert.deepEqual(value.results.map((entry) => entry.written), [2, 2])
    assert.match(value.summary, /2 个职位/)
    assert.deepEqual(fx.sheet('winter').map((entry) => [entry.tool, entry.tier]), [
      ['read', 'base'],
      ['grep', 'disabled'],
    ])
  })
})

test('mps_tool_root：批量里有一个职位不存在，整次拒绝，两个文件都没变', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')]), position('winter', [row('bash', 'base')])],
  }, async (fx) => {
    const before = fx.text()
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'all',
      positions: ['prunus', 'nope'],
      rows: [want('read', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.deepEqual(value.results, [])
    assert.match(value.errors.join('\n'), /没有这个职位：nope/)
    assert.equal(fx.text(), before, '一个职位不合格，另一个也不许写')
  })
})

test('mps_tool_root：批量里同一职位写两次只算一次', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'all',
      positions: ['prunus', 'prunus'],
      rows: [want('read', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.equal(value.results.length, 1)
  })
})

test('mps_tool_root：position 与 positions 同时给＝拒绝，不猜哪个为准', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')]), position('winter', [row('read', 'base')])],
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'all',
      position: 'prunus',
      positions: ['winter'],
      rows: [want('read', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors.join('\n'), /只能给一个/)
  })
})

/* ------------------------------------------------------------ root：整组 */

test('mps_tool_root：整组条目把表里该组的工具一起改档', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('read', 'baseGroups', '文件'),
      row('grep', 'more', '文件'),
      row('bash', 'base'),
    ])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'row',
      rows: [{ group: '文件', tier: '禁用' }],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.deepEqual(fx.sheet('prunus').map((entry) => [entry.tool, entry.tier, entry.group]), [
      ['read', 'disabled', ''],
      ['grep', 'disabled', ''],
      ['bash', 'base', ''],
    ])
  })
})

test('mps_tool_root：表里还没有这个组时，从组库按组名找到成员', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
    groups: [{ id: 'files', name: '文件', kind: 'global', members: ['grep', 'glob'] }],
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'row',
      rows: [{ group: '文件', tier: '不常用组' }],
    }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.deepEqual(fx.sheet('prunus').filter((entry) => entry.group === '文件').map((entry) => [entry.tool, entry.tier]), [
      ['grep', 'more'],
      ['glob', 'more'],
    ])
    assert.deepEqual(fx.sheet('prunus')[0].tool, 'read', '没提的常驻行原样在前')
  })
})

test('mps_tool_root：未知组名整次拒绝', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.text()
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'row',
      rows: [{ group: '不存在', tier: '禁用' }],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors.join('\n'), /未知组名/)
    assert.equal(fx.text(), before)
  })
})

test('mps_tool_root：组条目只在 mode "row" 下合法，all 里出现就拒绝', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.text()
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'all',
      rows: [{ group: '文件', tier: '禁用' }],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors.join('\n'), /mode "all" 不能用组条目/)
    assert.equal(fx.text(), before)
  })
})

test('mps_tool_root：同一个组写两次＝拒绝', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'baseGroups', '文件')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'row',
      rows: [{ group: '文件', tier: '禁用' }, { group: '文件', tier: '常驻' }],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors.join('\n'), /工具 read 与 rows\[0\] 冲突/)
  })
})

test('mps_tool_root：单行与组条目撞同一个工具＝拒绝，不猜以谁为准', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'baseGroups', '文件')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const value = await fx.byName.mps_tool_root.execute({
      mode: 'row',
      rows: [{ group: '文件', tier: '禁用' }, want('read', '常驻')],
    }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors.join('\n'), /工具 read 与 rows\[0\] 冲突/)
  })
})

test('mps_tool_root：row 模式点了一个没注册的工具＝拒绝，不悄悄追加', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.text()
    const value = await fx.byName.mps_tool_root.execute({ mode: 'row', rows: [want('teleport', '常驻')] }, fx.exec('s-1'))
    assert.equal(value.ok, false)
    assert.match(value.errors.join('\n'), /不在当前工具清单里：teleport/)
    assert.equal(fx.text(), before)
  })
})

test('mps_tool_root：status({json:true}) 的 rows 用 mode "row" 写回，表不变', async () => {
  await withFixture({
    positions: [position('prunus', [
      row('read', 'base'),
      row('grep', 'baseGroups', '文件'),
      row('bash', 'more', '执行'),
      row('teleport', 'disabled'),
    ])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    const before = fx.sheet('prunus')
    const status = await fx.byName.mps_tool_list.execute({ json: true }, fx.exec('s-1'))
    const value = await fx.byName.mps_tool_root.execute({ mode: 'row', rows: status.rows }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.deepEqual(fx.sheet('prunus').map((entry) => [entry.tool, entry.tier, entry.group]),
      before.map((entry) => [entry.tool, entry.tier, entry.group]))
  })
})

/* ------------------- 0.3.0-rc.2：注册表只剩 getAll()，不再把行全标成离线 ------------------ */

test('mps_tool_list({all:true})：0.3.0-rc.2 只有 getAll() 时也读得到注册表', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base'), row('grep', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    // 注册表只剩内核的 getAll()（schemas() / definitions() 都已在 0.3.0-rc.2 删除）
    delete fx.ctx.availableSchemas
    fx.ctx.get = (key) => (key === 'tools'
      ? {
          getAll: (scope) => {
            assert.equal(scope, undefined, '根服务不传 scope')
            return [
              { name: 'read', plugin: 'tool-fs' },
              { toolName: 'grep', plugin: 'tool-fs-search' },
            ]
          },
        }
      : undefined)
    const value = await fx.byName.mps_tool_list.execute({ all: true }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    // The status contract carries the listing in `summary`; registry/offline are
    // the internal shape `registryListing` builds it from.
    assert.match(value.summary, /注册表 2 件/)
    assert.match(value.summary, /read — tool-fs/)
    assert.match(value.summary, /grep — tool-fs-search/)
    assert.doesNotMatch(value.summary, /离线/)
  })
})

test('mps_tool_list({all:true})：读不到注册表时仍如实报离线，不编造清单', async () => {
  await withFixture({
    positions: [position('prunus', [row('read', 'base')])],
    bindings: { 's-1': 'prunus' },
  }, async (fx) => {
    delete fx.ctx.availableSchemas
    fx.ctx.get = () => ({ register: () => () => {} })
    const value = await fx.byName.mps_tool_list.execute({ all: true }, fx.exec('s-1'))
    assert.equal(value.ok, true)
    assert.match(value.summary, /注册表 0 件/)
    assert.match(value.summary, /离线 1 件/)
    assert.match(value.summary, /read — 离线/)
  })
})
