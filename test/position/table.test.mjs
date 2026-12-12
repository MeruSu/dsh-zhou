/**
 * `lib/table.js` — 一个职位一张平表：一行一个工具，档位只有四个。
 *
 * 全是纯函数（不读盘、不看表、不打日志），所以这里直接单测，不建临时目录。
 * 跑法：`node test/table.test.mjs`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  TIERS,
  TIER_LABELS,
  makeRow,
  migrateTiers,
  normaliseTable,
  validateTable,
  rowsOf,
  groupExists,
  groupRows,
  withRowTier,
  groupsFromTable,
} from '../../lib/position/table.js'

/* ------------------------------------------------------------------ 档位 */

test('四个档位与它们的中文名', () => {
  assert.deepEqual(TIERS, ['base', 'baseGroups', 'more', 'disabled'])
  assert.deepEqual(TIER_LABELS, { base: '常驻工具', baseGroups: '常驻组', more: 'more', disabled: '禁用' })
})

/* ----------------------------------------------------------------- makeRow */

test('makeRow 的默认值：描述与组为空，档位落在 more', () => {
  assert.deepEqual(makeRow({ tool: 'bash' }), {
    tool: 'bash',
    description: '',
    group: '',
    groupDescription: '',
    tier: 'more',
  })
})

test('makeRow 原样保留给定的五个字段', () => {
  assert.deepEqual(
    makeRow({ tool: 'grep', description: '搜索', group: 'fs', groupDescription: '文件', tier: 'baseGroups' }),
    { tool: 'grep', description: '搜索', group: 'fs', groupDescription: '文件', tier: 'baseGroups' },
  )
})

/* -------------------------------------------------------------- migrateTiers */

test('migrateTiers 把旧 base 与 disabled 数组折成没有组名的行', () => {
  const rows = migrateTiers({ base: ['bash'], disabled: ['rm'] })
  assert.deepEqual(rows, [
    { tool: 'bash', description: '', group: '', groupDescription: '', tier: 'base' },
    { tool: 'rm', description: '', group: '', groupDescription: '', tier: 'disabled' },
  ])
})

test('migrateTiers 从旧组库展开 baseGroups 与 more，组名取 label、描述取 description', () => {
  const groups = [
    { id: 'fs', label: '文件', description: '读写文件', members: ['read', 'write'] },
    { id: 'net', label: '网络', description: '上网', members: ['fetch'] },
  ]
  const rows = migrateTiers({ baseGroups: ['fs'], more: ['net'] }, groups)
  assert.deepEqual(rows, [
    { tool: 'read', description: '', group: '文件', groupDescription: '读写文件', tier: 'baseGroups' },
    { tool: 'write', description: '', group: '文件', groupDescription: '读写文件', tier: 'baseGroups' },
    { tool: 'fetch', description: '', group: '网络', groupDescription: '上网', tier: 'more' },
  ])
})

test('migrateTiers 在旧组库里找不到该组时，组名退回键本身', () => {
  assert.deepEqual(migrateTiers({ more: ['ghost'] }, []), [])
  const rows = migrateTiers({ more: ['ghost'] }, [{ id: 'ghost', members: ['x'] }])
  assert.equal(rows[0].group, 'ghost')
  assert.equal(rows[0].groupDescription, '')
  assert.equal(rows[0].tier, 'more')
})

test('migrateTiers 丢弃空名、非字符串成员，同名工具只折一次（先到先得）', () => {
  const rows = migrateTiers(
    { base: ['bash', 'bash', '', 42], disabled: ['bash', 'rm'], baseGroups: ['g'] },
    [{ id: 'g', label: '组', members: ['bash', '', 7, 'tail'] }],
  )
  assert.deepEqual(rows.map((row) => [row.tool, row.tier]), [
    ['bash', 'base'],
    ['rm', 'disabled'],
    ['tail', 'baseGroups'],
  ])
})

test('migrateTiers 容忍 tiers 缺失、成员不是数组', () => {
  assert.deepEqual(migrateTiers(undefined), [])
  assert.deepEqual(migrateTiers({ base: 'bash', more: null }), [])
})

/* ------------------------------------------------------------ normaliseTable */

test('normaliseTable 丢掉非对象、空名、坏名字与重复行', () => {
  const rows = normaliseTable([
    { tool: 'bash', tier: 'base' },
    null,
    'bash',
    { tool: '', tier: 'base' },
    { tool: 'bad name', tier: 'base' },
    { tool: 'bash', tier: 'more' },
    { tool: 'grep', tier: 'more' },
  ])
  assert.deepEqual(rows.map((row) => [row.tool, row.tier]), [['bash', 'base'], ['grep', 'more']])
})

test('normaliseTable 把未知档位归到 more', () => {
  const rows = normaliseTable([{ tool: 'bash', tier: 'resident' }, { tool: 'grep' }])
  assert.deepEqual(rows.map((row) => row.tier), ['more', 'more'])
})

test('normaliseTable 只在禁用行上保留合法的 restoreTier', () => {
  const rows = normaliseTable([
    { tool: 'a', tier: 'disabled', restoreTier: 'base' },
    { tool: 'b', tier: 'disabled', restoreTier: 'disabled' },
    { tool: 'c', tier: 'more', restoreTier: 'base' },
  ])
  assert.equal(rows[0].restoreTier, 'base')
  assert.equal('restoreTier' in rows[1], false)
  assert.equal('restoreTier' in rows[2], false)
})

test('normaliseTable 裁掉名字两端空白，非字符串的描述归空', () => {
  const [row] = normaliseTable([{ tool: ' bash ', group: ' fs ', description: 1, groupDescription: null, tier: 'base' }])
  assert.deepEqual(row, { tool: 'bash', description: '', group: 'fs', groupDescription: '', tier: 'base' })
})

/* ------------------------------------------------------------- validateTable */

test('validateTable 拒绝非数组', () => {
  assert.deepEqual(validateTable(undefined), { ok: false, errors: ['table must be an array of rows'] })
  assert.deepEqual(validateTable({}), { ok: false, errors: ['table must be an array of rows'] })
})

test('validateTable 报非对象行与不合法的工具名', () => {
  const verdict = validateTable([null, { tool: 'bad name' }, { tool: 'bash', description: '', group: '', groupDescription: '', tier: 'base' }])
  assert.equal(verdict.ok, false)
  assert.ok(verdict.errors[0].startsWith('table[0] must be an object'))
  assert.match(verdict.errors[1], /table\[1\]\.tool must match/)
})

test('validateTable 报同一个工具出现两次', () => {
  const verdict = validateTable([
    { tool: 'bash', description: '', group: '', groupDescription: '', tier: 'base' },
    { tool: 'bash', description: '', group: '', groupDescription: '', tier: 'more' },
  ])
  assert.equal(verdict.ok, false)
  assert.ok(verdict.errors.some((error) => error.includes('appears twice')))
})

test('validateTable 报描述、组名、组描述不是字符串', () => {
  const verdict = validateTable([{ tool: 'bash', description: 1, group: 2, groupDescription: 3, tier: 'base' }])
  assert.equal(verdict.ok, false)
  for (const key of ['description', 'group', 'groupDescription']) {
    assert.ok(verdict.errors.some((error) => error.includes('.' + key + ' must be a string')), key)
  }
})

test('validateTable 报组名不合法（空串是允许的，只有非空才校验）', () => {
  const ok = validateTable([{ tool: 'bash', description: '', group: '', groupDescription: '', tier: 'base' }])
  assert.deepEqual(ok, { ok: true })
  const bad = validateTable([{ tool: 'bash', description: '', group: '文件 组', groupDescription: '', tier: 'base' }])
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((error) => error.includes('.group must be empty or a name of')))
})

test('validateTable 报档位非法', () => {
  const verdict = validateTable([{ tool: 'bash', description: '', group: '', groupDescription: '', tier: 'resident' }])
  assert.equal(verdict.ok, false)
  assert.ok(verdict.errors.some((error) => error.includes('.tier must be one of base/baseGroups/more/disabled')))
})

test('validateTable 报 restoreTier 值非法', () => {
  const verdict = validateTable([
    { tool: 'bash', description: '', group: '', groupDescription: '', tier: 'disabled', restoreTier: 'disabled' },
  ])
  assert.equal(verdict.ok, false)
  assert.ok(verdict.errors.some((error) => error.includes('.restoreTier must be one of base/baseGroups/more')))
})

test('validateTable 报 restoreTier 出现在非禁用行上', () => {
  const verdict = validateTable([
    { tool: 'bash', description: '', group: '', groupDescription: '', tier: 'base', restoreTier: 'more' },
  ])
  assert.equal(verdict.ok, false)
  assert.ok(verdict.errors.some((error) => error.includes('.restoreTier only exists while the row is disabled')))
})

test('validateTable 要求 baseGroups 与 more 的行带上组名', () => {
  for (const tier of ['baseGroups', 'more']) {
    const verdict = validateTable([{ tool: 'bash', description: '', group: '', groupDescription: '', tier }])
    assert.equal(verdict.ok, false, tier)
    assert.ok(verdict.errors.some((error) => error.includes('tier ' + tier + ' needs a group name')), tier)
  }
})

/* ------------------------------------------------------------------- rowsOf */

test('rowsOf 有 table 时直接用 table', () => {
  const table = makeRow({ tool: 'bash', tier: 'base' })
  assert.equal(rowsOf({ table: [table] })[0], table)
})

test('rowsOf 只有旧 tiers 时折叠成表', () => {
  assert.deepEqual(rowsOf({ tiers: { base: ['bash'] } }), [
    { tool: 'bash', description: '', group: '', groupDescription: '', tier: 'base' },
  ])
})

test('rowsOf 什么都没有时回空数组', () => {
  assert.deepEqual(rowsOf({}), [])
  assert.deepEqual(rowsOf(undefined), [])
})

/* --------------------------------------------------------- groupExists/groupRows */

const sheet = [
  makeRow({ tool: 'read', group: 'fs-tools', groupDescription: '文件', tier: 'baseGroups' }),
  makeRow({ tool: 'write', group: 'fs-tools', groupDescription: '文件', tier: 'baseGroups' }),
  makeRow({ tool: 'bash', group: '', tier: 'base' }),
  makeRow({ tool: 'fetch', group: 'net', tier: 'disabled', restoreTier: 'more' }),
]

test('groupExists 认组名，也认 slug 化后的写法', () => {
  assert.equal(groupExists(sheet, 'fs-tools'), true)
  assert.equal(groupExists(sheet, 'FS Tools'), true)
  assert.equal(groupExists(sheet, '  net '), true)
  assert.equal(groupExists(sheet, 'ghost'), false)
  assert.equal(groupExists(sheet, ''), false)
  assert.equal(groupExists(sheet, undefined), false)
})

test('groupRows 只回本组，无组名的行永远不算任何组', () => {
  assert.deepEqual(groupRows(sheet, 'fs-tools').map((row) => row.tool), ['read', 'write'])
  assert.deepEqual(groupRows(sheet, ''), [])
  assert.deepEqual(groupRows(sheet, 'ghost'), [])
})

/* ------------------------------------------------------------- withRowTier */

test('withRowTier 改档，未禁用时顺手丢掉 restoreTier', () => {
  const rows = [
    makeRow({ tool: 'a', tier: 'disabled' }),
    makeRow({ tool: 'a', tier: 'disabled', restoreTier: 'base' }),
  ]
  assert.equal(withRowTier([rows[0]], 'a', 'more')[0].tier, 'more')
  const restored = withRowTier([rows[1]], 'a', 'base')[0]
  assert.equal(restored.tier, 'base')
  assert.equal('restoreTier' in restored, false)
})

test('withRowTier 不改别的行，也不改入参', () => {
  const rows = [makeRow({ tool: 'a', group: 'g', tier: 'more' }), makeRow({ tool: 'b', tier: 'base' })]
  const next = withRowTier(rows, 'a', 'baseGroups')
  assert.equal(next[0].tier, 'baseGroups')
  assert.equal(next[1].tier, 'base')
  assert.equal(rows[0].tier, 'more')
})

test('withRowTier 拒绝非法档位', () => {
  assert.throws(() => withRowTier(sheet, 'bash', 'resident'), /tier must be one of base\/baseGroups\/more\/disabled/)
})

/* -------------------------------------------------------- groupsFromTable ids */

test('groupsFromTable：中文组名用组名本身当 id', () => {
  const groups = groupsFromTable([
    makeRow({ tool: 'read', group: '文件', tier: 'baseGroups' }),
    makeRow({ tool: 'grep', group: '搜索', tier: 'more' }),
    makeRow({ tool: 'bash', group: 'fs', tier: 'more' }),
    makeRow({ tool: 'edit', group: 'Fs!', tier: 'more' }),
  ])
  assert.deepEqual(groups.map((group) => group.id), ['文件', '搜索', 'fs', 'fs-2'])
})

/* ----------------------------------------------------------- groupsFromTable */

test('groupsFromTable 把同组行折成一个组，id 用 slug', () => {
  const groups = groupsFromTable([
    makeRow({ tool: 'read', group: 'fs-tools', groupDescription: '文件', tier: 'baseGroups' }),
    makeRow({ tool: 'grep', group: 'fs-tools', groupDescription: '文件', tier: 'more' }),
  ])
  assert.deepEqual(groups, [
    {
      id: 'fs-tools',
      name: 'fs-tools',
      label: 'fs-tools',
      description: '文件',
      members: ['read', 'grep'],
      kind: 'table',
    },
  ])
})

test('groupsFromTable 跳过无组行；名字不同就是两个组，slug 撞了也给不同的 id', () => {
  const groups = groupsFromTable([
    makeRow({ tool: 'bash', group: '', tier: 'base' }),
    makeRow({ tool: 'read', group: 'FS Tools', groupDescription: '第一行', tier: 'baseGroups' }),
    makeRow({ tool: 'grep', group: 'fs-tools', groupDescription: '第二行', tier: 'more' }),
  ])
  assert.equal(groups.length, 2)
  assert.equal(groups[0].id, 'fs-tools')
  assert.equal(groups[0].name, 'FS Tools')
  assert.equal(groups[0].description, '第一行')
  assert.deepEqual(groups[0].members, ['read'])
  assert.equal(groups[1].id, 'fs-tools-2', 'slug 撞车时第二个组必须换一个 id，否则开一个会开两个')
  assert.deepEqual(groups[1].members, ['grep'])
})

test('groupsFromTable 对空表回空数组', () => {
  assert.deepEqual(groupsFromTable([]), [])
})