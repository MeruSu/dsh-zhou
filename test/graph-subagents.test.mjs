import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import zlib from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const hostSource = readFileSync(join(root, 'graph-host.js'), 'utf8')

/**
 * `session/list` hands the graph no header, so a subagent arrives looking exactly
 * like a conversation the user opened by hand: same cwd, no parent. The graph
 * therefore reads the header frame off disk. These assertions pin both halves —
 * the reader itself (on a real zstd frame) and the fact that readSessions feeds
 * it into `parentSession` / `delegationDepth`.
 */
async function loadReader() {
  const { pathToFileURL } = await import('node:url')
  // A fresh import per test: the reader caches nothing, but DSH_HOME changes.
  return import(pathToFileURL(join(root, 'graph-host.js')).href + '?t=' + Math.random())
}

function makeHome(sessions) {
  const home = mkdtempSync(join(tmpdir(), 'meru-graph-headers-'))
  for (const item of sessions) {
    const dir = join(home, 'sessions', item.slug, item.id)
    mkdirSync(dir, { recursive: true })
    const header = {
      type: 'session',
      version: 4,
      id: item.id,
      cwd: 'C:\\Meru\\Shared',
      delegationDepth: item.delegationDepth ?? 0,
      parentSession: item.parentSession,
      agentPreset: 'dev',
    }
    const body = JSON.stringify(header) + '\n' + JSON.stringify({ type: 'user/message', seq: 1 }) + '\n'
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(body, 'utf8')))
  }
  return home
}

test('the header reader recovers parentSession and delegationDepth from the log', async () => {
  const home = makeHome([
    { slug: '--C-Meru-Shared--', id: 'session-aaaa', parentSession: 'session-parent', delegationDepth: 1 },
    { slug: '--C-Meru-Shared--', id: 'session-bbbb' },
  ])
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { readSessionHeaders } = await loadReader()
    const map = await readSessionHeaders()
    assert.equal(map.size, 2)
    assert.equal(map.get('session-aaaa').parentSession, 'session-parent')
    assert.equal(map.get('session-aaaa').delegationDepth, 1)
    assert.equal(map.get('session-bbbb').parentSession, undefined)
    assert.equal(map.get('session-bbbb').delegationDepth, 0)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a missing sessions directory is not an error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'meru-graph-empty-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { readSessionHeaders } = await loadReader()
    const map = await readSessionHeaders()
    assert.equal(map.size, 0)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('readSessions feeds the log header into the row', () => {
  assert.match(hostSource, /const headers = await readSessionHeaders\(\)/u)
  assert.match(hostSource, /firstString\(item\.header\?\.parentSession, item\.parentSessionId, logHeader\?\.parentSession\)/u)
  assert.match(hostSource, /logHeader\?\.delegationDepth \?\? 0/u)
  // The subagent test the whole file depends on.
  assert.match(hostSource, /const subagent = row\.delegationDepth > 0 \|\| row\.parentSession !== undefined/u)
})
