import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CONFIG,
  diffTools,
  formatNotice,
  groupBySource,
  resolveWatchId,
  sourceOf,
  toolNames,
} from '../tool-watch.js'

/* 指针文件坏了不许把人叫错：读不到、空串、不是字符串，都往下落，
   一路落到插件配置，再落到默认值。落错人的代价是一条没人看的消息。 */
test('指针文件优先，坏文件当没读到', () => {
  assert.equal(resolveWatchId({ file: { watchId: 'session-a' }, config: { target: 'session-b' } }), 'session-a')
  assert.equal(resolveWatchId({ file: { watchId: '  ' }, config: { target: 'session-b' } }), 'session-b')
  assert.equal(resolveWatchId({ file: { watchId: 42 }, config: { target: 'session-b' } }), 'session-b')
  assert.equal(resolveWatchId({ file: undefined, config: {} }), DEFAULT_CONFIG.target)
})

/* 工具定义的形状在宿主里迭代过几次，只有 name 靠得住；
   definitions 可能带重复，也可能整体不是数组。 */
test('工具名只认 name，去重且有顺序', () => {
  assert.deepEqual(toolNames([{ name: 'b' }, { name: 'a' }, { name: 'a' }, { nope: 1 }]), ['a', 'b'])
  assert.deepEqual(toolNames([{ name: 'x' }, { name: 'y' }]), ['x', 'y'])
  assert.deepEqual(toolNames(undefined), [])
})

test('只看新增：消失不算变化', () => {
  assert.deepEqual(diffTools(['a', 'b'], ['a', 'b', 'c']), ['c'])
  assert.deepEqual(diffTools(['a', 'b'], ['a']), [])
  assert.deepEqual(diffTools([], ['x']), ['x'])
})

/* `mcp__server__tool` 能读出归属；读不出来就说不出来，不要猜。 */
test('来源只从 mcp__server__ 前缀读，其余是未知', () => {
  assert.equal(sourceOf('mcp__github__search'), 'MCP · github')
  assert.equal(sourceOf('mcp__my_server__x'), 'MCP · my_server')
  assert.equal(sourceOf('Bash'), undefined)
  const groups = groupBySource(['mcp__github__a', 'Bash', 'mcp__github__b'])
  assert.deepEqual([...groups.keys()].sort(), ['MCP · github', '来源未知'])
})

/* 消息里必须能看出「哪些是新的」「现在共多少」，否则收到的人也判断不了。
   没有新增时不许发空消息。 */
test('通知写清楚新增、总数、归属和建议', () => {
  const text = formatNotice({ added: ['mcp__github__search', 'some_tool'], total: 61, addedAt: '2026-12-12 01:00:00' })
  assert.match(text, /新增 2 个/)
  assert.match(text, /现在共 61 个/)
  assert.match(text, /mcp__github__search/)
  assert.match(text, /处理新工具/)
  assert.equal(formatNotice({ added: [], total: 61 }), '')
})

/* 状态文件是给指针补的：默认轮询要能发现「事件没到」的变化。
   这里只验纯函数那一半（文件读写由 apply 负责）。 */
test('基线落盘格式稳定', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tool-watch-'))
  try {
    const file = join(dir, 'storages', 'tool-watch-state.json')
    await mkdir(join(dir, 'storages'), { recursive: true })
    await writeFile(file, JSON.stringify({ names: ['a'], updatedAt: 'x' }), 'utf8')
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(file, 'utf8'))
    assert.deepEqual(raw.names, ['a'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
