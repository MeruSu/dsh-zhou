import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 2026-12-02: the graph draws no subagent row at all.
 *
 * The user asked for that in one line —「关系网和 list 里不需要再列出子智能体了」—
 * so this is a contract, not a rendering preference: a subagent must not reach the
 * entries array, and `total` (the number the page shows) must count top-level rows
 * only. The whole table is still read, because the leader edges and the `subs`
 * counts are facts about every row, subagents included.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

async function loadHost() {
  const { pathToFileURL: toUrl } = await import('node:url')
  return import(toUrl(join(root, 'graph-host.js')).href + '?t=' + Math.random())
}

/** A home with a roster file, so readRoster() never falls back to the real ~/.dsh. */
function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'meru-graph-rows-'))
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'agent-roster.json'), JSON.stringify({ entries: [] }))
  return home
}

const item = (id, preset, extra = {}) => ({
  sessionId: id,
  cwd: 'C:\\dev',
  projections: { values: { agentPreset: preset, title: id } },
  ...extra,
})

test('readSessions leaves subagent rows out of the graph, but still counts them under their parent', async () => {
  const home = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const host = await loadHost()
    const items = [
      item('session-a', 'chief'),
      item('session-b', 'dev'),
      // The conversation the user never opened: spawned by session-a, no cwd of
      // its own because it inherits its parent's workspace.
      item('session-c', 'dev', { cwd: '', header: { delegationDepth: 1, parentSession: 'session-a' } }),
    ]
    const ctx = {
      get(name) {
        if (name === 'sessionController') return { list: async () => items }
        if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
        return undefined
      },
    }

    const result = await host.readSessions(ctx)
    assert.equal(result.ok, true)

    const ids = result.entries.map((entry) => entry.sessionId).sort()
    assert.deepEqual(ids, ['session-a', 'session-b'], 'no node for the subagent')
    assert.equal(result.entries.some((entry) => entry.origin === 'subagent'), false)
    assert.equal(result.total, 2, 'total counts the rows the page draws')

    // The subagent is still accounted for where it matters: under its parent.
    const parent = result.entries.find((entry) => entry.sessionId === 'session-a')
    assert.equal(parent.subs.total, 1)
    assert.equal(result.entries.find((entry) => entry.sessionId === 'session-b').subs.total, 0)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a top-level Session stays in the graph even when it has no leader', async () => {
  const home = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const host = await loadHost()
    const ctx = {
      get(name) {
        if (name === 'sessionController') return { list: async () => [item('session-solo', 'dev')] }
        if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
        return undefined
      },
    }
    const result = await host.readSessions(ctx)
    assert.equal(result.total, 1)
    const solo = result.entries[0]
    assert.equal(solo.sessionId, 'session-solo')
    assert.equal(solo.leaderless, true)
    assert.equal(solo.level, 1, 'a top-level row is still level 1')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})
