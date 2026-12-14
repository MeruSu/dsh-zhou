import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CONFIG,
  apply,
  diffTools,
  formatNotice,
  groupBySource,
  partitionNew,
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

/* 2026-12-12 实测出来的假警报：开机两秒后 merumem 的 20 个 MCP 工具才连上，
   被当成「新装了 20 个工具」通知了一遍。MCP server 是异步连的，预热窗内冒出来
   的那批应当吸收进基线；窗口之外的、以及任何非 MCP 的新工具照常报。 */
test('预热窗内只吸收 MCP 工具，非 MCP 照报', () => {
  const added = ['mcp__merumem__recall', 'jo_recall']
  const warm = partitionNew({ added, now: 1_000, startedAt: 0, warmupMs: 120_000 })
  assert.deepEqual(warm.absorb, ['mcp__merumem__recall'])
  assert.deepEqual(warm.report, ['jo_recall'])

  const cool = partitionNew({ added, now: 200_000, startedAt: 0, warmupMs: 120_000 })
  assert.deepEqual(cool.absorb, [])
  assert.deepEqual(cool.report, added)

  // 只有 MCP 时，预热内一条都不报，收尾干净
  const onlyMcp = partitionNew({ added: ['mcp__a__b'], now: 10, startedAt: 0 })
  assert.deepEqual(onlyMcp.report, [])
  assert.deepEqual(onlyMcp.absorb, ['mcp__a__b'])
})

/* 2026-12-14：读者搬到 lib/chief/tool-registry.js（0.3.0-rc.2 删了 definitions()，
   只认 getAll()）。观察器的判断全跟着适配器走，这里验两件事：
   两种宿主都量得到工具表；读不到的那一轮必须**什么都不写**——空基线会把下一轮
   真实读到的整张表都变成「新装的」。 */
const hostWith = (read) => {
  const notices = []
  const disposers = []
  const ctx = {
    get: (key) => {
      if (key === 'tools') return read()
      if (key === 'sessionController') {
        return {
          resolveAgent: async (to) => ({
            agent: { followup: (message) => { notices.push({ to, text: message.content[0].text }) } },
          }),
        }
      }
      return undefined
    },
    logger: { info() {}, warn() {} },
    on() {},
    effect: (callback) => { disposers.push(callback()) },
  }
  return { ctx, notices, dispose: () => { for (const fn of disposers) fn() } }
}

const settleHome = async () => { for (let i = 0; i < 3; i += 1) await new Promise((done) => setImmediate(done)) }

test('读不到工具表时不写基线，getAll 与 definitions 两种宿主都量得到', async () => {
  const { stat } = await import('node:fs/promises')
  const homes = []
  const before = process.env.DSH_HOME
  const tempHome = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tool-watch-host-'))
    homes.push(dir)
    return dir
  }
  const stateFile = (home) => join(home, 'storages', 'tool-watch-state.json')
  const exists = async (file) => {
    try { await stat(file); return true } catch { return false }
  }
  try {
    // ① 谁都读不到：不写基线、不落盘、不喊人
    const home = await tempHome()
    process.env.DSH_HOME = home
    let service
    const first = hostWith(() => service)
    const watcher = apply(first.ctx, { settleMs: 60_000, pollMinutes: 60 })
    await settleHome()
    await watcher.check()
    assert.equal(watcher.baseline, undefined)
    assert.equal(first.notices.length, 0)
    assert.equal(await exists(stateFile(home)), false)

    // ② 换成只有 getAll 的宿主：这一次是基线，仍然不报
    service = { getAll: () => [{ name: 'b' }, { name: 'a' }] }
    await watcher.check()
    assert.deepEqual(watcher.baseline, ['a', 'b'])
    assert.equal(first.notices.length, 0)

    // ③ 真的多了一个才报，报的是名字
    service = { getAll: () => [{ name: 'a' }, { name: 'b' }, { name: 'c' }] }
    await watcher.check()
    assert.equal(first.notices.length, 1)
    assert.match(first.notices[0].text, /新增 1 个/)
    assert.match(first.notices[0].text, /c/)
    assert.deepEqual(watcher.baseline, ['a', 'b', 'c'])

    // ④ 又读不到了：基线原样留着，不再喊
    service = {}
    await watcher.check()
    assert.deepEqual(watcher.baseline, ['a', 'b', 'c'])
    assert.equal(first.notices.length, 1)

    // ⑤ 只有 definitions 的老宿主同样量得到，name / toolName 都认
    const oldHome = await tempHome()
    process.env.DSH_HOME = oldHome
    service = { definitions: () => [{ name: 'x' }, { toolName: 'y' }] }
    const second = hostWith(() => service)
    const legacy = apply(second.ctx, { settleMs: 60_000, pollMinutes: 60 })
    await settleHome()
    await legacy.check()
    assert.deepEqual(legacy.baseline, ['x', 'y'])
    assert.equal(second.notices.length, 0)
    assert.equal(await exists(stateFile(oldHome)), true)

    // ⑥ 读者给了个不是列表的东西：算读不到，不写空基线
    const thirdHome = await tempHome()
    process.env.DSH_HOME = thirdHome
    const third = hostWith(() => ({ getAll: () => null }))
    const broken = apply(third.ctx, { settleMs: 60_000, pollMinutes: 60 })
    await settleHome()
    await broken.check()
    assert.equal(broken.baseline, undefined)
    assert.equal(third.notices.length, 0)

    first.dispose()
    second.dispose()
    third.dispose()
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    for (const dir of homes) await rm(dir, { recursive: true, force: true })
  }
})
