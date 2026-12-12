/**
 * `lib/stats.js` — the tool-call statistics table.
 *
 * Run directly: `node test/stats.test.mjs` (the sandbox refuses `node --test`,
 * which spawns a child process: `spawn EPERM`).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  USAGE_WINDOW_DAYS,
  dayKey,
  recordCalls,
  readDay,
  queryStats,
  backfill,
  pruneOlderThan,
  BACKFILL_FILE,
  readBackfillState,
  writeBackfillState,
  runBackfill,
} from '../../lib/position/stats.js'

/* ------------------------------------------------------------------ helpers */

function withDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-position-stats-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const NOW = new Date(2026, 11, 12, 9, 30) // 2026-12-12 local

const row = (over = {}) => ({
  session: 's-1',
  position: 'winter-minister',
  tool: 'mps_send',
  count: 1,
  ...over,
})

const usagePath = (dir, day) => join(dir, 'usage', `${day}.jsonl`)

/* -------------------------------------------------------------------- write */

test('rows are appended as one JSON line each and read back in shape', () => {
  const { dir, cleanup } = withDir()
  try {
    const result = recordCalls(dir, [row({ date: '2026-12-10' }), row({ date: '2026-12-10', tool: 'mps_read' })])
    assert.deepEqual(result, { written: 2 })
    const raw = readFileSync(usagePath(dir, '2026-12-10'), 'utf8').trim().split('\n')
    assert.equal(raw.length, 2)
    assert.deepEqual(JSON.parse(raw[0]), {
      session: 's-1', position: 'winter-minister', tool: 'mps_send', count: 1,
    })
    const rows = readDay(dir, '2026-12-10')
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((entry) => entry.tool).sort(), ['mps_read', 'mps_send'])
  } finally {
    cleanup()
  }
})

test('a row without an explicit date lands on today', () => {
  const { dir, cleanup } = withDir()
  try {
    recordCalls(dir, [row()])
    const today = dayKey(new Date())
    assert.equal(readDay(dir, today).length, 1)
  } finally {
    cleanup()
  }
})

test('an empty batch writes nothing and does not create the usage dir', () => {
  const { dir, cleanup } = withDir()
  try {
    assert.deepEqual(recordCalls(dir, []), { written: 0 })
    assert.deepEqual(recordCalls(dir, undefined), { written: 0 })
  } finally {
    cleanup()
  }
})

/* ------------------------------------------------------------------- query */

test('several lines for the same day are summed per tool', () => {
  const { dir, cleanup } = withDir()
  try {
    recordCalls(dir, [
      row({ date: '2026-12-11', tool: 'mps_send', count: 2 }),
      row({ date: '2026-12-11', tool: 'mps_send', count: 3 }),
      row({ date: '2026-12-12', tool: 'mps_read', count: 5 }),
    ])
    const stats = queryStats(dir, { position: 'winter-minister', now: NOW })
    assert.equal(stats.total, 10)
    assert.deepEqual(stats.tools, [
      { tool: 'mps_read', count: 5, share: 0.5 },
      { tool: 'mps_send', count: 5, share: 0.5 },
    ])
  } finally {
    cleanup()
  }
})

test('the window is 28 natural days: day 28 is inside, day 29 is outside', () => {
  const { dir, cleanup } = withDir()
  try {
    recordCalls(dir, [
      row({ date: '2026-11-15', tool: 'inside' }), // 28th day counting back from 12-12
      row({ date: '2026-11-14', tool: 'outside' }), // one day too old
      row({ date: '2026-12-12', tool: 'today' }),
    ])
    const stats = queryStats(dir, { position: 'winter-minister', now: NOW })
    assert.equal(stats.from, '2026-11-15')
    assert.equal(stats.to, '2026-12-12')
    assert.equal(stats.total, 2)
    assert.deepEqual(stats.tools.map((entry) => entry.tool).sort(), ['inside', 'today'])
    assert.equal(USAGE_WINDOW_DAYS, 28)
  } finally {
    cleanup()
  }
})

test('another position’s calls are not counted and do not affect shares', () => {
  const { dir, cleanup } = withDir()
  try {
    recordCalls(dir, [
      row({ date: '2026-12-12', tool: 'mps_send', count: 3 }),
      row({ date: '2026-12-12', position: 'other', tool: 'mps_send', count: 97 }),
    ])
    const stats = queryStats(dir, { position: 'winter-minister', now: NOW })
    assert.equal(stats.total, 3)
    assert.deepEqual(stats.tools, [{ tool: 'mps_send', count: 3, share: 1 }])
  } finally {
    cleanup()
  }
})

test('tools are ordered by count descending, then by name ascending', () => {
  const { dir, cleanup } = withDir()
  try {
    recordCalls(dir, [
      row({ date: '2026-12-12', tool: 'zeta', count: 1 }),
      row({ date: '2026-12-12', tool: 'beta', count: 2 }),
      row({ date: '2026-12-12', tool: 'alpha', count: 2 }),
      row({ date: '2026-12-12', tool: 'gamma', count: 5 }),
    ])
    const stats = queryStats(dir, { position: 'winter-minister', now: NOW })
    assert.deepEqual(stats.tools.map((entry) => entry.tool), ['gamma', 'alpha', 'beta', 'zeta'])
    assert.deepEqual(stats.tools.map((entry) => entry.share), [0.5, 0.2, 0.2, 0.1])
    assert.equal(stats.total, 10)
  } finally {
    cleanup()
  }
})

test('an unknown position yields the window with zero calls', () => {
  const { dir, cleanup } = withDir()
  try {
    recordCalls(dir, [row({ date: '2026-12-12' })])
    const stats = queryStats(dir, { position: 'nobody', now: NOW })
    assert.equal(stats.total, 0)
    assert.deepEqual(stats.tools, [])
    assert.equal(stats.from, '2026-11-15')
  } finally {
    cleanup()
  }
})

/* ------------------------------------------------------------------- reads */

test('bad JSON lines are skipped without failing the whole day', () => {
  const { dir, cleanup } = withDir()
  try {
    mkdirSync(join(dir, 'usage'), { recursive: true })
    writeFileSync(usagePath(dir, '2026-12-12'), [
      '{"session":"s-1","position":"winter-minister","tool":"mps_send","count":2}',
      'not json at all',
      '{"session":"","position":"winter-minister","tool":"mps_send","count":1}',
      '{"session":"s-1","position":"winter-minister","tool":"mps_read","count":0}',
      '',
      '{"session":"s-2","position":"winter-minister","tool":"mps_read","count":4}',
    ].join('\n'))
    const rows = readDay(dir, '2026-12-12')
    assert.deepEqual(rows, [
      { session: 's-1', position: 'winter-minister', tool: 'mps_send', count: 2 },
      { session: 's-2', position: 'winter-minister', tool: 'mps_read', count: 4 },
    ])
    const stats = queryStats(dir, { position: 'winter-minister', now: NOW })
    assert.equal(stats.total, 6)
  } finally {
    cleanup()
  }
})

test('a missing day reads as an empty table', () => {
  const { dir, cleanup } = withDir()
  try {
    assert.deepEqual(readDay(dir, '2020-01-01'), [])
  } finally {
    cleanup()
  }
})

/* ---------------------------------------------------------------- backfill */

test('backfill records valid runs and skips incomplete ones', () => {
  const { dir, cleanup } = withDir()
  try {
    const result = backfill(dir, [
      { session: 's-1', position: 'winter-minister', tool: 'mps_send', at: new Date(2026, 11, 12, 8) },
      { session: 's-1', position: 'winter-minister', tool: 'mps_read', at: '2026-12-11T10:00:00' },
      { session: '', position: 'winter-minister', tool: 'mps_send', at: '2026-12-12T10:00:00' },
      { session: 's-2', position: '', tool: 'mps_send', at: '2026-12-12T10:00:00' },
      { session: 's-2', position: 'winter-minister', tool: '', at: '2026-12-12T10:00:00' },
      { session: 's-2', position: 'winter-minister', tool: 'mps_send', at: 'not-a-date' },
    ])
    assert.deepEqual(result, { recorded: 2, skipped: 4 })
    const stats = queryStats(dir, { position: 'winter-minister', now: NOW })
    assert.equal(stats.total, 2)
    assert.deepEqual(stats.tools.map((entry) => entry.tool).sort(), ['mps_read', 'mps_send'])
  } finally {
    cleanup()
  }
})

test('backfill leaves an empty input alone', () => {
  const { dir, cleanup } = withDir()
  try {
    assert.deepEqual(backfill(dir, []), { recorded: 0, skipped: 0 })
  } finally {
    cleanup()
  }
})

/* ------------------------------------------------------------------- prune */

test('pruneOlderThan deletes day files outside the retention window only', () => {
  const { dir, cleanup } = withDir()
  try {
    mkdirSync(join(dir, 'usage'), { recursive: true })
    for (const day of ['2026-01-01', '2026-11-12', '2026-11-13', '2026-12-12']) {
      writeFileSync(usagePath(dir, day), '')
    }
    writeFileSync(join(dir, 'usage', 'README.txt'), 'not a day file')

    const result = pruneOlderThan(dir, { days: 30, now: NOW })
    assert.deepEqual(result.removed, [usagePath(dir, '2026-01-01'), usagePath(dir, '2026-11-12')])
    assert.deepEqual(readDay(dir, '2026-11-13'), [])
    assert.deepEqual(readDay(dir, '2026-12-12'), [])
  } finally {
    cleanup()
  }
})

test('pruneOlderThan on a missing usage dir removes nothing', () => {
  const { dir, cleanup } = withDir()
  try {
    assert.deepEqual(pruneOlderThan(dir, { days: 30, now: NOW }), { removed: [] })
  } finally {
    cleanup()
  }
})

test('the backfill gate is written to disk and stamped only when the replay finishes', () => {
  const { dir, cleanup } = withDir()
  try {
    assert.equal(readBackfillState(dir).backfilling, false, 'a fresh install is not backfilling')
    const out = runBackfill(dir, [
      { session: 's1', position: 'p1', tool: 'bash', at: '2026-12-01T10:00:00.000Z', count: 2 },
    ])
    assert.equal(out.recorded, 1)
    const state = readBackfillState(dir)
    assert.equal(state.backfilling, false)
    assert.equal(typeof state.backfilledAt, 'string')
    assert.equal(state.backfilledAt, state.finishedAt)
    assert.equal(state.recorded, 1)
    assert.equal(state.skipped, 0)
    assert.equal(readFileSync(join(dir, BACKFILL_FILE), 'utf8').includes('backfilledAt'), true)
  } finally {
    cleanup()
  }
})

test('a run that died mid-replay looks running until it is replayed again', () => {
  const { dir, cleanup } = withDir()
  try {
    writeBackfillState(dir, { backfilling: true, startedAt: '2026-12-01T00:00:00.000Z' })
    assert.equal(readBackfillState(dir).backfilling, true)
    // A file whose startedAt was lost cannot be trusted as "running".
    writeFileSync(join(dir, BACKFILL_FILE), JSON.stringify({ backfilling: true }), 'utf8')
    assert.equal(readBackfillState(dir).backfilling, false)
  } finally {
    cleanup()
  }
})

test('a corrupt gate file reads as never-run instead of throwing', () => {
  const { dir, cleanup } = withDir()
  try {
    writeFileSync(join(dir, BACKFILL_FILE), '{not json', 'utf8')
    const state = readBackfillState(dir)
    assert.equal(state.backfilling, false)
    assert.equal(state.backfilledAt, null)
  } finally {
    cleanup()
  }
})
