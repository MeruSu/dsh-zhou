// Full-suite runner: every test file as its own node process, four at a time, 180 s cap each.
// A file is bad when it exits non-zero, times out, or prints a `not ok` line.
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)))
const files = []
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (entry.name.endsWith('.test.mjs')) files.push(path)
  }
}
walk(join(root, 'test'))
files.sort()

const SHARDS = Number(process.argv[2] ?? 4)
const LIMIT_MS = 180000
const shards = Array.from({ length: SHARDS }, () => [])
files.forEach((file, index) => shards[index % SHARDS].push(file))

const runOne = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const timer = setTimeout(() => { out += '\nTIMEOUT\n'; child.kill('SIGKILL') }, LIMIT_MS)
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { out += chunk })
  child.on('close', (code) => {
    clearTimeout(timer)
    const bad = code !== 0 || /^not ok /m.test(out) || out.includes('TIMEOUT')
    resolve({ file, bad, out })
  })
})

const runShard = async (index) => {
  const log = join(tmpdir(), `zhou-shard-${index}.log`)
  writeFileSync(log, '')
  let bad = 0
  let pass = 0
  for (const file of shards[index]) {
    const result = await runOne(file)
    const name = file.slice(root.length + 1)
    if (result.bad) {
      bad += 1
      const lines = result.out.split('\n').filter((line) => /^not ok |^Error|TIMEOUT/.test(line)).slice(0, 3)
      appendFileSync(log, `BAD ${name}\n  ${lines.join('\n  ')}\n`)
    } else {
      pass += 1
      appendFileSync(log, `ok ${name}\n`)
    }
  }
  appendFileSync(log, `DONE shard=${index} pass=${pass} bad=${bad} of ${shards[index].length}\n`)
  return { index, pass, bad }
}

const results = await Promise.all(shards.map((_, index) => runShard(index)))
const total = results.reduce((sum, item) => sum + item.pass + item.bad, 0)
const bad = results.reduce((sum, item) => sum + item.bad, 0)
console.log(`files=${total} pass=${total - bad} bad=${bad}`)
console.log(results.map((item) => `shard${item.index}: ${item.pass}/${item.pass + item.bad}`).join('  '))
if (bad > 0) {
  for (const item of results) {
    const log = readFileSync(join(tmpdir(), `zhou-shard-${item.index}.log`), 'utf8')
    for (const line of log.split('\n').filter((entry) => entry.startsWith('BAD') || entry.startsWith('  '))) console.log(line)
  }
}
