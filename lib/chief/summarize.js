/**
 * "用人话总结" — one model request, streamed back as whole sentences.
 *
 * The browser cannot reach the model: the key, the provider choice and the
 * default-model selection all live on the Host. So the Host asks the model,
 * splits the answer on sentence boundaries as it arrives, and hands the browser
 * one sayable sentence at a time. The browser never sees a half sentence and
 * never waits for the whole answer (3.22.0).
 *
 * Two rules keep the speech usable:
 *
 *  - the length limit lives in the instruction *and* in a local clamp, because a
 *    model that ignores "300 字以内" would otherwise be read out in full;
 *  - a failure is a first-class outcome, not an exception: the caller falls back
 *    to reading the original text, so a broken model never turns the play button
 *    into a dead key.
 *
 * @module dsh-zhou/lib/chief/summarize
 */

import {
  SPEECH_SUMMARY_DEFAULTS,
  SPEECH_SUMMARY_PROMPT_TEMPLATE,
  isFishProvider,
  speechRoute,
} from './speech.js'

/** Where the length limit may sit. Wide enough for a long answer, short enough to hear. */
export const SUMMARY_CHARS = Object.freeze({ min: 40, max: 600 })

/** Characters that end a sentence for a reader, including the semicolon. */
export const SENTENCE_ENDINGS = '。！？；!?;\n'

/** How many code points a string holds (a surrogate pair counts once). */
function codepoints(text) {
  return Array.from(text).length
}

/**
 * Read the `summary` block with every default filled in.
 *
 * A missing block is a normal state: speech.json written before 3.22.0 has no
 * `summary` key and must keep working, so the defaults win silently there.
 *
 * @param {object} [config] - the normalized speech config.
 * @returns {{enabled: boolean, prompt: string, maxChars: number}}
 */
export function summarySettings(config) {
  const raw = config?.summary !== null && typeof config?.summary === 'object' ? config.summary : {}
  const enabled = raw.enabled === undefined ? SPEECH_SUMMARY_DEFAULTS.enabled : raw.enabled === true
  const text = typeof raw.prompt === 'string' && raw.prompt.trim() !== '' ? raw.prompt : SPEECH_SUMMARY_DEFAULTS.prompt
  /* A template without `{text}` would summarise nothing, so it falls back rather
     than sending the model a request that cannot mention the message. */
  const prompt = text.includes('{text}') ? text : SPEECH_SUMMARY_DEFAULTS.prompt
  const asked = typeof raw.maxChars === 'number' && Number.isFinite(raw.maxChars)
    ? Math.round(raw.maxChars)
    : SPEECH_SUMMARY_DEFAULTS.maxChars
  const maxChars = Math.min(SUMMARY_CHARS.max, Math.max(SUMMARY_CHARS.min, asked))
  return { enabled, prompt, maxChars }
}

/**
 * Fill the template in. `{maxChars}` and `{text}` are the only placeholders.
 *
 * @param {{prompt: string, maxChars: number}} settings
 * @param {string} text - the message being read out.
 * @returns {string}
 */
export function summaryPrompt(settings, text) {
  const template = typeof settings?.prompt === 'string' ? settings.prompt : SPEECH_SUMMARY_PROMPT_TEMPLATE
  const maxChars = typeof settings?.maxChars === 'number' ? settings.maxChars : SPEECH_SUMMARY_DEFAULTS.maxChars
  return template.split('{maxChars}').join(String(maxChars)).split('{text}').join(String(text ?? ''))
}

/**
 * Cut whatever has arrived so far into whole sentences.
 *
 * A sentence ends at `。！？；!?;` or a newline. Anything after the last boundary
 * comes back as `rest`, to be joined with the next delta — that is what makes a
 * cut across two chunks harmless. A run without any boundary is cut at
 * `maxChars` so one runaway sentence cannot grow without bound.
 *
 * @param {string} buffer
 * @param {{maxChars?: number}} [options]
 * @returns {{sentences: string[], rest: string}}
 */
export function splitSentences(buffer, options = {}) {
  const text = typeof buffer === 'string' ? buffer : ''
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.floor(options.maxChars) : 300
  const points = Array.from(text)
  const sentences = []
  let from = 0
  for (let index = 0; index < points.length; index += 1) {
    const char = points[index]
    const boundary = SENTENCE_ENDINGS.includes(char)
    if (!boundary && index - from + 1 < maxChars) continue
    const sentence = points.slice(from, index + 1).join('').trim()
    if (sentence !== '') sentences.push(sentence)
    from = index + 1
  }
  return { sentences, rest: points.slice(from).join('') }
}

/**
 * Clamp a finished answer to `maxChars` without cutting a word in half.
 *
 * Preference order: the last sentence boundary inside the limit, then the last
 * comma or space, then the raw cut. Chinese text has no spaces, so the boundary
 * search is what usually fires.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {{text: string, truncated: boolean}}
 */
export function clampToSentence(text, maxChars) {
  const value = typeof text === 'string' ? text : ''
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 300
  const points = Array.from(value)
  if (points.length <= limit) return { text: value, truncated: false }
  const head = points.slice(0, limit).join('')
  const soft = (candidates) => {
    let best = -1
    for (const char of candidates) best = Math.max(best, head.lastIndexOf(char))
    return best
  }
  const sentenceCut = soft('。！？；!?;\n')
  const wordCut = soft('，,、 ')
  /* The punctuation that ended the clause stays: a pause sounds like a pause, and
     a dropped comma reads as a missing breath. */
  const at = sentenceCut > limit / 3 ? sentenceCut + 1 : wordCut > limit / 3 ? wordCut + 1 : limit
  return { text: points.slice(0, at).join('').trim(), truncated: true }
}

/**
 * Which TTS route this voice uses. fish.audio answers whole clips, so its
 * sentences are said buffered; everything else can stream.
 *
 * @param {string} [voice]
 * @param {object} [config]
 * @returns {'stream'|'buffered'}
 */
export function summaryModeFor(voice, config) {
  try {
    return isFishProvider(speechRoute(config ?? {}, voice)?.provider) ? 'buffered' : 'stream'
  } catch (error) {
    return 'stream'
  }
}

/**
 * Ask the default model to say the message in plain words, sentence by sentence.
 *
 * `onSentence` is called once per complete sentence, in order, as soon as it is
 * known — the caller synthesises and starts playing while the model is still
 * writing. Nothing here throws: every failure comes back as `{ok:false, code}`.
 *
 * @param {object} input
 * @param {object} [input.llm] - the Host's `llm` service (`stream`).
 * @param {{provider: string, model: string}|undefined} input.selection
 * @param {string} input.text - the message being read out.
 * @param {{enabled: boolean, prompt: string, maxChars: number}} input.settings
 * @param {number} [input.maxChars] - overrides `settings.maxChars`.
 * @param {AbortSignal} [input.signal]
 * @param {(sentence: string) => (void|Promise<void>)} input.onSentence
 * @returns {Promise<{ok: boolean, code?: string, reason?: string, sentences?: number, chars?: number, truncated?: boolean, ms?: number}>}
 */
export async function streamSummary({ llm, selection, text, settings, maxChars, signal, onSentence }) {
  const startedAt = Date.now()
  const say = typeof onSentence === 'function' ? onSentence : () => {}
  if (llm === null || typeof llm !== 'object' || typeof llm.stream !== 'function') {
    return { ok: false, code: 'E_SUMMARY_NO_MODEL', reason: 'the Host has no llm service' }
  }
  if (selection === null || typeof selection !== 'object'
    || typeof selection.provider !== 'string' || selection.provider === ''
    || typeof selection.model !== 'string' || selection.model === '') {
    return { ok: false, code: 'E_SUMMARY_NO_MODEL', reason: 'the Host default model is unknown' }
  }
  const limit = Number.isFinite(maxChars) ? maxChars : summarySettings({ summary: settings }).maxChars
  const prompt = summaryPrompt(summarySettings({ summary: settings }), text)
  const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
  let buffer = ''
  let sentences = 0
  let chars = 0
  let truncated = false
  let failure = ''
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      messages,
      temperature: 0,
      signal,
      purpose: 'dsh-zhou/speech-summary',
    })) {
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        buffer += chunk.text
        const split = splitSentences(buffer, { maxChars: limit })
        buffer = split.rest
        for (const sentence of split.sentences) {
          const room = limit - chars
          if (room <= 0) { truncated = true; break }
          const piece = codepoints(sentence) > room ? clampToSentence(sentence, room) : { text: sentence, truncated: false }
          chars += codepoints(piece.text)
          sentences += 1
          await say(piece.text)
          if (piece.truncated) { truncated = true; break }
        }
        if (truncated) break
        continue
      }
      if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error') failure = 'E_SUMMARY_MODEL'
        else if (kind === 'aborted') failure = 'E_SUMMARY_ABORTED'
      }
    }
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted === true) failure = 'E_SUMMARY_ABORTED'
    else failure = 'E_SUMMARY_MODEL'
  }
  const tail = buffer.trim()
  if (failure === '' && tail !== '' && sentences === 0) {
    const piece = clampToSentence(tail, limit)
    chars += codepoints(piece.text)
    sentences += 1
    truncated = piece.truncated
    await say(piece.text)
  }
  /* Text the model wrote after the limit was reached is not said; say so. */
  if (failure === '' && sentences > 0 && buffer.trim() !== '') truncated = true
  const ms = Math.max(0, Date.now() - startedAt)
  if (failure !== '') return { ok: false, code: failure, reason: failure, sentences, chars, ms }
  if (sentences === 0) return { ok: false, code: 'E_SUMMARY_EMPTY', reason: 'the model said nothing', sentences: 0, chars: 0, ms }
  return { ok: true, sentences, chars, truncated, ms }
}
