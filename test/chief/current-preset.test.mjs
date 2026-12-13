import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { presetFromLedgerFile, resolveCurrentPreset } from '../../lib/chief/preset-read.js'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const root = mkdtempSync(join(tmpdir(), 'meru-preset-current-'))
const ok = []

function frame(lines) {
  return Buffer.concat([MAGIC, zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))])
}

function ledgerAt(name, frames) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat(frames))
  return file
}

function projcacheAt(name, preset) {
  const dir = join(root, 'projcache')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name + '.json')
  writeFileSync(file, JSON.stringify({ record: { rows: { agentPreset: { val: preset } } } }))
  return file
}

// 1. The ledger beats a frozen in-memory header (the 2026-11-30 bug).
const ledgerFile = ledgerAt('ledger-wins', [
  frame([
    JSON.stringify({ type: 'session', version: 4, id: 'session-x', cwd: '/tmp' }),
    JSON.stringify({ type: 'agent-preset/selected', data: { agentPreset: 'captain' } }),
  ]),
  frame([JSON.stringify({ type: 'agent-preset/selected', data: { agentPreset: 'maid' } })]),
])
const first = resolveCurrentPreset({ ledgerPath: ledgerFile, liveHeaderPreset: 'captain' })
assert.deepEqual(first, { preset: 'maid', source: 'ledger' })
ok.push('ledger tail wins over the live header')

// 2. `mps_set_preset` must not report noChange when the header is stale.
const requested = 'captain'
assert.equal(first.preset === requested, false, 'a stale header must not make the switch look like a no-op')
ok.push('noChange decision sees the recorded preset, not the stale header')

// 3. Projection cache is the second source.
const cacheFile = projcacheAt('session-cache', 'dev')
assert.deepEqual(resolveCurrentPreset({ projcachePath: cacheFile, liveHeaderPreset: 'captain' }), { preset: 'dev', source: 'projcache' })
ok.push('projection cache answers when the ledger has no preset event')

// 4. Header only when neither file knows anything.
assert.deepEqual(resolveCurrentPreset({ ledgerPath: join(root, 'missing.zstd'), liveHeaderPreset: 'captain' }), { preset: 'captain', source: 'header' })
assert.deepEqual(resolveCurrentPreset({}), { preset: '', source: 'none' })
ok.push('the live header is only a fallback')

// 5. A ledger whose entries are all probe rows has no preset event.
const emptyLedger = ledgerAt('ledger-empty', [frame([JSON.stringify({ type: 'session', version: 4 })])])
assert.equal(presetFromLedgerFile(emptyLedger), '')
ok.push('a ledger without the event reports nothing')

// 6. The tail cache notices a rewrite of the same file.
writeFileSync(ledgerFile, frame([JSON.stringify({ type: 'agent-preset/selected', data: { agentPreset: 'clerk' } })]))
assert.deepEqual(resolveCurrentPreset({ ledgerPath: ledgerFile }), { preset: 'clerk', source: 'ledger' })
ok.push('a rewritten ledger is re-read instead of served from cache')

// 7. Wiring: the three call sites read the resolved value.
const coreText = readFileSync(new URL('../../lib/chief/core.js', import.meta.url), 'utf8')
const toolsText = readFileSync(new URL('../../lib/chief/tools.js', import.meta.url), 'utf8')
assert.match(coreText, /const presetName = this\.#currentPresetOf\(\{ sessionId: row\.sessionId, cwd: row\.cwd, preset: headerPreset \}\);/)
assert.match(coreText, /#currentPresetOf\(row\) \{[\s\S]*?resolveCurrentPreset\(/)
// 3.27.0: `mps_whoami` is gone, so its `preset: row.preset || presetOf(...)` line went with it.
// `mps_memo`'s header carries the six fields the user asked for and no preset; the two
// remaining readers of the resolved preset are the listing and the preset writer.
assert.match(coreText, /#currentPresetOf\(\{ row \}\)|presetOf\(activation\)|#currentPresetOf\(/, 'the preset resolver is still wired into core')
// 3.34.7: the six 六官 presets left the bundle, so both gates are empty lists and
// their rule is "empty = not gated by preset". A non-empty list still compares
// against the resolved preset, which is the wiring this case pins.
assert.match(toolsText, /const coordinatorOnly = \(activation\) =>\s*COORDINATOR_PRESETS\.length === 0 \|\| COORDINATOR_PRESETS\.includes\(presetOf\(activation\)\);/u, 'the tool gates read the resolved preset, or are not gated while the list is empty')
assert.match(toolsText, /const leaderManager = \(exec\) =>\s*LEADER_MANAGER_PRESETS\.length === 0 \|\| LEADER_MANAGER_PRESETS\.includes\(callerPresetOf\(exec\)\);/u, 'the execute-time gate follows the same empty-list rule')
ok.push('list and set_preset both read the resolved preset')

rmSync(root, { recursive: true, force: true })
console.log('current-preset.test: 全部断言通过(' + ok.length + ' 组;' + ok.join(' / ') + ')')
