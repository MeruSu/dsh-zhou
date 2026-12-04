/**
 * 2026-11-29 (lead 1d27105c23e5, P2): `mps_find` used to answer "全文索引不可用"
 * without saying why, which leaves the caller unable to tell a Host that has no
 * `sessionQuery` from one whose index threw. Three things are asserted:
 *
 *   1. `core.find()` reports the reason (`searchNote`) for all three causes.
 *   2. The published schema carries `searchNote` as an optional string.
 *   3. The render path prints it, so a reader of the tool result sees the cause.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerTools } from '../../lib/chief/tools.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const coreSource = readFileSync(join(root, 'lib', 'chief', 'core.js'), 'utf8')
const toolsSource = readFileSync(join(root, 'lib', 'chief', 'tools.js'), 'utf8')
let passed = 0
const ok = (label) => { passed += 1; process.stdout.write(`  ok ${label}\n`) }

// --- 1. every cause has a reason ---------------------------------------------
assert.ok(
  coreSource.includes('this Host exposes no `sessionQuery` service'),
  '缺少 sessionQuery 服务时必须有明确原因',
)
assert.ok(
  coreSource.includes("has no `searchSessions()`"),
  'sessionQuery 没有 searchSessions() 时必须与「服务缺失」区分开',
)
assert.ok(coreSource.includes('content search failed: '), '检索抛错时必须带上错误原文')
assert.ok(coreSource.includes('searchNote:'), 'find 的返回必须带 searchNote')
ok('三种不可用原因各自有明确说明')

// --- 2. schema + render -------------------------------------------------------
const regs = []
const ctx = {
  tools: { register(definition) { regs.push(definition); return () => {} } },
  get() { return undefined },
  logger: { info() {}, warn() {} },
}
registerTools(ctx, { home: '/tmp/x', clock: () => 1, async listSessions() { return { entries: [] } } })
const find = regs.find((definition) => definition.name === 'mps_find')
assert.ok(find !== undefined, 'mps_find 必须注册')
const properties = find.output.schema.properties ?? {}
assert.equal(properties.searchNote?.type, 'string', 'schema 必须有 searchNote: string')
ok('schema 带 searchNote')

const rendered = find.output.render({}, {
  query: 'q',
  indexed: false,
  searched: 6,
  returned: 1,
  ambiguous: true,
  candidates: [{ sessionId: 's1', title: 't', cwd: 'C:/x', busy: false, live: true, sameWorkspace: false, hasThread: false, why: '最近活跃' }],
  nextStep: '问用户。',
  note: '全文索引不可用，候选按标题排序。',
  searchNote: '全文索引不可用：this Host exposures no `sessionQuery` service',
}).map((block) => block.text).join('\n')
assert.ok(rendered.includes('searchNote') || rendered.includes('全文索引不可用：'), 'render 必须把原因印出来')
assert.ok(rendered.includes('sessionQuery'), 'render 必须带上具体原因文本')
ok('render 打印不可用原因')

// --- 3. the reason is absent when the index worked ---------------------------
assert.ok(
  toolsSource.includes("if (value.searchNote !== undefined) lines.push(value.searchNote);"),
  'searchNote 缺失时不许印空行',
)
ok('可用时不印多余的降级说明')

process.stdout.write(`find-degradation.test: 全部断言通过(${passed} 条)\n`)
