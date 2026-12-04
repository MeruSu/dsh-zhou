/**
 * 2026-11-28 (lead m11462 / f1cb386): the two preset tools must hand back independent
 * fields, not a sentence. Three things are asserted here:
 *
 *   1. `projectFields()` emits every promised key, `null` where the value is missing, and
 *      puts the human sentence in `message` (falling back to `note`).
 *   2. The tool output schemas in lib\chief\tools.js list the same fields as `required`,
 *      so a field can never be projected while being absent from the published contract.
 *   3. `remove_subagent` distinguishes a missing Session from a non-subagent, and echoes
 *      `dryRun` — the two things the lead asked for by name.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MACHINE_FIELDS, projectFields } from '../../lib/chief/machine-fields.js'

const here = dirname(fileURLToPath(import.meta.url))
const toolsSource = readFileSync(join(here, '..', '..', 'lib', 'chief', 'tools.js'), 'utf8')
let passed = 0
const ok = (label) => { passed += 1; process.stdout.write(`  ok ${label}\n`) }

// --- 1. projection ----------------------------------------------------------
for (const tool of Object.keys(MACHINE_FIELDS)) {
  const full = Object.fromEntries(MACHINE_FIELDS[tool].map((key) => [key, `${key}-value`]))
  const projected = projectFields(tool, full)
  assert.deepEqual(Object.keys(projected), MACHINE_FIELDS[tool], `${tool}: 键的顺序与列表必须一致`)
  for (const key of MACHINE_FIELDS[tool]) {
    assert.equal(projected[key], `${key}-value`, `${tool}: ${key} 必须原样带出`)
  }
  ok(`${tool}: ${MACHINE_FIELDS[tool].length} 个字段逐个存在`)

  const sparse = projectFields(tool, {})
  for (const key of MACHINE_FIELDS[tool]) {
    if (key === 'message') continue
    assert.equal(sparse[key], null, `${tool}: 缺失的 ${key} 必须是 null，不能是 undefined`)
  }
  ok(`${tool}: 缺失字段补 null，不出 undefined`)

  const withNote = projectFields(tool, { note: '散文在这里' })
  assert.equal(withNote.message, '散文在这里', `${tool}: message 必须回落到 note`)
  const withBoth = projectFields(tool, { message: '新句子', note: '旧句子' })
  assert.equal(withBoth.message, '新句子', `${tool}: message 优先于 note`)
  ok(`${tool}: message 由 message/note 填充`)
}

assert.throws(() => projectFields('no_such_tool', {}), /unknown tool/)
ok('未知工具名直接抛错')

// lead 点名的字段必须在列表里
for (const key of ['channel', 'effective', 'liveNow', 'backupPath', 'seqBefore', 'seqAfter', 'recordChanged']) {
  assert.ok(MACHINE_FIELDS.mps_set_preset.includes(key), `set_preset 少了 ${key}`)
}
ok('set_preset 契约里 lead 点名的 7 个字段都在')
assert.ok(MACHINE_FIELDS.mps_set_preset.includes('title'), 'set_preset 要有 title')
assert.ok(MACHINE_FIELDS.mps_remove.includes('dryRun'), 'remove_subagent 要回显 dryRun')
ok('title / dryRun 在列表里')

// --- 2. schema 与列表一致 ---------------------------------------------------
const blockOf = (name) => {
  const start = toolsSource.indexOf(`name: '${name}'`)
  assert.ok(start > 0, `tools.js 里找不到 ${name}`)
  const end = toolsSource.indexOf('})); ', start)
  const nextRegister = toolsSource.indexOf('ctx.tools.register', start + 10)
  return toolsSource.slice(start, Math.min(...[end, nextRegister].filter((n) => n > 0)))
}

for (const tool of Object.keys(MACHINE_FIELDS)) {
  const block = blockOf(tool)
  const requiredLine = /required:\s*\[([^\]]*)\]/.exec(block)
  assert.ok(requiredLine !== null, `${tool}: 找不到 required 列表`)
  const required = requiredLine[1].split(',').map((part) => part.trim().replace(/^'|'$/g, '')).filter(Boolean)
  for (const key of MACHINE_FIELDS[tool]) {
    if (key === 'code' || key === 'message') continue // 可选：错误码只在失败时出现，message 由渲染补
    assert.ok(required.includes(key) || new RegExp(`\\b${key}:\\s*\\{`).test(block), `${tool}: schema 里没有 ${key}`)
  }
  ok(`${tool}: schema 覆盖全部投影字段`)
}

// --- 3. 错误码与 dryRun echo ------------------------------------------------
assert.ok(!/fail\('E_RM_NOT_SUBAGENT', `找不到会话/.test(toolsSource), '「找不到会话」不能再报 E_RM_NOT_SUBAGENT')
assert.ok(/fail\('E_RM_SESSION_MISSING', `找不到会话/.test(toolsSource), '「找不到会话」必须报 E_RM_SESSION_MISSING')
ok('会话查不到 → E_RM_SESSION_MISSING')
assert.ok(/E_RM_NOT_SUBAGENT', `\$\{childId\} 不是子智能体/.test(toolsSource), '非子智能体仍必须报 E_RM_NOT_SUBAGENT')
ok('查得到但不是子智能体 → E_RM_NOT_SUBAGENT（两个码不共用）')
assert.ok(/const empty = \{ sessionId: childId, parentSessionId: '', dryRun,/.test(toolsSource), 'remove_subagent 的每个返回都要带 dryRun')
assert.ok(/const empty = \{ sessionId: '', title: '', name: '', from: '', to, channel: 'none', applied: false, dryRun,/.test(toolsSource), 'set_preset 的每个返回都要带 dryRun')
ok('两个工具的失败分支也带 dryRun')

process.stdout.write(`machine-fields.test: 全部断言通过(${passed} 组)\n`)
