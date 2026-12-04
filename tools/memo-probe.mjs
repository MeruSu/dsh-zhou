#!/usr/bin/env node
// Memo injection probe — the three things that are easy to claim and hard to prove:
//
//   CHECK 1  a closed Session's memo section is really released
//            (+ reverse proof: a section registered through the root ctx is NOT
//            released by closing a Session, and this probe does see it)
//   CHECK 2  `{{name}}` in a memo body reaches the prompt verbatim
//            (+ reverse proof: without `interpolate: false` the same text fails the
//            whole assembly with `unknown prompt variable`, so the flag is load-bearing)
//   CHECK 3  a throwing section provider cannot get through `assemble()`
//            (3a shows the probe can see a raw throw; 3b is a throwing logger on the
//            production read-failure path; 3c is the ordinary degradation)
//
// The module under test is the repo's own `lib/chief/memo.js`; the harness itself
// (cordis / dsh-scope / dsh-system-prompt) is loaded from the installed DSH asar, so
// the probe measures the real contract, not a re-implementation of it.
//
// Run it with plain node — it re-execs itself under the DSH binary, because only
// Electron's patched fs can read inside app.asar:
//
//     node tools/memo-probe.mjs
//
// Environment:
//   MEMO_MODULE     path to another lib/chief/memo.js to test instead (this is how
//                   you compare two releases: same probe, two modules)
//   MEMO_PROBE_OUT  where to write the raw output; default tools/memo-probe.out.txt,
//                   pass `none` to keep it in memory only
//   DSH_INSTALL_DIR the asar to load the harness from; default the installed one
//   DSH_NODE_EXECUTABLE the binary used for the re-exec; default "C:\DSH NEXT\DSH NEXT.exe"
//
// Exit codes: 0 every check passed, 1 a check failed, 2 the probe itself broke.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
const here = path.dirname(self)
const root = path.resolve(here, '..')

const ASAR = process.env.DSH_INSTALL_DIR ?? 'C:\\DSH NEXT\\resources\\app.asar'
const AGENTS_MODULES = path.join(ASAR, 'node_modules', '@deepseek-ai')

function asarReadable() {
  try {
    fs.readdirSync(AGENTS_MODULES)
    return true
  } catch {
    return false
  }
}

// Only Electron's fs can open a path inside app.asar; plain node sees ENOENT. Rather
// than making the caller learn an incantation, re-exec once under the DSH binary.
if (!asarReadable() && process.env.MEMO_PROBE_REEXEC !== '1') {
  const exe = process.env.DSH_NODE_EXECUTABLE ?? 'C:\\DSH NEXT\\DSH NEXT.exe'
  if (!fs.existsSync(exe)) {
    console.error(`memo-probe: cannot read ${AGENTS_MODULES} and no DSH binary at ${exe}`)
    console.error('memo-probe: set DSH_INSTALL_DIR / DSH_NODE_EXECUTABLE, or run it under the DSH binary')
    process.exit(2)
  }
  const child = spawnSync(exe, [self, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MEMO_PROBE_REEXEC: '1' },
    stdio: 'inherit',
  })
  if (child.error) {
    console.error(`memo-probe: re-exec under ${exe} failed: ${child.error.message}`)
    process.exit(2)
  }
  process.exit(child.status ?? 2)
}

const imp = (relative) => import(`file:///${path.join(AGENTS_MODULES, relative)}`.replace(/\\/g, '/'))

const versionOf = (modulePath) => {
  let dir = path.dirname(modulePath)
  for (let i = 0; i < 4; i += 1) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
    } catch {
      dir = path.dirname(dir)
    }
  }
  return 'unknown'
}

const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16)

async function main() {
  const lines = []
  const log = (...parts) => {
    const line = parts.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
    lines.push(line)
    console.log(line)
  }

  let home
  try {
    const MODULE_PATH = path.resolve(process.env.MEMO_MODULE ?? path.join(root, 'lib', 'chief', 'memo.js'))
    if (!fs.existsSync(MODULE_PATH)) {
      console.error(`memo-probe: no module at ${MODULE_PATH}`)
      return 2
    }
    const memo = await import(`file:///${MODULE_PATH.replace(/\\/g, '/')}`)
    const MODULE_VERSION = versionOf(MODULE_PATH)

    home = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-probe-'))
    process.env.DSH_HOME = home
    const memoDir = path.join(home, 'memo')
    fs.mkdirSync(memoDir, { recursive: true })

    const { Context } = await imp('cordis/lib/index.js')
    const { createScope } = await imp('dsh-scope/lib/index.js')
    const { SystemPrompt, renderPrompt } = await imp('dsh-system-prompt/lib/index.js')

    log(`# memo injection probe — ${new Date().toISOString()}`)
    log(`# module under test = ${MODULE_PATH} (dsh-zhou ${MODULE_VERSION}, sha256:${digest(MODULE_PATH).slice(0, 12)})`)
    log(`# harness = ${ASAR}`)
    log(`# DSH_HOME (isolated) = ${home}`)
    log('')

    // ---- a minimal host: a root ctx, a loop ctx, and Agents that own a scope ----
    const app = new Context()
    app.plugin(SystemPrompt, {})
    await new Promise((r) => setTimeout(r, 20))
    const sp = app.systemPrompt
    let loopCtx
    await new Promise((resolve) => {
      app.plugin({
        name: 'memo-probe/loop',
        inject: ['systemPrompt'],
        apply(ctx) {
          loopCtx = ctx
          resolve()
        },
      })
    })

    const agents = new Map()
    const newAgent = (id) => {
      const agent = { id, session: { id } }
      agent.scope = createScope(loopCtx, agent)
      agent.ctx = agent.scope.ctx
      agents.set(id, agent)
      return agent
    }
    const warnings = []
    const warn = (message) => { warnings.push(message) }
    const stubCtx = {
      get: (name) => (name === 'agents' ? { list: () => [...agents.values()] } : undefined),
      on: () => {},
      effect: () => {},
    }

    const globalAssemble = async () => {
      const asm = await sp.assemble({})
      return {
        total: asm.sections.length,
        names: asm.sections.map((s) => s.name),
        memos: asm.sections.filter((s) => s.name.startsWith('session-memo')).length,
      }
    }
    const ownAssemble = async (id) => {
      const agent = agents.get(id)
      const asm = await sp.assemble({ agent, scope: agent })
      const rendered = renderPrompt(asm)
      return {
        total: asm.sections.length,
        memos: asm.sections.filter((s) => s.name.startsWith('session-memo')).length,
        own: rendered.includes(`我是 ${id}`),
      }
    }

    // ========================================================================
    // CHECK 1 — release on Session close
    // ========================================================================
    log('## CHECK 1 — a closed Session releases its memo section')
    const SIDS = ['p-a', 'p-b', 'p-c', 'p-d', 'p-e']
    for (const id of SIDS) {
      newAgent(id)
      fs.writeFileSync(path.join(memoDir, `${id}.md`), `## 我是谁\n我是 ${id}。\n`, 'utf8')
    }
    memo.installMemoSections(stubCtx, { warn })
    await new Promise((r) => setTimeout(r, 30))

    // A per-Agent section lives in that Agent's layer, so an assembly with no scope
    // always resolves to the built-in sections only. The count that must fall is the
    // sum over the live Agents — otherwise this check would "pass" by measuring the
    // wrong thing.
    const sweep = async () => {
      const per = []
      for (const id of [...agents.keys()]) per.push({ id, ...(await ownAssemble(id)) })
      return {
        live: agents.size,
        sumMemos: per.reduce((n, row) => n + row.memos, 0),
        per,
        global: await globalAssemble(),
      }
    }

    let row = await sweep()
    log(`after ${SIDS.length} Sessions were created: sum(memoSections over live Agents) = ${row.sumMemos} ; global assemble totalSections = ${row.global.total} ; names = ${JSON.stringify(row.global.names)}`)
    for (const r of row.per) log(`  own assemble ${r.id}: totalSections = ${r.total} ; memoSections = ${r.memos} ; carries its own text = ${r.own}`)
    const check1Start = row.sumMemos === 5 && row.global.total === 3

    log('')
    log('closing Sessions one at a time (agent.scope.dispose()) and re-assembling:')
    const steps = []
    for (const id of SIDS) {
      await agents.get(id).scope.dispose()
      agents.delete(id)
      await new Promise((r) => setTimeout(r, 5))
      row = await sweep()
      steps.push({ live: row.live, sumMemos: row.sumMemos, total: row.global.total })
      log(`  closed ${id} -> live = ${row.live} ; sum(memoSections) = ${row.sumMemos} ; global totalSections = ${row.global.total}`)
    }
    const check1Release = steps.map((s) => s.sumMemos).join(',') === '4,3,2,1,0'
      && steps.every((s) => s.live === s.sumMemos)
      && steps[steps.length - 1].total === 3
    log(`after every Session closed: sum(memoSections) = ${steps[steps.length - 1].sumMemos} ; global totalSections = ${steps[steps.length - 1].total} (the built-in sections)`)

    log('')
    log('reverse proof — the same section registered through the ROOT ctx instead:')
    const beforeLeak = await globalAssemble()
    let leakFiber
    await new Promise((resolve) => {
      leakFiber = app.plugin({
        name: 'memo-probe/leak',
        inject: ['systemPrompt'],
        apply(ctx) {
          ctx.systemPrompt.section({
            name: 'session-memo-leak',
            order: -900,
            interpolate: false,
            text: () => '<session-memo>\n我是 p-leak（泄漏样本）。\n</session-memo>',
          })
          resolve()
        },
      })
    })
    await new Promise((r) => setTimeout(r, 20))
    const withLeak = await globalAssemble()
    const leakAgent = newAgent('p-leak')
    await leakAgent.scope.dispose()
    agents.delete('p-leak')
    await new Promise((r) => setTimeout(r, 20))
    const afterLeakClose = await globalAssemble()
    log(`  memoSections: before = ${beforeLeak.memos} -> with leak open = ${withLeak.memos} -> Session closed, registration still there = ${afterLeakClose.memos}`)
    log(`  names after closing the Session = ${JSON.stringify(afterLeakClose.names)}`)
    const check1Leak = withLeak.memos === 1 && afterLeakClose.memos === 1 && afterLeakClose.names.includes('session-memo-leak')
    log(`  the probe does see an unreleasable section = ${check1Leak}`)
    const leakDisposer = await leakFiber
    await leakDisposer.dispose()
    await new Promise((r) => setTimeout(r, 20))
    const afterCleanup = await globalAssemble()
    log(`  after disposing it by hand: memoSections = ${afterCleanup.memos} ; names = ${JSON.stringify(afterCleanup.names)}`)
    const check1 = check1Start && check1Release && check1Leak && afterCleanup.memos === 0
    log(`CHECK 1 pass = ${check1}`)
    log('')

    // ========================================================================
    // CHECK 2 — {{name}} stays literal
    // ========================================================================
    log('## CHECK 2 — `{{name}}` in the memo body is injected verbatim')
    const braceId = 'p-braces'
    newAgent(braceId)
    fs.writeFileSync(path.join(memoDir, `${braceId}.md`), [
      '## 我是谁',
      '模板样本：{{name}} 与 {{nope}} 都是字面文本。',
      '',
      '## 我在做什么',
      '[进行] 验证 {{sessionId}} 不被展开',
      '',
      '## 固定流程',
      '先读 {{file}}，再写 {{path}}。',
      '',
      '## 常联系',
      '{{lead}}',
    ].join('\n') + '\n', 'utf8')
    memo.installMemoSections(stubCtx, { warn })
    await new Promise((r) => setTimeout(r, 20))

    const braceAgent = agents.get(braceId)
    const braceAsm = await sp.assemble({ agent: braceAgent, scope: braceAgent })
    const braceRendered = renderPrompt(braceAsm)
    const memoBlock = memo.renderMemoBlock(fs.readFileSync(path.join(memoDir, `${braceId}.md`), 'utf8'))
    log('renderMemoBlock() as produced by the plugin:')
    log(memoBlock.split('\n').map((l) => `  | ${l}`).join('\n'))
    log('')
    const braceLines = braceRendered.split('\n').filter((l) => l.includes('{{'))
    log('the same lines, inside the assembled system prompt:')
    log(braceLines.map((l) => `  > ${l}`).join('\n'))
    log('')
    const check2Verbatim = braceLines.length === 4
      && braceLines.every((line) => memoBlock.includes(line))
      && ['{{name}}', '{{nope}}', '{{sessionId}}', '{{lead}}'].every((token) => braceRendered.includes(token))

    log('reverse proof — the same body registered without `interpolate: false`:')
    let plainFiber
    await new Promise((resolve) => {
      plainFiber = braceAgent.ctx.inject(['systemPrompt'], (scope) => {
        scope.systemPrompt.section({ name: 'brace-no-flag', order: -880, text: () => '模板样本：{{name}}' })
        resolve()
      })
    })
    let plainError = 'none'
    try {
      renderPrompt(await sp.assemble({ agent: braceAgent, scope: braceAgent }))
    } catch (error) {
      plainError = error instanceof Error ? error.message : String(error)
    }
    log(`  assemble result = ${plainError}`)
    const plainDisposer = await plainFiber
    await plainDisposer.dispose()
    const check2Flag = plainError.includes('unknown prompt variable') && plainError.includes('{{name}}')
    const check2 = check2Verbatim && check2Flag
    log(`CHECK 2 pass = ${check2}  (verbatim = ${check2Verbatim}; the flag is load-bearing = ${check2Flag})`)
    log('')

    // ========================================================================
    // CHECK 3 — a throwing provider never reaches assemble()
    // ========================================================================
    log('## CHECK 3 — a section provider that throws')

    let throwFiber
    await new Promise((resolve) => {
      throwFiber = braceAgent.ctx.inject(['systemPrompt'], (scope) => {
        scope.systemPrompt.section({
          name: 'throws-raw',
          order: -870,
          text: () => { throw new Error('provider exploded on purpose') },
        })
        resolve()
      })
    })
    let rawError = 'none'
    try {
      await sp.assemble({ agent: braceAgent, scope: braceAgent })
    } catch (error) {
      rawError = error instanceof Error ? error.message : String(error)
    }
    const rawDisposer = await throwFiber
    await rawDisposer.dispose()
    log(`3a a raw provider throw: assemble() rejects with "${rawError}"`)
    const check3a = rawError.includes('provider exploded on purpose')

    log('')
    log('3b production path, memo file unreadable (EISDIR) and a logger that throws:')
    const brokenId = 'p-throwing'
    const brokenAgent = newAgent(brokenId)
    const brokenFile = path.join(memoDir, `${brokenId}.md`)
    fs.mkdirSync(brokenFile, { recursive: true }) // a directory: every read fails with EISDIR
    memo.resetMemoLog()
    warnings.length = 0
    const throwingTeardown = memo.installMemoSections(stubCtx, {
      warn: (message) => { throw new Error(`logger exploded: ${message}`) },
    })
    await new Promise((r) => setTimeout(r, 20))
    let throwingError = 'none'
    try {
      await sp.assemble({ agent: brokenAgent, scope: brokenAgent })
    } catch (error) {
      throwingError = error instanceof Error ? error.message : String(error)
    }
    log(`  assemble() result = ${throwingError === 'none' ? 'completed' : `REJECTED: ${throwingError}`}`)
    const check3b = throwingError === 'none'
    throwingTeardown()
    await new Promise((r) => setTimeout(r, 10))

    log('')
    log('3c production path, memo file unreadable (EISDIR), a normal logger:')
    memo.resetMemoLog()
    warnings.length = 0
    const degradeTeardown = memo.installMemoSections(stubCtx, { warn })
    await new Promise((r) => setTimeout(r, 20))
    let degradeError = 'none'
    let degraded
    try {
      const asm = await sp.assemble({ agent: brokenAgent, scope: brokenAgent })
      const rendered = renderPrompt(asm)
      degraded = { blocks: (rendered.match(/<session-memo>/g) ?? []).length }
      await sp.assemble({ agent: brokenAgent, scope: brokenAgent })
      await sp.assemble({ agent: brokenAgent, scope: brokenAgent })
    } catch (error) {
      degradeError = error instanceof Error ? error.message : String(error)
    }
    log(`  three assemblies: error = ${degradeError} ; <session-memo> blocks = ${degraded?.blocks ?? 'n/a'} ; warnings = ${warnings.length}`)
    log(`  warning text = ${JSON.stringify(warnings[0] ?? null)}`)
    const check3c = degradeError === 'none' && degraded?.blocks === 0 && warnings.length === 1
    degradeTeardown()
    fs.rmSync(brokenFile, { recursive: true, force: true })
    agents.delete(brokenId)

    log('')
    log('3d the regression this probe exists for — a throwing logger, reached from the catch')
    log('   around the memo read, must not get through assemble():')
    log(`  assemble() with a throwing logger = ${check3b ? 'completed' : 'REJECTED (the throw escaped the section catch)'}`)

    const check3 = check3a && check3b && check3c
    log(`CHECK 3 pass = ${check3}  (3a the probe sees a raw throw = ${check3a}; 3c production degrades with one warning = ${check3c}; 3b throwing logger contained = ${check3b})`)
    log('')

    const allPass = check1 && check2 && check3
    log(`# ALL CHECKS PASS = ${allPass}`)

    const out = process.env.MEMO_PROBE_OUT === 'none'
      ? null
      : path.resolve(process.env.MEMO_PROBE_OUT ?? path.join(here, 'memo-probe.out.txt'))
    if (out) {
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, lines.join('\n') + '\n', 'utf8')
      console.error(`memo-probe: raw output -> ${out}`)
    }
    return allPass ? 0 : 1
  } finally {
    if (home) fs.rmSync(home, { recursive: true, force: true })
  }
}

let code
try {
  code = await main()
} catch (error) {
  console.error(`memo-probe: the probe itself failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  code = 2
}
process.exit(code)
