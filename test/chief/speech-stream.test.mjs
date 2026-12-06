/**
 * 3.21.7: the streaming half of the provider call.
 *
 * A whole clip took 3.3 s for 45 characters (measured 2026-12-06), which is the
 * spinner the user kept seeing. `synthesizeStream` asks for PCM and hands every
 * chunk on as it lands; these tests pin the SSE parsing, because a chunk split
 * across two reads is the failure that would drop audio in the middle of a
 * sentence and never show up in a request-level test.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { synthesizeStream, SPEECH_STREAM } from '../../lib/chief/speech.js'

const config = {
  baseURL: 'https://example.invalid/v1',
  apiKey: 'test-key',
  model: 'mimo-v2.5-tts',
}

/** One SSE line carrying base64 audio, in the shape the provider uses. */
const line = (bytes) => `data: ${JSON.stringify({
  choices: [{ delta: { audio: { data: Buffer.from(bytes).toString('base64') } } }],
})}\n\n`

const streamOf = (parts, status = 200) => new Response(new ReadableStream({
  start(controller) {
    const encoder = new TextEncoder()
    for (const part of parts) controller.enqueue(encoder.encode(part))
    controller.close()
  },
}), { status })

const collect = async (fetchImpl, text = 'hello') => {
  const got = []
  const result = await synthesizeStream({
    config,
    text,
    voice: '冰糖',
    fetchImpl,
    onChunk: (bytes) => { got.push([...bytes]) },
  })
  return { result, got }
}

test('3.21.7: each SSE chunk reaches onChunk, in order', async () => {
  let seen = null
  const { result, got } = await collect(async (url, init) => {
    seen = { url, init }
    return streamOf([line([1, 2, 3]), line([4, 5]), 'data: [DONE]\n\n'])
  })
  assert.deepEqual(result, { ok: true, chunks: 2 })
  assert.deepEqual(got, [[1, 2, 3], [4, 5]])
  assert.equal(seen.url, 'https://example.invalid/v1/chat/completions')
  const body = JSON.parse(seen.init.body)
  assert.equal(body.stream, true)
  assert.equal(body.audio.format, 'pcm')
  assert.equal(body.audio.voice, '冰糖')
  // The provider rejects a user turn for TTS: HTTP 400 "messages must contain
  // an assistant role for TTS model" (verified against the live endpoint).
  assert.deepEqual(body.messages, [{ role: 'assistant', content: 'hello' }])
})

test('3.21.7: a chunk split across two reads is still one chunk, not lost', async () => {
  const whole = line([7, 8, 9, 10])
  const cut = Math.floor(whole.length / 2)
  const { result, got } = await collect(async () => streamOf([whole.slice(0, cut), whole.slice(cut)]))
  assert.equal(result.ok, true)
  assert.equal(result.chunks, 1)
  assert.deepEqual(got, [[7, 8, 9, 10]])
})

test('3.21.7: a stream with no audio fails instead of reporting success', async () => {
  const { result, got } = await collect(async () => streamOf(['data: [DONE]\n\n']))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_SPEAK_NO_AUDIO')
  assert.deepEqual(got, [])
})

test('3.21.7: an HTTP failure is reported, not thrown', async () => {
  const { result } = await collect(async () => new Response('nope', { status: 502 }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_SPEAK_HTTP')
  assert.equal(result.reason, 'HTTP 502')
})

test('3.21.7: malformed and empty data lines are skipped, the rest still plays', async () => {
  const { result, got } = await collect(async () => streamOf([
    'data: not json\n\n',
    'data: {"choices":[{"delta":{}}]}\n\n',
    line([5, 6]),
  ]))
  assert.equal(result.ok, true)
  assert.deepEqual(got, [[5, 6]])
})

test('3.21.7: the stream rate is the one the provider sends', () => {
  assert.equal(SPEECH_STREAM.sampleRate, 24000)
  assert.equal(SPEECH_STREAM.channels, 1)
})
