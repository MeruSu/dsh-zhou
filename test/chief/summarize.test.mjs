/**
 * 3.22.0: the words before the speech.
 *
 * Everything here is a pure function or a stream over an injected fake model —
 * no network, no TTS, no config file written.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const summarize = await import(pathToFileURL(join(root, 'lib', 'chief', 'summarize.js')).href)
const speech = await import(pathToFileURL(join(root, 'lib', 'chief', 'speech.js')).href)

const SETTINGS = { enabled: true, prompt: speech.SPEECH_SUMMARY_PROMPT_TEMPLATE, maxChars: 120 }

async function* chunks(pieces, finish = { reason: { kind: 'stop' } }) {
  for (const piece of pieces) yield { type: 'text-delta', text: piece }
  if (finish !== null) yield { type: 'finish', reason: finish.reason }
}

function fakeLlm(pieces, finish) {
  return { stream: () => chunks(pieces, finish) }
}

const SELECTION = { provider: 'magpie', model: 'group/fuck' }

test('the prompt states the limit in words, and a different limit reaches both the words and the cut-off', () => {
  const prompt = summarize.summaryPrompt(SETTINGS, '这是原文。')
  assert.match(prompt, /120字以内/)
  assert.match(prompt, /这是原文。/)
  assert.ok(!prompt.includes('{text}'), 'the placeholder must be gone once it is rendered')
  assert.ok(!prompt.includes('{maxChars}'))

  const sixty = summarize.summaryPrompt({ ...SETTINGS, maxChars: 60 }, '这是原文。')
  assert.match(sixty, /60字以内/)
  assert.ok(!sixty.includes('120'))
  assert.equal(summarize.summarySettings({ summary: { enabled: true, prompt: 'x {text}', maxChars: 60 } }).maxChars, 60)
})

test('a prompt without {text} falls back to the shipped template instead of sending nothing', () => {
  const settings = summarize.summarySettings({ summary: { prompt: '只输出摘要', maxChars: 120 } })
  assert.equal(settings.prompt, speech.SPEECH_SUMMARY_PROMPT_TEMPLATE)
  assert.match(summarize.summaryPrompt(settings, '正文'), /正文/)
})

test('sentences come out whole, and a trailing part waits for the next chunk', () => {
  const first = summarize.splitSentences('风吹过麦田。雨停', { maxChars: 120 })
  assert.deepEqual(first.sentences, ['风吹过麦田。'])
  assert.equal(first.rest, '雨停')
  const second = summarize.splitSentences(`${first.rest}了。`, { maxChars: 120 })
  assert.deepEqual(second.sentences, ['雨停了。'])
  assert.equal(second.rest, '')
})

test('one long run without punctuation is cut at the limit rather than kept forever', () => {
  const long = '啊'.repeat(300)
  const cut = summarize.splitSentences(long, { maxChars: 120 })
  assert.equal(cut.sentences.length, 2)
  assert.equal([...cut.sentences[0]].length, 120)
  const clamp = summarize.clampToSentence(long, 120)
  assert.equal([...clamp.text].length, 120)
  assert.equal(clamp.truncated, true)
})

test('a clamp prefers a sentence end, then a comma, then a hard cut', () => {
  assert.equal(summarize.clampToSentence('短句。后面这句会被砍掉', 5).text, '短句。')
  assert.equal(summarize.clampToSentence('前半句，后半句会被砍掉', 5).text, '前半句，')
  assert.equal(summarize.clampToSentence('没有标点的很长的一段', 3).text, '没有标')
})

test('the summary is assembled from the model and handed over sentence by sentence', async () => {
  const seen = []
  const result = await summarize.streamSummary({
    llm: fakeLlm(['风', '吹过麦田。雨停', '了。']),
    selection: SELECTION,
    text: '原文很长的一封信。',
    settings: SETTINGS,
    onSentence: (sentence) => seen.push(sentence),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(seen, ['风吹过麦田。', '雨停了。'])
  assert.equal(result.sentences, 2)
  assert.equal(result.chars, [...'风吹过麦田。雨停了。'].length)
  assert.equal(result.truncated, false)
})

test('the local limit caps what is said even if the model keeps writing', async () => {
  /* 40 is the smallest limit the config accepts, so this is the tightest cut a
     real speech.json can ask for. */
  const long = Array.from({ length: 20 }, () => '一句话。').join('')
  const result = await summarize.streamSummary({
    llm: fakeLlm([long]),
    selection: SELECTION,
    text: '原文。',
    settings: { ...SETTINGS, maxChars: 40 },
  })
  assert.equal(result.ok, true)
  assert.equal(result.truncated, true)
  assert.ok(result.chars <= 40, `said ${result.chars} characters`)
})

test('no model, no selection, model error, abort and empty answer each come back as a code', async () => {
  const base = { text: '原文。', settings: SETTINGS }
  assert.equal((await summarize.streamSummary({ ...base, llm: undefined, selection: SELECTION })).code, 'E_SUMMARY_NO_MODEL')
  assert.equal((await summarize.streamSummary({ ...base, llm: fakeLlm(['x']), selection: undefined })).code, 'E_SUMMARY_NO_MODEL')
  assert.equal((await summarize.streamSummary({ ...base, llm: fakeLlm(['x'], { reason: { kind: 'error' } }), selection: SELECTION })).code, 'E_SUMMARY_MODEL')
  assert.equal((await summarize.streamSummary({ ...base, llm: fakeLlm(['']), selection: SELECTION })).code, 'E_SUMMARY_EMPTY')
  /* A model stream that stops because the caller aborted reports that, not a
     model error: the page has to know the difference. */
  const controller = new AbortController()
  const aborting = {
    stream: async function* () {
      controller.abort()
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
      yield { type: 'text-delta', text: 'x' }
    },
  }
  const aborted = await summarize.streamSummary({ ...base, llm: aborting, selection: SELECTION, signal: controller.signal })
  assert.equal(aborted.code, 'E_SUMMARY_ABORTED')
})

test('a fish voice is buffered and every other voice streams', () => {
  assert.equal(summarize.summaryModeFor('叔叔', { provider: 'fish' }), 'buffered')
  assert.equal(summarize.summaryModeFor('zh_female_qingxin', { provider: 'xiaomi' }), 'stream')
  assert.equal(summarize.summaryModeFor('', {}), 'stream')
})
