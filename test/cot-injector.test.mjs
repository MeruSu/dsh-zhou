import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as cotEntry from '../cot-injector.js'
import {
  COT_HTTP_ROUTE,
  createCotHttpHandler,
  executeCotRuleManage,
  extractTurnContent,
  parseRulesConfig,
  RuleEngine,
  RuleStatsStore,
} from '../lib/cot-injector/index.js'

test('dsh-zhou/cot-injector exports apply, inject, and name', () => {
  assert.equal(cotEntry.name, 'dsh-cot-injector')
  assert.equal(typeof cotEntry.apply, 'function')
  assert.ok(Array.isArray(cotEntry.inject))
})

test('session/event wiring evaluates assistant text and injects at pre-step', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-zhou-cot-wire-'))
  try {
    const rulesPath = join(dir, 'rules.yaml')
    const statsPath = join(dir, 'data', 'rule-stats.json')
    const logPath = join(dir, 'logs', 'cot-injector.jsonl')
    writeFileSync(rulesPath, `
version: 1
rules:
  - id: local-proxy-65532
    description: "本机代理锁死 65532"
    priority: 100
    keywords: ["proxy", "7890"]
    source:
      type: inline
      content: "本机代理端口锁死在 65532"
`, 'utf8')
    const handlers = new Map()
    const agent = { id: 's1' }
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      on(name, fn) {
        if (!handlers.has(name)) handlers.set(name, [])
        handlers.get(name).push(fn)
        return () => {}
      },
      get(name) {
        return name === 'agents' ? { list: () => [agent] } : undefined
      },
      inject() {},
    }
    cotEntry.apply(ctx, { rulesPath, statsPath, logPath, hotReload: false })
    const emit = (name, ...args) => (handlers.get(name) ?? []).map((fn) => fn(...args))

    emit('agent/created', { agent })
    emit('session/event', { id: 's1' }, { type: 'turn/start', data: { turn: 1 } })
    emit('session/event', { id: 's1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'try proxy 7890' }] } } })
    emit('session/event', { id: 's1' }, { type: 'step/end', data: { turn: 1, step: 1 } })

    const stats = new RuleStatsStore({ filePath: statsPath })
    assert.equal(stats.getSummary([{ id: 'local-proxy-65532' }]).totalTriggers, 1)

    const [decision] = await Promise.all(emit('agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [] })))
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /dsh-cot-injector:start/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cot_rule_manage enforces single-rule guardrails and syncs with RuleStatsStore + HTTP /mute', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-zhou-cot-'))
  try {
    const rulesPath = join(dir, 'rules.yaml')
    const statsPath = join(dir, 'data', 'rule-stats.json')
    const yaml = `
version: 1
rules:
  - id: local-proxy-65532
    description: "本机代理锁死 65532"
    priority: 100
    keywords: ["proxy", "7890"]
    source:
      type: inline
      content: "本机代理端口锁死在 65532"
`
    writeFileSync(rulesPath, yaml, 'utf8')
    const parsed = parseRulesConfig(yaml)
    assert.equal(parsed.ok, true)

    const statsStore = new RuleStatsStore({ filePath: statsPath })
    const engine = new RuleEngine(parsed.config, { baseDir: dir, statsStore })
    const deps = { engine, statsStore, rulesPath }

    // Reject missing rule_id and overbroad trigger
    assert.equal(executeCotRuleManage({ action: 'update', content: 'x' }, deps).ok, false)
    assert.equal(executeCotRuleManage({ action: 'update', rule_id: 'local-proxy-65532', keywords: ['a'] }, deps).ok, false)

    // Update single rule + live evaluation
    const up = executeCotRuleManage({
      action: 'update',
      rule_id: 'local-proxy-65532',
      content: '本机代理端口固定 65532，走不通可试直连',
      test_cot: '尝试 7890 proxy 连接',
    }, deps)
    assert.equal(up.ok, true)
    assert.equal(up.test_result?.matched, true)

    const evalHit = engine.evaluate(extractTurnContent({ reasoning_content: 'try proxy 7890' }), {
      sessionId: 's1',
      turn: 1,
    })
    assert.equal(evalHit.matched.length, 1)
    assert.equal(statsStore.getSummary(engine.getConfig().rules).totalTriggers, 1)

    // Mute via HTTP prevents firing
    const handler = createCotHttpHandler({
      engine,
      reloader: null,
      statsStore,
      rulesPath,
      triggerBoundary: 'step',
      injectMode: 'pre-step',
    })
    const resp = await handler(new Request(`http://localhost${COT_HTTP_ROUTE}/mute`, {
      method: 'POST',
      headers: { 'x-cot-injector': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ ruleId: 'local-proxy-65532', muted: true }),
    }))
    assert.equal(resp.status, 200)

    const evalMuted = engine.evaluate(extractTurnContent({ reasoning_content: 'try proxy 7890' }), {
      sessionId: 's1',
      turn: 2,
    })
    assert.equal(evalMuted.matched.length, 0)
    assert.equal(evalMuted.skipped[0]?.reason, 'muted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
