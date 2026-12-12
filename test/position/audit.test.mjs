import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  SAMPLE_THRESHOLD,
  MORE_MAX_SHARE,
  BASE_MIN_SHARE,
  AUDIT_EXCLUDED,
  shareOf,
  auditStats,
  auditChange,
} from '../../lib/position/audit.js'

/** Build a stats row from a per-tool count map. */
function statsOf(counts) {
  const tools = Object.entries(counts).map(([tool, count]) => ({ tool, count }))
  const total = tools.reduce((sum, entry) => sum + entry.count, 0)
  return { total, tools }
}

const move = (tool, to, from = 'demand') => ({ tool, from, to })
const changeOf = (...moves) => ({ position: 'p1', moves })

test('the thresholds and exclusions are the documented ones', () => {
  assert.equal(SAMPLE_THRESHOLD, 1000)
  assert.equal(MORE_MAX_SHARE, 0.01)
  assert.equal(BASE_MIN_SHARE, 0.03)
  assert.deepEqual(AUDIT_EXCLUDED, ['mps_pos_list', 'mps_tool_status', 'mps_tool_root', 'mps_tool_stats'])
})

test('shareOf is the raw ratio and 0 without a record', () => {
  const stats = { total: 200, tools: [{ tool: 'bash', count: 50 }] }
  assert.equal(shareOf('bash', stats), 0.25)
  assert.equal(shareOf('grep', stats), 0)
  assert.equal(shareOf('bash', { total: 0, tools: [{ tool: 'bash', count: 5 }] }), 0)
  assert.equal(shareOf('bash', {}), 0)
})

test('auditStats keeps only the requested position', () => {
  const runs = [
    { position: 'p1', tool: 'bash', count: 30 },
    { position: 'p2', tool: 'bash', count: 900 },
    { position: 'p1', tool: 'grep', count: 7 },
  ]
  assert.deepEqual(auditStats(runs, 'p1'), {
    total: 37,
    tools: [{ tool: 'bash', count: 30 }, { tool: 'grep', count: 7 }],
  })
  assert.deepEqual(auditStats(runs, 'p2'), { total: 900, tools: [{ tool: 'bash', count: 900 }] })
  assert.deepEqual(auditStats(runs, 'missing'), { total: 0, tools: [] })
})

test('auditStats leaves the bookkeeping tools out of both numerator and denominator', () => {
  const runs = [
    { position: 'p1', tool: 'bash', count: 100 },
    { position: 'p1', tool: 'mps_tool_status', count: 900 },
    { position: 'p1', tool: 'mps_tool_root', count: 400 },
  ]
  const stats = auditStats(runs, 'p1')
  assert.deepEqual(stats, { total: 100, tools: [{ tool: 'bash', count: 100 }] })
  // The excluded rows cannot inflate the denominator either: bash is all of it.
  assert.equal(shareOf('bash', stats), 1)
})

test('auditStats sums repeated rows and sorts by count descending, ties by name', () => {
  const runs = [
    { position: 'p1', tool: 'zsh', count: 5 },
    { position: 'p1', tool: 'bash', count: 5 },
    { position: 'p1', tool: 'bash', count: 10 },
    { position: 'p1', tool: 'read', count: 40 },
  ]
  assert.deepEqual(auditStats(runs, 'p1'), {
    total: 60,
    tools: [
      { tool: 'read', count: 40 },
      { tool: 'bash', count: 15 },
      { tool: 'zsh', count: 5 },
    ],
  })
})

test('auditStats survives an empty or junk input', () => {
  assert.deepEqual(auditStats([], 'p1'), { total: 0, tools: [] })
  assert.deepEqual(auditStats(undefined, 'p1'), { total: 0, tools: [] })
  assert.deepEqual(auditStats([null, {}, { position: 'p1', tool: '  ', count: 3 }], 'p1'), { total: 0, tools: [] })
  assert.deepEqual(auditStats([{ position: 'p1', tool: 'bash', count: -4 }], 'p1'), { total: 0, tools: [] })
  assert.deepEqual(auditStats([{ position: 'p1', tool: 'bash', count: 3 }], ''), { total: 0, tools: [] })
})

test('a thin sample blocks nothing and warns', () => {
  const stats = statsOf({ bash: 800, grep: 50, read: 149 })
  const out = auditChange(changeOf(move('bash', 'more'), move('grep', 'disabled')), stats)
  assert.equal(out.sample, 999)
  assert.equal(out.ok, true)
  assert.equal(out.note, '样本不足，仅供参考')
  assert.deepEqual(out.blocked, [])
  assert.deepEqual(out.forced, [])
  assert.deepEqual(out.warnings, ['样本不足，仅供参考'])
  assert.equal(out.summary, '样本 999 次，样本不足，仅供参考')
})

test('exactly SAMPLE_THRESHOLD - 1 calls is still too thin', () => {
  const stats = { total: 999, tools: [{ tool: 'bash', count: 900 }] }
  const out = auditChange(changeOf(move('bash', 'more')), stats)
  assert.equal(out.ok, true)
  assert.deepEqual(out.warnings, ['样本不足，仅供参考'])
})

test('a tool above 1% may not be put in more', () => {
  const stats = { total: 1000, tools: [{ tool: 'bash', count: 21 }, { tool: 'read', count: 979 }] }
  const out = auditChange(changeOf(move('bash', 'more')), stats)
  assert.equal(out.ok, false)
  assert.equal(out.note, null)
  assert.deepEqual(out.warnings, [])
  assert.deepEqual(out.blocked, [{ tool: 'bash', reason: 'more-blocked', pct: 2.1, count: 21 }])
  assert.deepEqual(out.forced, [])
  assert.equal(out.summary, '样本 1000 次：bash 占 2.1%，不能放 more')
})

test('exactly 1% is not a violation (the rule is strictly greater)', () => {
  const stats = { total: 1000, tools: [{ tool: 'bash', count: 10 }, { tool: 'read', count: 990 }] }
  const out = auditChange(changeOf(move('bash', 'more')), stats)
  assert.equal(out.ok, true)
  assert.equal(out.note, null)
  assert.deepEqual(out.blocked, [])
  assert.equal(out.summary, '样本 1000 次，本次改动无违规')
})

test('a tool at or above 3% must be base, and exactly 3% counts', () => {
  const stats = { total: 1000, tools: [{ tool: 'bash', count: 30 }, { tool: 'read', count: 970 }] }
  const out = auditChange(changeOf(move('bash', 'demand')), stats)
  assert.equal(out.ok, false)
  assert.deepEqual(out.blocked, [{ tool: 'bash', reason: 'must-base', pct: 3, count: 30 }])
  assert.deepEqual(out.forced, [{ tool: 'bash', to: 'base' }])
  assert.equal(out.summary, '样本 1000 次：bash 占 3%，必须常驻')
})

test('a 5% tool put in demand is a must-base violation, not a more one', () => {
  const stats = { total: 2000, tools: [{ tool: 'bash', count: 100 }, { tool: 'read', count: 1900 }] }
  const out = auditChange(changeOf(move('bash', 'demand'), move('bash', 'more')), stats)
  // The same tool twice collapses to the last move: more, still must-base.
  assert.equal(out.ok, false)
  assert.equal(out.blocked.length, 1)
  assert.deepEqual(out.blocked, [{ tool: 'bash', reason: 'must-base', pct: 5, count: 100 }])
  assert.deepEqual(out.forced, [{ tool: 'bash', to: 'base' }])
})

test('a tool above 3% is reported once, never twice as more-blocked too', () => {
  const stats = { total: 1000, tools: [{ tool: 'bash', count: 40 }, { tool: 'read', count: 960 }] }
  const out = auditChange(changeOf(move('bash', 'more')), stats)
  assert.equal(out.ok, false)
  assert.equal(out.blocked.length, 1)
  assert.equal(out.blocked[0].reason, 'must-base')
  assert.equal(out.blocked.some((entry) => entry.reason === 'more-blocked'), false)
})

test('already-base is compliant for a hot tool and gets no suggestion', () => {
  const stats = { total: 1200, tools: [{ tool: 'bash', count: 400 }] }
  const out = auditChange(changeOf(move('bash', 'base', 'demand')), stats)
  assert.equal(out.ok, true)
  assert.deepEqual(out.blocked, [])
  assert.deepEqual(out.forced, [])
  assert.equal(out.summary, '样本 1200 次，本次改动无违规')
})

test('a tool with no statistics has share 0 and nothing blocks it', () => {
  const stats = { total: 5000, tools: [{ tool: 'bash', count: 4000 }] }
  const out = auditChange(changeOf(move('nothing', 'more')), stats)
  assert.equal(shareOf('nothing', stats), 0)
  assert.equal(out.ok, true)
  assert.deepEqual(out.blocked, [])
})

test('an empty move list is not a violation', () => {
  const stats = { total: 3000, tools: [{ tool: 'bash', count: 30 }] }
  const out = auditChange(changeOf(), stats)
  assert.equal(out.ok, true)
  assert.deepEqual(out.blocked, [])
  assert.deepEqual(out.warnings, [])
  assert.equal(out.summary, '样本 3000 次，本次改动无违规')
})

test('the summary names every offending tool in move order', () => {
  const stats = statsOf({ bash: 1200, grep: 21, read: 400, write: 28 })
  const out = auditChange(changeOf(move('bash', 'demand'), move('grep', 'more')), stats)
  assert.equal(out.ok, false)
  assert.equal(out.sample, 1649)
  assert.equal(out.blocked.length, 2)
  assert.deepEqual(out.blocked.map((entry) => entry.reason), ['must-base', 'more-blocked'])
  assert.deepEqual(out.blocked.map((entry) => entry.pct), [72.77, 1.27])
  assert.equal(out.summary, '样本 1649 次：bash 占 72.77%，必须常驻；grep 占 1.27%，不能放 more')
})

test('the sample is exactly the position total, not the sum of the tools touched', () => {
  const stats = { total: 1000, tools: [{ tool: 'bash', count: 100 }] }
  const out = auditChange(changeOf(move('bash', 'more')), stats)
  assert.equal(out.sample, 1000)
  assert.deepEqual(out.blocked, [{ tool: 'bash', reason: 'must-base', pct: 10, count: 100 }])
})

test('percent is rounded to 2 decimals in the output but compared unrounded', () => {
  const stats = { total: 3000, tools: [{ tool: 'bash', count: 31 }] }
  const out = auditChange(changeOf(move('bash', 'more')), stats)
  assert.equal(out.ok, false)
  assert.equal(out.blocked[0].pct, 1.03)
})

test('the pre-0.2 call shape (a bare moves array) still works', () => {
  const stats = { total: 1000, tools: [{ tool: 'bash', count: 40 }] }
  const out = auditChange([move('bash', 'more')], stats)
  assert.equal(out.ok, false)
  assert.equal(out.blocked[0].reason, 'must-base')
})

test('bad shapes never throw: missing stats, null moves, junk entries', () => {
  assert.equal(auditChange(undefined, undefined).ok, true)
  assert.equal(auditChange([null, {}, { tool: '  ', to: 'more' }], null).summary, '样本 0 次，样本不足，仅供参考')
  const out = auditChange(changeOf({ tool: 'bash', to: 'more' }), { total: 'many', tools: 'nope' })
  assert.equal(out.sample, 0)
  assert.equal(out.note, '样本不足，仅供参考')
})

test('while the history is being backfilled the audit lets everything through and says why', () => {
  const stats = statsOf({ bash: 30, web: 10 }, 40)
  const change = changeOf({ tool: 'bash', to: 'disabled' })
  const out = auditChange(change, stats, { backfilling: true, startedAt: '2026-12-12T00:00:00.000Z' })
  assert.equal(out.ok, true)
  assert.equal(out.backfilling, true)
  assert.equal(out.blocked.length, 0)
  assert.equal(out.forced.length, 0)
  assert.match(out.summary, /统计正在回填（自 2026-12-12T00:00:00\.000Z）/)
  assert.match(out.summary, /回填完成后再按 1%\/3% 判/)
  assert.ok(out.warnings.some((line) => line.includes('回填')))
})

test('a backfill gate that is off changes nothing', () => {
  const stats = statsOf({ bash: 600, web: 1400 })
  const out = auditChange(changeOf({ tool: 'bash', to: 'disabled' }), stats, { backfilling: false })
  assert.equal(out.ok, false)
  assert.equal(out.blocked[0].reason, 'must-base')
})
