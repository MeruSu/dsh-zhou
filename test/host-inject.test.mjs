// 3.25.2: `temp-queue-host` shipped on 3.24.0 with `ctx.webServer` and no
// `inject`, so Cordis threw "cannot get property `webServer` without inject" the
// moment the row applied: the Host listed the plugin as 异常 and `/meru-temp/*`
// was never registered. Nothing failed loudly in the tests, because the bug is a
// missing declaration — visible only by comparing what a module reads with what
// it says it needs.
//
// This test does that comparison for every host entry: a root module that exports
// `apply` must declare every service it touches on `ctx`.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Services the kernel gates behind `inject`; add a name here when a new one appears. */
const SERVICES = [
  'webServer',
  'sessionController',
  'workspaceRegistry',
  'tools',
  'slots',
  'compaction',
  'agentPresets',
  'sessions',
  'commands',
  'prompt',
  'contextMenus',
]

/** Root-level host entries: those are the ones Cordis applies directly. */
const entries = readdirSync(root)
  .filter((name) => name.endsWith('.js'))
  .map((name) => ({ name, source: readFileSync(join(root, name), 'utf8') }))
  .filter(({ source }) => source.includes('export function apply('))

/** `['a', 'b']` → `['a', 'b']`; `[]` when there is no declaration at all. */
function declaredInject(source) {
  const match = source.match(/export const inject\s*=\s*\[([^\]]*)\]/)
  if (match === null) return []
  return match[1]
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter((item) => item !== '')
}

/** Every `ctx.<service>` read in code — comments and prose do not count. */
function usedServices(source) {
  const used = new Set()
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('*') || line.startsWith('//') || line.startsWith('/*')) continue
    for (const service of SERVICES) {
      if (new RegExp(`ctx\\.${service}\\b`).test(line)) used.add(service)
    }
  }
  return [...used]
}

test('every host entry declares the services it reads', () => {
  assert.ok(entries.length >= 4, 'the scan found almost no host entries — the filter is wrong')

  const missing = []
  for (const { name, source } of entries) {
    const declared = declaredInject(source)
    for (const service of usedServices(source)) {
      if (!declared.includes(service)) missing.push(`${name}: ctx.${service} without inject`)
    }
  }
  assert.deepEqual(missing, [], 'Cordis throws on these reads and the row shows up as 异常')
})

test('temp-queue-host names webServer, the regression this file exists for', () => {
  const file = entries.find(({ name }) => name === 'temp-queue-host.js')
  assert.ok(file, 'temp-queue-host.js is missing')
  assert.ok(
    declaredInject(file.source).includes('webServer'),
    'temp-queue-host reads ctx.webServer; without the declaration the routes never register',
  )
})
