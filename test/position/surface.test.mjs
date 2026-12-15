import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CATALOG_SOURCE_KIND,
  MORE_GROUP_ID,
  classifyTools,
  catalogEntries,
  estimateCatalogTokens,
  estimateGroupTokens,
  estimateToolTokens,
  isHostTool,
  matchesToolFilter,
  nextLoaded,
  renderCatalogLine,
  renderCatalogText,
  CATALOG_HINT,
  visibleToolNames,
} from '../../lib/position/surface.js'
import { groupsFromTable, makeRow } from '../../lib/position/table.js'

/* ------------------------------------------------------------------ fixture */

const schema = (name, description = name + ' does a thing') => ({
  name,
  description,
  parameters: { type: 'object', properties: { q: { type: 'string', description: 'the query' } } },
})

const tool = (name, plugin = 'dsh-someone') => ({ name, plugin, schema: schema(name) })

const TOOLS = [
  // A tool the Host registers at the profile root — the only kind a position can
  // take away. `pwsh` deliberately does NOT appear here: `preset-standard`
  // mounts it into the Agent scope, where `restrict` cannot reach it.
  tool('present', '@deepseek-ai/dsh-host'),
  tool('mcp__writer__write', '@deepseek-ai/dsh-mcp-client'),
  tool('mcp__merumem__recall', '@deepseek-ai/dsh-mcp-client'),
  tool('mcp__merumem__remember', '@deepseek-ai/dsh-mcp-client'),
  tool('mcp__serena__find', '@deepseek-ai/dsh-mcp-client'),
  tool('mcp__odd__ping', '@deepseek-ai/dsh-mcp-client'),
  tool('mcp__lone__ping', '@deepseek-ai/dsh-mcp-client'),
  tool('mcp__off__quiet', '@deepseek-ai/dsh-mcp-client'),
]

// The sheet: one row per tool, `tier` decides the bucket, `group` is the only
// thing that names a group. `present` sits in `disabled` on purpose — a Host
// tool must survive that row.
const TABLE = [
  makeRow({ tool: 'present', tier: 'disabled' }),
  makeRow({ tool: 'mcp__writer__write', tier: 'base' }),
  makeRow({ tool: 'mcp__merumem__recall', group: 'g-mem', groupDescription: '记忆 MCP', tier: 'baseGroups' }),
  makeRow({ tool: 'mcp__merumem__remember', group: 'g-mem', groupDescription: '记忆 MCP', tier: 'baseGroups' }),
  makeRow({ tool: 'mcp__serena__find', group: 'g-code', groupDescription: '代码检索', tier: 'more' }),
  makeRow({ tool: 'mcp__odd__ping', group: 'g-slow', groupDescription: '不常用', tier: 'more' }),
  makeRow({ tool: 'mcp__off__quiet', tier: 'disabled' }),
]

const POSITION = {
  id: 'winter-minister',
  label: '冬官',
  preset: 'prunus',
  presetTools: 'ignore',
  persona: null,
  table: TABLE,
}

// A group library in the old shape. The sheet wins over it whenever the
// position carries one; it still drives the surface of a position without one.
const GROUPS = [
  { kind: 'prefix', id: 'g-mem', label: '记忆 MCP', pattern: 'mcp__merumem__*', createdAt: '2026-01-01T00:00:00.000Z' },
  { kind: 'global', id: 'g-code', label: '代码检索', members: ['mcp__serena__find'], createdAt: '2026-01-03T00:00:00.000Z' },
  { kind: 'global', id: 'g-slow', label: '不常用', members: ['mcp__odd__ping'], createdAt: '2026-01-04T00:00:00.000Z' },
  { kind: 'global', id: 'g-writer', label: '写作', members: ['mcp__writer__write'], createdAt: '2026-01-05T00:00:00.000Z' },
]

const NONE = { groups: [], tools: [] }
const classify = (position = POSITION, tools = TOOLS) => classifyTools(tools, position)

/* -------------------------------------------------------------- host tools */

test('a tool is a Host tool only when it is on the root allowlist', () => {
  assert.equal(isHostTool({ name: 'present' }), true)
  assert.equal(isHostTool({ name: 'mcp__merumem__recall', plugin: '@deepseek-ai/dsh-mcp-client' }), false)
  assert.equal(isHostTool({ name: 'mcp__weird__thing', plugin: 'dsh-someone' }), false, 'the mcp__ prefix alone is enough')
  // A preset-mounted kernel tool is NOT a Host tool any more: the four tiers
  // cannot reach it, and pretending otherwise was the 3.36.0 bug.
  assert.equal(isHostTool({ name: 'pwsh', plugin: '@deepseek-ai/dsh-tool-pwsh' }), false)
  assert.equal(isHostTool({ name: 'mps_now', plugin: 'dsh-zhou' }), false, 'our own tools are extension tools')
  assert.equal(isHostTool({}), false)
  assert.equal(isHostTool(null), false)
})

test('Host tools stay visible even when the position lists them as disabled', () => {
  const out = classify()
  assert.ok(out.host.includes('present'), 'present is a Host tool')
  assert.ok(!out.disabled.includes('present'), 'a disabled row naming a Host tool is ignored')
  const visible = visibleToolNames(out, NONE, POSITION)
  assert.equal(visible.has('present'), true)
})

/* ------------------------------------------------------------ classifying */

test('classifyTools partitions the registry, and each tool lands in exactly one bucket', () => {
  const out = classify()
  const buckets = [out.host, out.always, out.gated.map((entry) => entry.name), out.disabled, out.ungrouped]
  const flat = buckets.flat()
  assert.equal(new Set(flat).size, flat.length, 'no tool appears twice')
  assert.deepEqual([...flat].sort(), TOOLS.map((entry) => entry.name).sort(), 'every registered tool is classified')
  assert.deepEqual(out.host, ['present'])
  assert.deepEqual(out.always, ['mcp__writer__write'], 'base outranks the group that also claims it')
  assert.deepEqual(out.disabled, ['mcp__off__quiet'])
  assert.deepEqual(out.ungrouped, ['mcp__lone__ping'], 'nothing selected claims it')
  assert.deepEqual(
    out.gated,
    [
      { name: 'mcp__merumem__recall', groupId: 'g-mem' },
      { name: 'mcp__merumem__remember', groupId: 'g-mem' },
      { name: 'mcp__serena__find', groupId: 'g-code' },
      { name: 'mcp__odd__ping', groupId: 'g-slow' },
    ],
    'a row whose tier names a group is gated through that group',
  )
})

test('an ungrouped tool has no group line, so it never enters the prompt', () => {
  const out = classify()
  const visible = visibleToolNames(out, NONE, POSITION)
  assert.equal(out.ungrouped.includes('mcp__lone__ping'), true)
  assert.equal(visible.has('mcp__lone__ping'), false, 'no line to open, and `get` only claims a group member')
  // 不是禁用，所以仍然可调（调用面由 runtime 的 allowed 决定）；只是没有 schema 进 prompt。
  assert.equal(out.disabled.includes('mcp__lone__ping'), false)
})

test('a position without a sheet still runs on the old group library', () => {
  const legacy = {
    id: 'old',
    label: '旧职位',
    tiers: {
      base: ['present'],
      baseGroups: ['g-mem'],
      more: ['g-code', 'g-slow'],
      disabled: ['mcp__off__quiet'],
    },
  }
  const out = classifyTools(TOOLS, legacy, GROUPS)
  assert.deepEqual(out.host, ['present'], 'a Host tool is host before it is base')
  assert.deepEqual(out.always, [], 'the migrated sheet keeps base empty here')
  assert.ok(out.gated.some((entry) => entry.name === 'mcp__merumem__remember' && entry.groupId === 'g-mem'), 'a prefix group gates what it matches')
  assert.ok(out.gated.some((entry) => entry.name === 'mcp__serena__find' && entry.groupId === 'g-code'))
  assert.deepEqual(out.ungrouped, ['mcp__writer__write', 'mcp__lone__ping'], 'the library group nobody selected stays ungrouped too')
})

test('a sheet that carries groups ignores a library passed alongside it', () => {
  const legacy = [{ kind: 'global', id: 'legacy', label: '旧库组', members: ['mcp__lone__ping'], createdAt: '2026-01-01T00:00:00.000Z' }]
  const out = classifyTools(TOOLS, POSITION, legacy)
  assert.equal(out.ungrouped.includes('mcp__lone__ping'), true, 'a library group does not claim a tool the sheet leaves unfiled')
  const entries = catalogEntries(POSITION, legacy, NONE)
  assert.deepEqual(entries.map((entry) => entry.id), ['g-mem', MORE_GROUP_ID], 'the catalog is the sheet’s, not the library’s')
})

/* ------------------------------------------------------------- visibility */

test('a group member is injected only while its group is open', () => {
  const out = classify()
  const closed = visibleToolNames(out, NONE, POSITION)
  // 2026-12-15 用户口径：组在 prompt 里只是一行描述，open 才注入组内 schema。
  assert.equal(closed.has('mcp__merumem__recall'), false)
  assert.equal(closed.has('mcp__serena__find'), false)

  const opened = nextLoaded(NONE, { action: 'load', group: 'g-mem' }, { position: POSITION, gated: out })
  assert.equal(opened.changed, true)
  assert.deepEqual(opened.loaded.groups, ['g-mem'], 'the group is filed by the name the sheet uses')
  const visible = visibleToolNames(out, opened.loaded, POSITION)
  assert.equal(visible.has('mcp__merumem__recall'), true, 'opening a group reveals every row it holds')
  assert.equal(visible.has('mcp__merumem__remember'), true)
  assert.equal(visible.has('mcp__serena__find'), false, 'another group stays closed until its own line is opened')
})

test('the __more__ drawer is text only; opening a group under it is what injects', () => {
  const out = classify()
  const drawer = nextLoaded(NONE, { action: 'load', group: MORE_GROUP_ID }, { position: POSITION, gated: out })
  assert.equal(drawer.changed, true)
  const visible = visibleToolNames(out, drawer.loaded, POSITION)
  assert.equal(visible.has('mcp__serena__find'), false, 'the drawer lists the groups, it does not open them')

  const group = nextLoaded(drawer.loaded, { action: 'load', group: 'g-code' }, { position: POSITION, gated: out })
  assert.equal(group.changed, true)
  assert.equal(visibleToolNames(out, group.loaded, POSITION).has('mcp__serena__find'), true)
})

test('a disabled tool stays invisible even when its own name is loaded', () => {
  const out = classify()
  const loaded = nextLoaded(NONE, { action: 'load', tools: ['mcp__off__quiet'], group: 'g-mem' }, {
    position: POSITION,
    gated: out,
  })
  assert.deepEqual(loaded.unknown, ['mcp__off__quiet'], 'a disabled tool is not gated, so loading it is refused')
  assert.equal(visibleToolNames(out, loaded.loaded, POSITION).has('mcp__off__quiet'), false)
})

/* ---------------------------------------------------------------- catalog */

test('the catalog lists a closed group, drops it once open, and keeps tool names out of the line', () => {
  const closed = catalogEntries(POSITION, undefined, NONE)
  assert.deepEqual(closed.map((entry) => entry.id), ['g-mem', MORE_GROUP_ID])
  assert.deepEqual(closed[0].tools, ['mcp__merumem__recall', 'mcp__merumem__remember'], 'the sheet rows are the members')
  assert.equal(closed[1].level, 'more')
  assert.deepEqual(closed[1].tools, ['g-code', 'g-slow'], 'the drawer holds group names, not tool names')

  const line = renderCatalogLine(closed[0])
  assert.equal(line, '- g-mem (2 tools): 记忆 MCP')
  assert.ok(!line.includes('mcp__merumem__recall'), 'the line must not list tool names')

  const open = nextLoaded(NONE, { action: 'load', group: 'g-mem' }, { position: POSITION })
  const after = catalogEntries(POSITION, undefined, open.loaded)
  assert.deepEqual(after.map((entry) => entry.id), [MORE_GROUP_ID], 'an open group is no longer listed')
})

test('opening more replaces the drawer line with one line per group under it', () => {
  const loaded = nextLoaded(NONE, { action: 'load', group: MORE_GROUP_ID }, { position: POSITION })
  const entries = catalogEntries(POSITION, undefined, loaded.loaded)
  assert.deepEqual(entries.map((entry) => entry.id), ['g-mem', 'g-code', 'g-slow'])
  assert.deepEqual(entries.map((entry) => entry.level), ['group', 'group', 'group'])

  const one = nextLoaded(loaded.loaded, { action: 'load', group: 'g-code' }, { position: POSITION })
  const left = catalogEntries(POSITION, undefined, one.loaded)
  assert.deepEqual(left.map((entry) => entry.id), ['g-mem', 'g-slow'])
})

test('a long group name is never truncated, and the count comes from the registry when one is given', () => {
  const longName = 'g-memory-mcp-tools-that-are-rarely-used-and-never-cut-in-the-catalog-line'
  const position = {
    ...POSITION,
    table: [makeRow({ tool: 'mcp__lone__ping', group: longName, groupDescription: '长名字组', tier: 'baseGroups' })],
  }
  const withMembers = catalogEntries(position, undefined, NONE)
  assert.equal(withMembers.length, 1)
  assert.equal(withMembers[0].name, longName, 'the group name identifies the entry and is never cut')
  assert.deepEqual(withMembers[0].tools, ['mcp__lone__ping'])
  assert.ok(renderCatalogLine(withMembers[0]).startsWith(`- ${longName} (1 tools)`))

  const withRegistry = catalogEntries(position, undefined, NONE, TOOLS)
  assert.deepEqual(withRegistry[0].tools, ['mcp__lone__ping'], 'the registry agrees with the sheet')
})

test('renderCatalogText wraps the entries in the tag, marks a replacement and a compaction, and ends with the load hint', () => {
  const entries = catalogEntries(POSITION, undefined, NONE)
  const plain = renderCatalogText(entries)
  assert.ok(plain.startsWith('<available_tool_groups>\n'))
  assert.ok(plain.endsWith('\n</available_tool_groups>'))
  assert.ok(plain.includes('以上工具都能直接调用'))
  assert.ok(!plain.includes('这是完整替换'))

  const update = renderCatalogText(entries, { update: true })
  assert.ok(update.includes('这是完整替换，之前列过的都作废'))
  assert.ok(update.indexOf('这是完整替换') < update.indexOf('- g-mem'), 'the notice comes before the list')

  const reset = renderCatalogText(entries, { reset: true })
  assert.ok(reset.includes('会话被压缩，之前打开的组需重新打开'))
  const tail = reset.split('\n')
  assert.equal(tail[tail.length - 2], '以上工具都能直接调用；分组只决定这里怎么归类，只有「禁用」的不可调')

  assert.equal(CATALOG_SOURCE_KIND, 'dsh-position-catalog')
})

test('an empty catalog still renders a usable block with the hint', () => {
  const text = renderCatalogText([])
  assert.equal(text, '<available_tool_groups>\n以上工具都能直接调用；分组只决定这里怎么归类，只有「禁用」的不可调\n</available_tool_groups>')
})

/* --------------------------------------------------------------- nextLoaded */

test('nextLoaded refuses a group the position does not select, and refuses unloading the more drawer', () => {
  const outside = nextLoaded(NONE, { action: 'load', group: 'g-unknown' }, { position: POSITION, groups: GROUPS })
  assert.deepEqual(outside.unknown, ['g-unknown'])
  assert.deepEqual(outside.loaded, NONE)
  assert.equal(outside.changed, false)

  const notSelected = nextLoaded(NONE, { action: 'load', group: 'g-writer' }, { position: POSITION, groups: GROUPS })
  assert.deepEqual(notSelected.unknown, ['g-writer'], 'a library group exists but the sheet does not select it')

  const drawer = { groups: [MORE_GROUP_ID], tools: [] }
  const collapse = nextLoaded(drawer, { action: 'unload', group: MORE_GROUP_ID }, { position: POSITION, groups: GROUPS })
  assert.deepEqual(collapse.unknown, [MORE_GROUP_ID])
  assert.equal(collapse.changed, false)
})

test('nextLoaded is idempotent, never mutates its input, and unloads a specific group', () => {
  const start = { groups: ['g-mem'], tools: ['mcp__serena__find'] }
  const frozen = JSON.stringify(start)

  const again = nextLoaded(start, { action: 'load', group: 'g-mem', tools: ['mcp__serena__find'] }, {
    position: POSITION,
    gated: classify(),
  })
  assert.equal(again.changed, false, 'loading what is already loaded changes nothing')
  assert.deepEqual(again.loaded, start)
  assert.deepEqual(again.unknown, [], 'both names are the sheet’s')
  assert.equal(JSON.stringify(start), frozen, 'the argument is untouched')

  const off = nextLoaded(start, { action: 'unload', group: 'g-mem' }, { position: POSITION })
  assert.equal(off.changed, true)
  assert.deepEqual(off.loaded.groups, [])
  assert.deepEqual(start.groups, ['g-mem'], 'still untouched')

  const nothing = nextLoaded(start, { action: 'unload', group: 'g-slow' }, { position: POSITION })
  assert.equal(nothing.changed, false, 'unloading a closed group changes nothing')
})

test('nextLoaded rejects a tool that no selected group holds, and refuses a bad action name', () => {
  const result = nextLoaded(NONE, { action: 'load', tools: ['mcp__lone__ping'] }, {
    position: POSITION,
    gated: classify(),
  })
  assert.deepEqual(result.unknown, ['mcp__lone__ping'])
  assert.deepEqual(result.loaded.tools, [])

  assert.throws(() => nextLoaded(NONE, { action: 'swap' }), TypeError)
  assert.throws(() => nextLoaded(NONE, {}), TypeError)
})

test('nextLoaded accepts a classified object, a Set or a bare name list as the gated context', () => {
  const out = classify()
  const viaObject = nextLoaded(NONE, { action: 'load', tools: ['mcp__serena__find'] }, { gated: out })
  const viaSet = nextLoaded(NONE, { action: 'load', tools: ['mcp__serena__find'] }, { gated: new Set(['mcp__serena__find']) })
  const viaList = nextLoaded(NONE, { action: 'load', tools: ['mcp__serena__find'] }, { gated: ['mcp__serena__find'] })
  for (const result of [viaObject, viaSet, viaList]) {
    assert.equal(result.changed, true)
    assert.deepEqual(result.loaded.tools, ['mcp__serena__find'])
  }
})

/* ----------------------------------------------------------------- tokens */

test('token estimates grow with the schema, grow with the entry count, and net is schema minus catalog', () => {
  const small = estimateToolTokens(schema('a', 'short'))
  const big = estimateToolTokens(schema('a', 'a much longer description that costs more tokens than the short one'))
  assert.ok(big > small, 'a longer description costs more')
  assert.ok(estimateToolTokens({ name: 'a', description: '', parameters: {} }) >= 0)
  assert.equal(estimateToolTokens(null), 0)

  const one = catalogEntries(POSITION, undefined, NONE)
  const more = catalogEntries(POSITION, undefined, { groups: [MORE_GROUP_ID], tools: [] })
  assert.ok(estimateCatalogTokens(more) > estimateCatalogTokens(one), 'one line per group costs more than one drawer line')

  const mem = groupsFromTable(TABLE).find((group) => group.id === 'g-mem')
  const closed = estimateGroupTokens(mem, TOOLS, NONE)
  assert.equal(closed.schema, 0, 'a closed group contributes no schema')
  assert.ok(closed.catalog > 0)
  assert.equal(closed.net, closed.schema - closed.catalog)

  const opened = estimateGroupTokens(mem, TOOLS, { groups: ['g-mem'], tools: [] })
  assert.ok(opened.schema > 0)
  assert.equal(opened.catalog, 0)
  assert.ok(opened.net > closed.net)
})

/* ----------------------------------------------------------------- filter */

test('matchesToolFilter is a case-insensitive substring over the name and the tool names', () => {
  const entry = catalogEntries(POSITION, undefined, { groups: [MORE_GROUP_ID], tools: [] })
    .find((item) => item.id === 'g-mem')
  assert.equal(matchesToolFilter(entry, ''), true)
  assert.equal(matchesToolFilter(entry, '   '), true)
  assert.equal(matchesToolFilter(entry, 'g-me'), true)
  assert.equal(matchesToolFilter(entry, 'RECALL'), true)
  assert.equal(matchesToolFilter(entry, 'serena'), false)
  assert.equal(matchesToolFilter(null, 'x'), false)
})

/* ------------------------------------------------------ meru enhanced mode */

test('an unfiled tool reaches the prompt only where the surface admits the baseline', () => {
  const enhanced = { ...POSITION, surface: 'meru-enhanced' }
  const plain = classifyTools(TOOLS, POSITION)
  const wide = classifyTools(TOOLS, enhanced)
  const unfiled = TOOLS.find((entry) => !isHostTool(entry) && entry.name === 'mcp__lone__ping').name

  assert.equal(plain.ungrouped.includes(unfiled), true)
  assert.equal(visibleToolNames(plain, { groups: [], tools: [] }, POSITION).has(unfiled), false, 'plain has no line for it either')

  assert.equal(wide.baseline.includes(unfiled), true)
  assert.equal(wide.ungrouped.includes(unfiled), false)
  assert.equal(visibleToolNames(wide, { groups: [], tools: [] }, enhanced).has(unfiled), true)
})

test('meru-enhanced still hides disabled tools; unopened groups stay out of the prompt', () => {
  const enhanced = { ...POSITION, surface: 'meru-enhanced' }
  const classified = classifyTools(TOOLS, enhanced)
  const visible = visibleToolNames(classified, { groups: [], tools: [] }, enhanced)

  assert.equal(visible.has('mcp__off__quiet'), false)
  assert.equal(visible.has('mcp__serena__find'), false, 'a closed group contributes its line, not its schemas')
  assert.equal(visible.has('mcp__lone__ping'), true, 'baseline stays visible')
})

test('a position without a surface field is plain (old files never widen)', () => {
  assert.equal(Object.hasOwn(POSITION, 'surface'), false)
  const classified = classifyTools(TOOLS, POSITION)
  assert.deepEqual(classified.baseline, [])
})

test('every group line tells the model how to see member parameters, and the drawer line does not', () => {
  const lines = renderCatalogText([
    { id: 'g-mem', name: 'g-mem', description: '记忆 MCP', tools: ['a', 'b'], level: 'group' },
    { id: '__more__', name: '更多工具组', description: '另有 3 组', tools: [{}, {}], level: 'more' },
  ]).split('\n')
  const group = lines.find((line) => line.startsWith('- g-mem'))
  assert.ok(group.endsWith(CATALOG_HINT), group)
  // The drawer line counts groups, not tools; its members are groups, and each
  // of those carries the hint when the drawer is open. Adding it here would
  // tell the model to open a group that does not exist under that name.
  const drawer = lines.find((line) => line.startsWith('- 更多工具组'))
  assert.equal(drawer.includes('mps_tool_list({open})'), false)
})
