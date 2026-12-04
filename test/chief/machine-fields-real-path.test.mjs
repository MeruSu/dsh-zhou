/**
 * 2026-11-29 (lead 1d27105c23e5): the render path must be exercised, not just
 * `projectFields()`.
 *
 * The 1.2.0 rename left `MACHINE_FIELD_KEYS` building the OLD tool names from
 * fragments (`['set','preset'].join('_')`). `projectFields('mps_set_preset')`
 * passed in the unit test while the real path — `render` → `fieldsOf('preset')`
 * — threw `unknown tool "set_preset"` on the Host. This file calls each tool's
 * own `render`, so that class of bug turns red here.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MACHINE_FIELDS } from '../../lib/chief/machine-fields.js'
import { registerTools } from '../../lib/chief/tools.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const toolsSource = readFileSync(join(root, 'lib', 'chief', 'tools.js'), 'utf8')
let passed = 0
const ok = (label) => { passed += 1; process.stdout.write(`  ok ${label}\n`) }

/** A ctx that collects every registered tool definition. */
function makeCtx() {
  const regs = []
  const ctx = {
    tools: {
      register(definition) {
        regs.push(definition)
        return () => {}
      },
    },
    get() { return undefined },
    logger: { info() {}, warn() {} },
  }
  return { ctx, regs }
}

/** The smallest core that lets `registerTools` mount. */
const core = {
  home: '/tmp/does-not-exist',
  clock: () => Date.now(),
  async listSessions() { return { entries: [], total: 0, note: '' } },
  async sessionUsage() { return undefined },
}

const { ctx, regs } = makeCtx()
registerTools(ctx, core)
const byName = new Map(regs.map((definition) => [definition.name, definition]))

// --- 1. the real render path -------------------------------------------------
const SAMPLES = {
  mps_set_preset: {
    ok: true,
    code: 'E_PRESET_WRITTEN',
    sessionId: 'session-abc',
    title: 'target',
    from: 'standard',
    to: 'clerk',
    channel: 'file',
    applied: true,
    dryRun: false,
    noChange: false,
    effective: 'next-open',
    liveNow: null,
    recordChanged: true,
    seqBefore: 20,
    seqAfter: 21,
    backupPath: 'C:/backup/x',
    message: '散文',
    note: '散文',
  },
  mps_remove: {
    ok: true,
    code: 'E_RM_PLANNED',
    subagentId: 'session-child',
    parentSessionId: 'session-parent',
    dryRun: true,
    alreadyRemoved: false,
    removedFrames: 0,
    backupPath: 'C:/backup/y',
    steps: ['plan'],
    message: '散文',
    note: '散文',
  },
}

for (const [name, sample] of Object.entries(SAMPLES)) {
  const definition = byName.get(name)
  assert.ok(definition !== undefined, `${name} 必须注册`)
  const render = definition.output.render
  const blocks = render({}, sample)
  assert.ok(Array.isArray(blocks) && blocks.length > 0, `${name}: render 必须返回内容块`)
  const text = blocks.map((block) => block.text ?? '').join('\n')
  const line = text.split('\n').find((row) => row.trim().startsWith('{'))
  assert.ok(line !== undefined, `${name}: 必须有一行机器字段 JSON`)
  const parsed = JSON.parse(line)
  for (const key of MACHINE_FIELDS[name]) {
    assert.ok(key in parsed, `${name}: 真实 render 路径必须带出 ${key}`)
  }
  assert.equal(parsed.message, '散文', `${name}: 散文必须留在 message`)
  ok(`${name}: render → fieldsOf 真实路径带出 ${MACHINE_FIELDS[name].length} 个字段`)
}

// --- 2. the key table is literal, never rebuilt from fragments ----------------
const keyBlock = toolsSource.slice(
  toolsSource.indexOf('MACHINE_FIELD_KEYS'),
  toolsSource.indexOf('const fieldsOf'),
)
assert.ok(!keyBlock.includes('.join('), 'MACHINE_FIELD_KEYS 不许再用 join 拼名字（那正是 1.2.0 的事故）')
assert.ok(keyBlock.includes("preset: 'mps_set_preset'"), 'preset 的键必须直接写成 mps_set_preset')
assert.ok(keyBlock.includes("remove: 'mps_remove'"), 'remove 的键必须直接写成 mps_remove')
ok('MACHINE_FIELD_KEYS 用字面量，不用 join 拼旧名')

// --- 3. failures keep their note ---------------------------------------------
for (const name of ['mps_set_preset', 'mps_remove']) {
  const definition = byName.get(name)
  const blocks = definition.output.render({}, { ok: false, code: 'E_X', message: 'boom', note: '一句话' })
  const text = blocks.map((block) => block.text ?? '').join('\n')
  assert.ok(text.includes('boom') || text.includes('一句话'), `${name}: 失败路径必须仍然可读`)
  ok(`${name}: 失败路径 render 不抛错`)
}

process.stdout.write(`machine-fields-real-path.test: 全部断言通过(${passed} 条)\n`)
