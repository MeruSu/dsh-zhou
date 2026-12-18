/* 3.21.0 speech: configuration, the 300-codepoint rule, the provider call, the cache.

   Four groups, each pinned to the code that ships:
     1. speech.json  — first run writes the defaults, a bad value falls back, the
        file is never allowed to take the Host down, and a key is never echoed.
     2. text rules   — the cap is counted in code points, and a long text is
        refused with its real count instead of being cut.
     3. provider     — the request is OpenAI-shaped, the audio comes back base64,
        and every failure is a code rather than a throw.
     4. cache        — LRU, so the short report replayed right after itself is free. */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const speech = await import(pathToFileURL(join(root, 'lib', 'chief', 'speech.js')).href)
const exclusions = await import(pathToFileURL(join(root, 'lib', 'chief', 'backup-exclusions.js')).href)

function freshHome() {
  return mkdtempSync(join(tmpdir(), 'zhou-speech-'))
}

test('group 1: speech.json is written with the defaults on the first run, and only then', () => {
  const home = freshHome()
  const path = speech.speechConfigPath(home)
  assert.equal(existsSync(path), false, 'nothing exists before the first read')

  const first = speech.readSpeechConfig({ home })
  assert.equal(first.created, true)
  assert.equal(existsSync(path), true)
  const onDisk = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(onDisk, JSON.parse(JSON.stringify(speech.SPEECH_DEFAULTS)))
  assert.equal(onDisk.apiKey, '', 'the shipped key slot is empty, not missing')

  const second = speech.readSpeechConfig({ home })
  assert.equal(second.created, false, 'a second read does not rewrite the file')
})

test('group 1: a value of the wrong shape falls back to the default and warns once', () => {
  const home = freshHome()
  const path = speech.speechConfigPath(home)
  speech.readSpeechConfig({ home })
  writeFileSync(path, JSON.stringify({ hotCount: 'seven', queueLimit: 999, voice: '' }), 'utf8')

  const lines = []
  const warned = new Set()
  const read = speech.readSpeechConfig({ home, warn: (line) => lines.push(line), warned })
  assert.equal(read.config.hotCount, speech.SPEECH_DEFAULTS.hotCount, 'a string is not a count')
  assert.equal(read.config.queueLimit, 10, 'out of range is clamped, not refused')
  assert.equal(read.config.voice, speech.SPEECH_DEFAULTS.voice, 'an empty voice is not a voice')
  assert.equal(lines.length, 3, 'each unusable key is reported')

  speech.readSpeechConfig({ home, warn: (line) => lines.push(line), warned })
  assert.equal(lines.length, 3, 'the same key is never reported twice in one process')
})

test('group 1: broken JSON is defaults plus one warning, never an exception', () => {
  const home = freshHome()
  const path = speech.speechConfigPath(home)
  speech.readSpeechConfig({ home })
  writeFileSync(path, '{ not json', 'utf8')

  const lines = []
  const read = speech.readSpeechConfig({ home, warn: (line) => lines.push(line) })
  assert.deepEqual(read.config, speech.SPEECH_DEFAULTS)
  assert.equal(read.error, 'parse')
  assert.equal(lines.length, 1)
  assert.match(lines[0], /not valid JSON/)
})

test('group 1: a key of the wrong type is reported without its value', () => {
  const home = freshHome()
  const path = speech.speechConfigPath(home)
  speech.readSpeechConfig({ home })
  writeFileSync(path, JSON.stringify({ apiKey: { secret: 'sk-should-never-appear' } }), 'utf8')

  const lines = []
  speech.readSpeechConfig({ home, warn: (line) => lines.push(line) })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /apiKey = \(not a string\)/)
  assert.doesNotMatch(lines[0], /sk-should-never-appear/, 'a malformed key is still a secret')
})

test('group 2: the cap is counted in code points, so a rare Han character costs one', () => {
  assert.equal(speech.countCodepoints('𠮷'), 1, 'one character, two UTF-16 units')
  assert.equal(speech.countCodepoints('𠮷'.repeat(300)), 300)
  assert.equal('𠮷'.repeat(300).length, 600)
})

test('group 2: 300 is allowed and 301 is refused with its real count', () => {
  const config = { ...speech.SPEECH_DEFAULTS, enabled: true, apiKey: 'k' }
  const ok = speech.planSpeech({ text: '字'.repeat(300), config })
  assert.equal(ok.ok, true)
  assert.equal(ok.priority, 2, 'a plain call sits at priority 2')

  const tooLong = speech.planSpeech({ text: '字'.repeat(301), config })
  assert.equal(tooLong.ok, false)
  assert.equal(tooLong.code, 'E_SPEAK_TOO_LONG')
  assert.match(tooLong.message, /301/)
  assert.match(tooLong.message, /never truncates/)
})

test('group 2: urgent is priority 1, and a missing key or disabled switch has its own code', () => {
  const config = { ...speech.SPEECH_DEFAULTS, enabled: true, apiKey: 'k' }
  assert.equal(speech.planSpeech({ text: 'hi', urgent: true, config }).priority, 1)
  assert.equal(speech.planSpeech({ text: 'hi', config: { ...config, enabled: false } }).code, 'E_SPEAK_DISABLED')
  assert.equal(speech.planSpeech({ text: 'hi', config: { ...config, apiKey: '' } }).code, 'E_SPEAK_NO_KEY')
  assert.equal(speech.planSpeech({ text: '   ', config }).code, 'E_SPEAK_TEXT')
})

test('group 3: the provider gets an OpenAI-shaped body and the audio is decoded', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { audio: { data: Buffer.from('RIFF').toString('base64') } } }] }),
    }
  }
  const config = { ...speech.SPEECH_DEFAULTS, apiKey: 'secret-key' }
  const result = await speech.synthesize({ config, text: '你好', voice: '冰糖', fetchImpl })

  assert.equal(result.ok, true)
  assert.equal(result.bytes.toString(), 'RIFF')
  assert.equal(result.contentType, 'audio/mpeg')
  assert.equal(seen[0].url, 'https://api.xiaomimimo.com/v1/chat/completions')
  assert.equal(seen[0].init.headers.authorization, 'Bearer secret-key')
  const body = JSON.parse(seen[0].init.body)
  /* 3.21.2: assistant, not user. Xiaomi rejects `role: 'user'` with HTTP 400
     "messages must contain an assistant role for TTS model" (live check 2026-12-06). */
  assert.deepEqual(body.messages, [{ role: 'assistant', content: '你好' }])
  assert.deepEqual(body.audio, { format: 'mp3', voice: '冰糖' })
})

test('3.21.11: fish.audio gets /v1/tts, a model header, and the raw audio back', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init })
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name === 'content-type' ? 'audio/mpeg' : null) },
      arrayBuffer: async () => new Uint8Array([0x49, 0x44, 0x33]).buffer,
    }
  }
  const config = {
    ...speech.SPEECH_DEFAULTS,
    provider: 'fish',
    baseURL: 'https://api.fish.audio',
    model: 's3-pro-free',
    apiKey: 'secret-key',
    fish: { apiKey: 'secret-key', baseURL: 'https://api.fish.audio', model: 's3-pro-free', proxy: '' },
  }
  const result = await speech.synthesize({ config, text: '你好', voice: '蒋介石', fetchImpl })

  assert.equal(result.ok, true)
  assert.equal(result.bytes.toString(), 'ID3')
  assert.equal(result.contentType, 'audio/mpeg')
  assert.equal(seen[0].url, 'https://api.fish.audio/v1/tts')
  assert.equal(seen[0].init.headers.authorization, 'Bearer secret-key')
  assert.equal(seen[0].init.headers.model, 's3-pro-free')
  const body = JSON.parse(seen[0].init.body)
  assert.equal(body.text, '你好')
  assert.equal(body.reference_id, speech.SPEECH_FISH_VOICES['蒋介石'])
  assert.equal(body.format, 'mp3')
})

test('3.21.11: a voice name maps to a fish model id, an id passes through untouched', () => {
  assert.equal(speech.resolveVoice('fish', '蒋介石'), speech.SPEECH_FISH_VOICES['蒋介石'])
  assert.equal(speech.resolveVoice('fish', 'AD学姐'), '7f92f8afb8ec43bf81429cc1c9199cb1')
  assert.equal(speech.isFishVoice('AD学姐'), true)
  assert.equal(speech.resolveVoice('fish', '  '), speech.SPEECH_FISH_VOICES['蒋介石'])
  assert.equal(speech.resolveVoice('fish', '918a8277663d476b95e2c4867da0f6a6'), '918a8277663d476b95e2c4867da0f6a6')
  assert.equal(speech.resolveVoice('xiaomi', '冰糖'), '冰糖')
  assert.equal(speech.isFishProvider('FISH'), true)
  assert.equal(speech.isFishProvider('xiaomi'), false)
})

test('3.21.13: a fish voice routes one sentence to fish while the default stays xiaomi', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, init })
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name === 'content-type' ? 'audio/mpeg' : null) },
      arrayBuffer: async () => new Uint8Array([0x49, 0x44, 0x33]).buffer,
    }
  }
  const config = {
    ...speech.SPEECH_DEFAULTS,
    apiKey: 'xiaomi-key',
    fish: { apiKey: 'fish-key', baseURL: 'https://api.fish.audio', model: 's3-pro-free', proxy: '' },
  }
  const result = await speech.synthesize({ config, text: '你好', voice: '蒋介石', fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(seen[0].url, 'https://api.fish.audio/v1/tts')
  assert.equal(seen[0].init.headers.authorization, 'Bearer fish-key')
  assert.equal(JSON.parse(seen[0].init.body).reference_id, speech.SPEECH_FISH_VOICES['蒋介石'])

  assert.equal(speech.isFishVoice('蒋介石'), true)
  assert.equal(speech.isFishVoice('15a75b1a08be46f4a1f64b25bf54dd68'), true)
  assert.equal(speech.isFishVoice('冰糖'), false)
  assert.equal(speech.isFishVoice(''), false)
  const route = speech.speechRoute(config, '冰糖')
  assert.equal(route.provider, 'xiaomi')
  assert.equal(route.apiKey, 'xiaomi-key')
  assert.equal(speech.speechRoute(config, '蒋介石').provider, 'fish')
})

test('3.21.13: the fish block is normalized on its own, key included, bad shapes warned', () => {
  const good = speech.normalizeSpeechConfig({
    fish: { apiKey: 'fk', baseURL: 'https://api.fish.audio', model: 's3-pro-free', proxy: 'http://127.0.0.1:65532' },
  })
  assert.equal(good.config.provider, 'xiaomi')
  assert.equal(good.config.fish.apiKey, 'fk')
  assert.equal(good.config.fish.proxy, 'http://127.0.0.1:65532')
  assert.deepEqual(good.problems, [])

  const bad = speech.normalizeSpeechConfig({ fish: { apiKey: 7 } })
  assert.equal(bad.config.fish.apiKey, '')
  assert.equal(bad.problems[0].key, 'fish.apiKey')

  const wrong = speech.normalizeSpeechConfig({ fish: [] })
  assert.equal(wrong.problems[0].key, 'fish')
})

test('3.21.11: fish has no SSE path, and its failures still come back as codes', async () => {
  const stream = await speech.synthesizeStream({
    config: { ...speech.SPEECH_DEFAULTS, provider: 'fish', apiKey: 'k' },
    text: 'hi',
    voice: '蒋介石',
    onChunk: () => {},
  })
  assert.equal(stream.ok, false)
  assert.equal(stream.code, 'E_SPEAK_STREAM_UNSUPPORTED')

  /* The same rejection must come from the voice alone, on a xiaomi default. */
  const byVoice = await speech.synthesizeStream({
    config: { ...speech.SPEECH_DEFAULTS, apiKey: 'k' },
    text: 'hi',
    voice: '蒋介石',
    onChunk: () => {},
  })
  assert.equal(byVoice.code, 'E_SPEAK_STREAM_UNSUPPORTED')

  const config = { ...speech.SPEECH_DEFAULTS, provider: 'fish', apiKey: 'k' }
  const http = await speech.synthesize({
    config, text: 'hi', voice: '蒋介石',
    fetchImpl: async () => ({ ok: false, status: 402, text: async () => '{"message":"no credit"}' }),
  })
  assert.equal(http.code, 'E_SPEAK_HTTP')
  assert.match(http.reason, /402/)
  assert.match(http.reason, /no credit/)
})

test('3.21.15: fish goes direct unless the config asks for the environment', () => {
  const route = speech.speechRoute({ ...speech.SPEECH_DEFAULTS, fish: { ...speech.SPEECH_FISH_DEFAULTS } }, '蒋介石')
  assert.equal(route.proxy, '')
  const src = readFileSync(new URL('../../lib/chief/speech.js', import.meta.url), 'utf8')
  assert.ok(
    src.includes("configuredProxy === 'env' ? proxyForUrl(url) : configuredProxy"),
    'a proxy must be named by the config, or explicitly requested with "env"',
  )
})

test('3.21.11: a proxied host is tunnelled, a NO_PROXY host is not', () => {
  const env = { HTTPS_PROXY: 'http://127.0.0.1:65532', NO_PROXY: 'localhost, api.xiaomimimo.com' }
  assert.equal(speech.proxyForUrl('https://api.fish.audio/v1/tts', env), 'http://127.0.0.1:65532')
  assert.equal(speech.proxyForUrl('https://api.xiaomimimo.com/v1/tts', env), '')
  assert.equal(speech.proxyForUrl('https://api.fish.audio/v1/tts', { NO_PROXY: 'fish.audio' }), '')
  assert.equal(speech.proxyForUrl('https://api.fish.audio/v1/tts', { HTTPS_PROXY: '', HTTP_PROXY: '' }), '')
})

test('3.21.11: an explicit proxy in the config is accepted like any other string', () => {
  const { config, problems } = speech.normalizeSpeechConfig({ proxy: 'http://127.0.0.1:65532' })
  assert.equal(config.proxy, 'http://127.0.0.1:65532')
  assert.deepEqual(problems, [])
  assert.equal(speech.normalizeSpeechConfig({ proxy: 8080 }).config.proxy, '')
})

test('group 3: every provider failure is a code, not a throw', async () => {  const config = { ...speech.SPEECH_DEFAULTS, apiKey: 'k' }
  const http = await speech.synthesize({
    config, text: 'hi', voice: 'v',
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  })
  assert.equal(http.code, 'E_SPEAK_HTTP')
  assert.match(http.reason, /503/)

  const noAudio = await speech.synthesize({
    config, text: 'hi', voice: 'v',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [] }) }),
  })
  assert.equal(noAudio.code, 'E_SPEAK_NO_AUDIO')

  const boom = await speech.synthesize({
    config, text: 'hi', voice: 'v',
    fetchImpl: async () => { throw new Error('socket hang up') },
  })
  assert.equal(boom.code, 'E_SPEAK_NETWORK')
  assert.match(boom.reason, /socket hang up/)
})

test('group 4: the cache is LRU, so a repeat right after reuse is free', async () => {
  const cache = speech.makeSpeechCache(2)
  const key = (text) => speech.speechCacheKey(text, 'v', 'mp3')
  cache.set(key('a'), { bytes: Buffer.from('a'), contentType: 'audio/mpeg' })
  cache.set(key('b'), { bytes: Buffer.from('b'), contentType: 'audio/mpeg' })
  assert.equal(cache.get(key('a')).bytes.toString(), 'a', 'hit')
  cache.set(key('c'), { bytes: Buffer.from('c'), contentType: 'audio/mpeg' })
  assert.equal(cache.get(key('b')), undefined, 'b was the least recently used')
  assert.ok(cache.get(key('a')), 'a survived because it was used after b')
  assert.equal(cache.size, 2)
})

test('group 4: the cache key cannot be forged by joining two fields', () => {
  const one = speech.speechCacheKey('ab', 'c', 'mp3')
  const two = speech.speechCacheKey('a', 'bc', 'mp3')
  assert.notEqual(one, two, 'NUL separators keep the fields apart')
})

test('3.21.0: the backup list names speech.json, and matches on the absolute path only', () => {
  const home = mkdtempSync(join(tmpdir(), 'speech-excl-'))
  assert.deepEqual(exclusions.BACKUP_EXCLUSION_PATHS, ['dsh-zhou/speech.json', 'dsh-zhou/mcp.json'])
  const mine = exclusions.isBackupExcluded(home, join(home, 'dsh-zhou', 'speech.json'))
  assert.equal(mine.excluded, true)
  assert.match(mine.why, /apiKey/)
  // The tail alone is not enough: another tree's speech.json must NOT be excluded.
  const elsewhere = exclusions.isBackupExcluded(home, join(home, 'other', 'dsh-zhou', 'speech.json'))
  assert.equal(elsewhere.excluded, false)
})
