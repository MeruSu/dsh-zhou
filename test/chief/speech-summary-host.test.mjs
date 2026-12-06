/**
 * 3.22.0: `/meru-speak/summary` — one model request, answered sentence by
 * sentence, with the mode named before the first sentence.
 *
 * The Host's llm service is a fake here: no network, no real model. What is
 * being pinned is the contract the browser reads — the event order, the mode,
 * the failure code — not the quality of any model's prose.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const speech = await import(pathToFileURL(join(root, 'lib', 'chief', 'speech.js')).href)
const summarize = await import(pathToFileURL(join(root, 'lib', 'chief', 'summarize.js')).href)
const host = await import(pathToFileURL(join(root, 'speak-host.js')).href)

function fakeRequest(body) {
  const req = {
    method: 'POST',
    destroy() {},
    on(event, fn) {
      if (event === 'data' && body !== undefined) setImmediate(() => fn(Buffer.from(JSON.stringify(body))))
      if (event === 'end') setImmediate(fn)
      return req
    },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
  return req
}

function fakeResponse() {
  const res = {
    statusCode: 200,
    headers: {},
    chunks: [],
    ended: false,
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers ?? {}); return this },
    write(value) { this.chunks.push(String(value)); return true },
    end(value) { if (value !== undefined) this.chunks.push(String(value)); this.ended = true; return this },
    on() {},
    setHeader() {},
    body() { return this.chunks.join('') },
    json() { return JSON.parse(this.body()) },
  }
  return res
}

/** SSE frames, parsed. */
function frames(text) {
  return text
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data: ')))
    .filter((line) => line !== undefined)
    .map((line) => JSON.parse(line.slice(6)))
}

async function* deltas(pieces, finish = { reason: { kind: 'stop' } }) {
  for (const piece of pieces) yield { type: 'text-delta', text: piece }
  yield { type: 'finish', reason: finish }
}

function mount({ llm, selection, config } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'zhou-summary-host-'))
  speech.readSpeechConfig({ home })
  const file = speech.speechConfigPath(home)
  writeFileSync(file, JSON.stringify({
    ...speech.SPEECH_DEFAULTS,
    enabled: true,
    apiKey: 'sk-summary-secret',
    ...(config ?? {}),
  }), 'utf8')
  process.env.DSH_HOME = home
  const routes = new Map()
  const services = new Map()
  if (llm !== undefined) services.set('llm', llm)
  if (selection !== undefined) services.set('agentDefaultModel', { currentSelection: () => selection })
  const ctx = {
    effect(fn) { fn(); return () => {} },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } },
    get(name, fallback) { return services.has(name) ? services.get(name) : fallback },
  }
  host.apply(ctx)
  return { routes, home, file }
}

async function callSummary(mounted, body) {
  const res = fakeResponse()
  await mounted.routes.get('/meru-speak/summary')(fakeRequest(body), res)
  return res
}

test('the mode is named before the first sentence, then the sentences, then the report', async () => {
  const llm = { stream: () => deltas(['风吹过', '麦田。雨停了。']) }
  const mounted = mount({ llm, selection: { provider: 'magpie', model: 'group/fuck' } })
  const res = await callSummary(mounted, { text: '原文很长。', voice: 'zh_female_qingxin' })
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'], /text\/event-stream/)
  const events = frames(res.body())
  assert.equal(events[0].mode, 'stream', 'the first event must name the mode')
  assert.deepEqual(events.filter((one) => typeof one.sentence === 'string').map((one) => one.sentence), ['风吹过麦田。', '雨停了。'])
  const done = events.find((one) => one.done === true)
  assert.equal(done.sentences, 2)
  assert.equal(done.provider, 'magpie')
  assert.equal(done.model, 'group/fuck')
  assert.equal(done.mode, 'stream')
})

test('a model that is not there reports a code instead of hanging the page', async () => {
  const mounted = mount({ selection: { provider: 'magpie', model: 'group/fuck' } })
  const res = await callSummary(mounted, { text: '原文。', voice: '' })
  const events = frames(res.body())
  assert.equal(events[0].mode, 'stream')
  const failure = events.find((one) => typeof one.error === 'string')
  assert.equal(failure.error, 'E_SUMMARY_NO_MODEL')
})

test('with the summary switched off the route answers plainly, without a stream', async () => {
  const mounted = mount({
    llm: { stream: () => deltas(['不该被调用']) },
    selection: { provider: 'magpie', model: 'group/fuck' },
    config: { summary: { enabled: false, prompt: 'x {text}', maxChars: 120 } },
  })
  const res = await callSummary(mounted, { text: '原文。', voice: '' })
  assert.match(res.headers['content-type'], /application\/json/)
  const body = res.json()
  assert.equal(body.ok, true)
  assert.equal(body.enabled, false)
  assert.deepEqual(body.sentences, [])
})

test('a fish voice is named as buffered before the first sentence', async () => {
  const llm = { stream: () => deltas(['一句话。']) }
  const mounted = mount({ llm, selection: { provider: 'magpie', model: 'group/fuck' }, config: { provider: 'fish' } })
  const res = await callSummary(mounted, { text: '原文。', voice: '叔叔' })
  const events = frames(res.body())
  assert.equal(events[0].mode, 'buffered')
  const done = events.find((one) => one.done === true)
  assert.equal(done.mode, 'buffered')
})

test('an old speech.json with no summary block gains the 120-char default without being rewritten', async () => {
  const mounted = mount({ llm: { stream: () => deltas(['一句话。']) }, selection: { provider: 'magpie', model: 'group/fuck' } })
  const file = mounted.file
  const before = JSON.parse(readFileSync(file, 'utf8'))
  delete before.summary
  writeFileSync(file, JSON.stringify(before), 'utf8')
  const text = readFileSync(file, 'utf8')
  const read = speech.readSpeechConfig({ home: mounted.home })
  assert.equal(read.config.summary.maxChars, 120)
  assert.match(summarize.summaryPrompt(read.config.summary, '正文'), /120字以内/, 'the default prompt states the limit in words')
  assert.equal(readFileSync(file, 'utf8'), text, 'reading must not rewrite the file')

  const res = await callSummary(mounted, { text: '原文。', voice: '' })
  const events = frames(res.body())
  assert.ok(events.some((one) => one.done === true), 'an old file still produces a summary')
})
