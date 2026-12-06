// 3.21.1: the client half reads `ctx.contextMenus`, and the kernel throws on that
// read unless the package is declared. An empty inject list therefore took the whole
// apply() down — the mute line was the visible loss, the usage page went with it.
// This test is the guard that keeps the declaration from quietly disappearing again.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const client = readFileSync(join(root, 'client.js'), 'utf8')

test('the manifest injects the context-menu package the client half reads', () => {
  const inject = manifest?.dsh?.client?.inject
  assert.ok(Array.isArray(inject), 'dsh.client.inject has to be a list')
  assert.ok(
    inject.includes('@deepseek-ai/dsh-client-ui-context-menu'),
    'inject must name @deepseek-ai/dsh-client-ui-context-menu — without it ctx.contextMenus throws',
  )
})

test('every read of ctx.contextMenus sits behind a guard', () => {
  const lines = client.split('\n')
  const bare = lines
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => line.includes('ctx.contextMenus'))
    .filter(({ line }) => {
      const trimmed = line.trim()
      // Prose in a block comment is not a read.
      return !trimmed.startsWith('*') && !trimmed.startsWith('//') && !trimmed.startsWith('/*')
    })
    .filter(({ line, number }) => {
      // A guarded read is either assigned from inside a try, or checked as `ctx && ctx.contextMenus`
      // inside the guard that already wraps the access.
      if (/try\s*\{/.test(line)) return false
      const before = lines.slice(Math.max(0, number - 4), number - 1).join('\n')
      return !/try\s*\{/.test(before)
    })
  assert.deepEqual(
    bare.map(({ line, number }) => `${number}: ${line.trim()}`),
    [],
    'a bare ctx.contextMenus outside a try{} throws under the kernel when the package is missing',
  )
})
