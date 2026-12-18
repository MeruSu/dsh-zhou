import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const hostUrl = pathToFileURL(join(root, 'graph-host.js')).href
const DAY = 24 * 60 * 60 * 1000

// Loaded after DSH_HOME is set in each test; readChatPairs resolves messagesDir()
// at call time anyway, so a single module instance is enough.
const { readChatPairs, readSessions } = await import(hostUrl)

function dayStem(ms) {
  const at = new Date(ms)
  const y = String(at.getFullYear()).padStart(4, '0')
  const m = String(at.getMonth() + 1).padStart(2, '0')
  const d = String(at.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function withHome(recordsByDay, run) {
  const home = mkdtempSync(join(tmpdir(), 'meru-graph-chat-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    if (recordsByDay !== null) {
      const dir = join(home, 'session-core', 'messages')
      mkdirSync(dir, { recursive: true })
      for (const { day, records } of recordsByDay) {
        const file = join(dir, `${dayStem(day)}.jsonl`)
        writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      }
    }
    return run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function msg(fromId, toId, at, extra = {}) {
  return {
    messageId: `m-${fromId}-${toId}-${at}`,
    at,
    from: { id: fromId, title: fromId },
    to: { id: toId, title: toId },
    threadId: 't1',
    kind: 'message',
    ...extra,
  }
}

const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime()

test('aggregates an unordered pair across both directions, newest pair first', () => {
  withHome([{
    day: NOW,
    records: [
      msg('sess-b', 'sess-a', NOW - 4000),
      msg('sess-a', 'sess-b', NOW - 1000),
      msg('sess-d', 'sess-c', NOW - 2000),
      msg('sess-c', 'sess-d', NOW - 5000),
      msg('sess-a', 'sess-c', NOW - 3000),
    ],
  }], () => {
    const pairs = readChatPairs(7, NOW)
    assert.equal(pairs.length, 3)
    // Newest lastAt first: a-b (NOW-1000), c-d (NOW-2000), a-c (NOW-3000).
    assert.deepEqual(pairs.map((p) => [p.a, p.b, p.count, p.lastAt]), [
      ['sess-a', 'sess-b', 2, NOW - 1000],
      ['sess-c', 'sess-d', 2, NOW - 2000],
      ['sess-a', 'sess-c', 1, NOW - 3000],
    ])
    for (const pair of pairs) assert.ok(pair.a < pair.b)
  })
})

test('excludes records outside the trailing window (by day file and by at)', () => {
  withHome([
    {
      day: NOW - 8 * DAY,
      records: [
        // Old day file: only new-enough record would need an impossible clock;
        // put a clearly old record here to prove the old file is not folded in.
        msg('sess-a', 'sess-b', NOW - 8 * DAY),
      ],
    },
    {
      day: NOW,
      records: [
        msg('sess-a', 'sess-b', NOW - 7 * DAY - 1000), // too old, same file as now
        msg('sess-a', 'sess-b', NOW - 7 * DAY + 60_000), // inside the window
        msg('sess-a', 'sess-b', NOW - 1000),
      ],
    },
  ], () => {
    const pairs = readChatPairs(7, NOW)
    assert.equal(pairs.length, 1)
    assert.equal(pairs[0].a, 'sess-a')
    assert.equal(pairs[0].b, 'sess-b')
    assert.equal(pairs[0].count, 2)
    assert.equal(pairs[0].lastAt, NOW - 1000)
  })
})

test('skips self-chat and records with an empty endpoint', () => {
  withHome([{
    day: NOW,
    records: [
      msg('sess-a', 'sess-a', NOW - 1000),
      msg('', 'sess-b', NOW - 2000),
      msg('sess-b', '', NOW - 3000),
      msg('sess-a', 'sess-c', NOW - 4000),
    ],
  }], () => {
    const pairs = readChatPairs(7, NOW)
    assert.equal(pairs.length, 1)
    assert.deepEqual(pairs[0], { a: 'sess-a', b: 'sess-c', count: 1, lastAt: NOW - 4000 })
  })
})

test('a missing messages directory yields no pairs', () => {
  withHome(null, () => {
    assert.deepEqual(readChatPairs(7, NOW), [])
  })
})

test('readSessions adds chatPairs (both ends in entries) and chatDays 7', async () => {
  const home = mkdtempSync(join(tmpdir(), 'meru-graph-chat-rs-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const dir = join(home, 'session-core', 'messages')
    mkdirSync(dir, { recursive: true })
    const now = Date.now()
    const records = [
      msg('sess-a', 'sess-b', now - 1000),
      msg('sess-b', 'sess-a', now - 2000),
      // sess-ghost is not a drawn entry: this pair must be dropped.
      msg('sess-a', 'sess-ghost', now - 500),
    ]
    writeFileSync(join(dir, `${dayStem(now)}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    const items = [
      { sessionId: 'sess-a', cwd: 'C:\\Meru\\Shared', updatedAt: now },
      { sessionId: 'sess-b', cwd: 'C:\\Meru\\Shared', updatedAt: now - 10 },
    ]
    const ctx = {
      sessionController: { list: async () => ({ items }) },
      workspaceRegistry: { archivedSessionIds: [] },
    }
    const result = await readSessions(ctx)
    assert.equal(result.ok, true)
    assert.equal(result.entries.length, 2)
    assert.equal(result.chatDays, 7)
    assert.equal(result.chatPairs.length, 1)
    assert.deepEqual(result.chatPairs[0], { a: 'sess-a', b: 'sess-b', count: 2, lastAt: now - 1000 })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('readSessions still succeeds with chatPairs [] when the archive is missing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'meru-graph-chat-empty-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const now = Date.now()
    const ctx = {
      sessionController: { list: async () => ({ items: [{ sessionId: 'sess-a', cwd: 'C:\\Meru\\Shared', updatedAt: now }] }) },
      workspaceRegistry: { archivedSessionIds: [] },
    }
    const result = await readSessions(ctx)
    assert.equal(result.ok, true)
    assert.deepEqual(result.chatPairs, [])
    assert.equal(result.chatDays, 7)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})
