import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// One child per test file: `node --test`'s worker spawn is refused in this
// sandbox, and a failing file must not stop the ones after it. Run from the
// repository root so every file resolves `../../lib/position/*` the same way.
const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..')
const rel = join('test', 'position')
const files = readdirSync(here).filter((name) => name.endsWith('.test.mjs')).sort()

let failed = 0
for (const file of files) {
  const run = spawnSync(process.execPath, [join(rel, file)], { cwd: repo, stdio: 'inherit' })
  if (run.status !== 0) failed += 1
}
if (failed > 0) {
  console.error(`\n${failed} of ${files.length} file(s) failed`)
  process.exit(1)
}
console.log(`\n${files.length} file(s) passed`)
