/* 3.21.0 浏览器半边：打断判据与热度判据都是纯函数，用真 client.js 跑。

   client.js 是单文件 __ModuleLoader__ 产物，所以这里照 message-body.test.mjs 的
   办法：把沙箱里的 window/document 摆够，载入真文件，取 factory 返回的
   module.exports.speech。这样测的是发布出去的那份代码，不是副本。

   三组：优先级 / 打断（静音谷 cut、窗口到期 fade、同级不许抢）/ 热度（只认真人）。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function loadClientHalf() {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const document = {
    createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, setAttribute() {}, addEventListener() {} }),
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  const window = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
  }
  let captured
  window.__ModuleLoader__ = { load: (entry) => { captured = entry } }
  const sandbox = {
    window,
    document,
    localStorage: window.localStorage,
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(captured, 'client.js must register itself with __ModuleLoader__')
  const react = {
    createElement: () => null,
    Fragment: 'Fragment',
    useEffect() {},
    useState: (value) => [value, () => {}],
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
    useSyncExternalStore: () => undefined,
  }
  return captured.factory((spec) => (spec === 'react' ? react : {}))
}

const client = loadClientHalf()
const speech = client.speech
assert.ok(speech, 'client.js must export the speech helpers')

test('priority: an urgent call outranks a play button, which outranks auto reading', () => {
  assert.ok(speech.priorityOf('urgent') < speech.priorityOf('button'))
  assert.ok(speech.priorityOf('button') < speech.priorityOf('auto'))
  assert.equal(speech.priorityOf('urgent'), 1)
  assert.equal(speech.priorityOf('button'), 2.5)
  assert.equal(speech.priorityOf('auto'), 3)
  assert.equal(speech.priorityOf(undefined), 2, 'a plain mps_speak call is 2')
})

test('canInterrupt: only a smaller number — a more important clip — may cut', () => {
  assert.equal(speech.canInterrupt(2.5, 2), true, 'an ordinary report cuts a play-button reading')
  assert.equal(speech.canInterrupt(2.5, 1), true, 'urgent cuts anything')
  assert.equal(speech.canInterrupt(2, 2), false, 'the same priority never cuts itself')
  assert.equal(speech.canInterrupt(undefined, 1), false, 'nothing playing means nothing to cut')
})

/* 3.21.8：用户点播放键，就是要听这一条。
   以前点击只算 2.5 级，和正在播的那条同级——于是排在后面等，用户看到的是
   「点了另一个没反应」。点击是用户自己的手，必须立刻结束当前那句，包括另一个点击。 */
test('a click ends whatever is playing, including another click', () => {
  assert.equal(speech.canInterrupt(2, 2.5, 'button'), true, 'a click cuts an ordinary report')
  assert.equal(speech.canInterrupt(2.5, 2.5, 'button'), true, 'a second click takes over the first')
  assert.equal(speech.canInterrupt(3, 2.5, 'button'), true, 'a click cuts an auto-read')
  assert.equal(speech.canInterrupt(undefined, 2.5, 'button'), false, 'nothing playing means nothing to cut')
  // 自动朗读与工具播报之间的老规矩不变：同级排队，不许互相抢。
  assert.equal(speech.canInterrupt(3, 3), false, 'two auto-reads never fight')
})

/* 采样是 RMS 振幅；-45 dBFS 的底线对应 0.0056 左右。 */
const QUIET = 0.001
const LOUD = 0.5

function plan(samples, { elapsedMs = 100, playingPriority = 2.5, incomingPriority = 2 } = {}) {
  return speech.planInterrupt({
    playingPriority,
    incomingPriority,
    samples,
    elapsedMs,
    windowMs: 2000,
    silenceDb: -45,
    consecutive: 3,
  })
}

test('planInterrupt: three quiet samples in a row cut immediately', () => {
  assert.equal(plan([LOUD, QUIET, QUIET, QUIET]), 'cut')
  assert.equal(plan([QUIET, QUIET, QUIET], { elapsedMs: 0 }), 'cut', 'no need to wait out the window')
})

test('planInterrupt: two quiet samples are not a valley', () => {
  assert.equal(plan([QUIET, QUIET, LOUD]), 'wait', 'only two in a row')
  assert.equal(plan([QUIET, QUIET, 0.01]), 'wait', 'the third is above the floor')
  assert.equal(plan([]), 'wait', 'no samples yet means no evidence of silence')
})

test('planInterrupt: the window running out fades, and an equal priority never gets cut', () => {
  assert.equal(plan([LOUD, LOUD, LOUD], { elapsedMs: 2000 }), 'fade')
  assert.equal(plan([LOUD, LOUD, LOUD], { elapsedMs: 1999 }), 'wait')
  assert.equal(plan([QUIET, QUIET, QUIET], { playingPriority: 2, incomingPriority: 2 }), 'reject')
  assert.equal(plan([LOUD], { elapsedMs: 3000, playingPriority: 2, incomingPriority: 2 }), 'reject')
})

test('pickShortReport: strips code fences and links, keeps the first sentence, caps the length', () => {
  assert.equal(speech.pickShortReport('先说结论：三件事都做完了。后面还有细节。', 60), '先说结论：三件事都做完了。')
  assert.equal(speech.pickShortReport('\`\`\`js\nconst a = 1\n\`\`\`\n正文一句。', 60), '正文一句。')
  const long = speech.pickShortReport('一'.repeat(200), 40)
  assert.ok(Array.from(long).length <= 41, 'capped, with room for the ellipsis')
  assert.match(long, /…$/)
  assert.equal(speech.pickShortReport('', 40), '')
})

test('3.21.0: the play button and auto reading ask the Host, not the snapshot', () => {
  // The snapshot's node shape is the Host's business: it carries `data`, so the
  // old readers (`node.blocks`, `node.author`) were always empty. Text and the
  // hot verdict now come from the Session ledger over these two routes.
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.match(source, /speechTextFor = async \(sessionId, messageId\)/)
  assert.match(source, /['`]message\?session=\$\{encodeURIComponent\(sessionId\)\}/)
  // 3.21.3: the hot verdict rides on the global "what is new" question instead.
  assert.doesNotMatch(source, /node\.blocks/)
  assert.doesNotMatch(source, /node\.author/)
})
test('3.21.0: the preemption request is actually wired into the sampler', () => {
  // The pure functions above can all pass while nothing calls them — that is
  // exactly the bug this test exists for. These three call sites are the whole
  // chain: enqueue registers the request, the sampler asks once per frame, and
  // the window timer forces a verdict when the audio never goes quiet.
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.match(source, /setTimeout\(\(\) => speechWatchPreemption\(true\)/)
  assert.match(source, /speechWatchPreemption\(false\)\s*\n\s*speech\.raf = requestAnimationFrame\(tick\)/)
  assert.match(source, /speechPreempt\(action\)/)
  assert.match(source, /speech\.preempt = \{/)
})


test('3.21.3: newestOf keeps one answer per Session, the newest one', () => {
  const items = [
    { sessionId: 's-a', messageId: 'a-1', at: 1765000000000, text: '旧' },
    { sessionId: 's-b', messageId: 'b-1', at: 1765000300000, text: '较新' },
  ]
  assert.equal(speech.newestOf(items).messageId, 'b-1')
  assert.equal(speech.newestOf([]), undefined)
  assert.equal(speech.newestOf(undefined), undefined)
  assert.equal(speech.newestOf([{ messageId: 'x', at: 1 }, { messageId: 'y', at: 'nope' }]).messageId, 'x')
})

test('3.21.3: the memory cache key separates message, voice and model', () => {
  const one = speech.cacheKey('m-1', 'zh_female_qingxin', 'mimo-v2.5-tts')
  assert.equal(one, speech.cacheKey('m-1', 'zh_female_qingxin', 'mimo-v2.5-tts'))
  assert.notEqual(one, speech.cacheKey('m-2', 'zh_female_qingxin', 'mimo-v2.5-tts'))
  assert.notEqual(one, speech.cacheKey('m-1', 'zh_male_shaonianzixin', 'mimo-v2.5-tts'))
  assert.notEqual(one, speech.cacheKey('m-1', 'zh_female_qingxin', 'another-model'))
})

test('3.21.3: the cache holds eight clips and drops the oldest, not the newest', () => {
  const cache = new Map()
  for (let index = 0; index < 8; index += 1) {
    assert.equal(speech.clipStore(cache, 'k' + index, 'url-' + index, 8).length, 0)
  }
  // Touching an old key must make it young again: the next eviction takes k1.
  speech.clipStore(cache, 'k0', 'url-0', 8)
  const evicted = speech.clipStore(cache, 'k8', 'url-8', 8)
  assert.equal(evicted.length, 1)
  assert.equal(evicted[0], 'url-1')
  assert.equal(cache.has('k0'), true)
  assert.equal(cache.has('k1'), false)
  assert.equal(cache.size, 8)
})

test('3.21.3: the player reads the cache before it asks for a clip, and the driver is global', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const play = source.slice(source.indexOf('const speechPlay = '), source.indexOf('const speechPump = '))
  assert.ok(play.includes('speechClipGet(cacheKey)'), 'speechPlay must read the clip cache')
  assert.ok(
    play.indexOf('speechClipGet(cacheKey)') < play.indexOf("fetch(SPEECH_BASE + 'synthesize'"),
    'the cache read must come before the network call',
  )
  assert.ok(play.includes("speechClipPut(cacheKey, url)"), 'a fresh clip must be kept')
  // 自动朗读不能在消息组件的 useEffect 里：那正是「会话外不播」的根因。
  const action = source.slice(source.indexOf('const SpeechAction = '), source.indexOf('const installSpeechMenu = '))
  assert.equal(action.includes('speechHotFor'), false, 'auto reading must not live in the message component')
  assert.ok(source.includes('speechNewStart()'), 'the global driver must be started by apply()')
  assert.ok(source.includes('new?since='), 'the driver must ask for what is new since a timestamp')
  // 播放键必须能自己找到会话，槽位只给 messageId。
  assert.ok(action.includes('speechResolveSession(messageId)'), 'the button must resolve its own Session')
  assert.ok(source.includes('owner?message='), 'resolution goes through the owner route')
  assert.ok(source.includes("diag('speech-session-resolved'"), 'resolution must leave a trace in diag.jsonl')
  // 每一次点击都要留痕、每一次失败都要出声（不能只是转圈然后安静）。
  assert.ok(source.includes("diag('speech-click'"), 'a click must leave a trace with the ids it used')
  assert.ok(source.includes('AbortController'), 'a Host call must not be able to hang the button forever')
  assert.ok(action.includes('这条消息读不到原文'), 'an empty read must be visible, not silent')
  // 先读页面内存里的原文，再考虑问宿主；顺序倒了就是白跑一趟磁盘。
  assert.ok(action.indexOf('speechTextInMemory(target, messageId)') < action.indexOf('await speechTextFor(target, messageId)'), 'the in-memory read must come first')
})

/* 3.21.5：空文本不是终点。槽位给的是投影里的 messageId，能不能读回原文由账本决定，
   两者对不上时第一读就是空——这时要去问 owner 路由，第二次空才是真的没话说。
   用户看到的“一直转圈然后没声音”正是这条路径没有第二步、也没有出口。 */
test('fetchPlan: an empty first read asks the owner, a second empty read gives up', () => {
  assert.equal(speech.fetchPlan({ session: 's1', hasText: true, ownerTried: false }), 'play')
  assert.equal(speech.fetchPlan({ session: 's1', hasText: false, ownerTried: false }), 'owner')
  assert.equal(speech.fetchPlan({ session: 's1', hasText: false, ownerTried: true }), 'fail')
  assert.equal(speech.fetchPlan({ session: '', hasText: false, ownerTried: false }), 'owner')
  assert.equal(speech.fetchPlan({ session: '', hasText: true, ownerTried: true }), 'play')
})

/* 点一条消息要读的，就是屏幕上那条消息：页面订阅着自己的事件，原文在内存里，
   不必去翻账本。账本只在消息已经滑出已加载窗口时才用得上。 */
const entry = (id, content) => ({
  type: 'event',
  event: { type: 'assistant/message', data: { message: { role: 'assistant', id, content } } },
})

test('textFromEntries reads the sentence the user pointed at, and only its text blocks', () => {
  const entries = [
    entry('m1', [{ type: 'reasoning', text: '想一想' }, { type: 'text', text: '第一句' }]),
    { type: 'transient', event: { type: 'assistant/live-chunk' } },
    entry('m2', [{ type: 'tool-call', name: 'read' }]),
    entry('m3', [{ type: 'text', text: '上半' }, { type: 'tool-call', name: 'grep' }, { type: 'text', text: '下半' }]),
  ]
  assert.equal(speech.textFromEntries(entries, 'm1'), '第一句')
  assert.equal(speech.textFromEntries(entries, 'm2'), '', 'a tool-only step has nothing to say')
  assert.equal(speech.textFromEntries(entries, 'm3'), '上半\n下半')
  assert.equal(speech.textFromEntries(entries, 'nope'), '')
  assert.equal(speech.textFromEntries([], 'm1'), '')
  assert.equal(speech.textFromEntries(undefined, 'm1'), '')
})

/* 3.21.7：点击的第一帧就要动，不能是转圈。
   转圈等于“我在等整段 mp3”，而整段合成 45 个字要 3.3 秒、长消息更久；
   按钮应该立刻切到自己的跳动条，声音从 PCM 流里一片一片接上来。 */
test('the play button animates on the click and never shows a spinner', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.ok(!source.includes("className: 'mzs-speech-spin'"), 'the spinner must not be rendered any more')
  assert.ok(source.includes('SpeechIcon(state !== \'idle\')'), 'the idle icon must become the moving bars while pending or playing')
  assert.ok(source.includes("state === 'idle' ? '' : ' is-playing'"), 'the moving style must cover the pending state')
  /* 3.21.9：等待态是共享的 `speech.pending`，不是每个按钮自己的 busy 布尔。
     各管各的标志时，被抢占的按钮会一直亮着，看起来像“所有消息都在播放”。 */
  assert.ok(source.includes("speech.pending === messageId"), 'the pending state must be read from the one shared player')
  assert.ok(!source.includes('setBusy('), 'no per-button busy flag may come back')
})

test('a click cuts at once instead of waiting for the 2 s window', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const enqueue = source.slice(source.indexOf('const speechEnqueue = (entry) =>'), source.indexOf('const speechWatchPreemption'))
  assert.ok(enqueue.includes("item.source === 'button'"), 'the click must be recognised at enqueue time')
  assert.ok(enqueue.includes('speechStopCurrent()'), 'a click stops whatever is playing, streamed or not')
  assert.ok(enqueue.indexOf('speechStopCurrent()') < enqueue.indexOf('speechWatchPreemption(true)'), 'the stop happens before the waiting path')
  /* 点自己那条＝停：同一个键按下去如果只是从头重播，用户就没有办法让它安静。 */
  const action = source.slice(source.indexOf('const click = () => {'), source.indexOf("return e('button'"))
  assert.ok(action.includes('speech.current.messageId === messageId'), 'the same button must act as a stop')
  assert.ok(action.indexOf('speechStopCurrent()') < action.indexOf('void (async'), 'the stop happens before any lookup')
})

test('a click streams the sentence instead of waiting for one whole clip', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const play = source.slice(source.indexOf('const speechPlay = async (item) =>'), source.indexOf('const speechPump = async'))
  assert.ok(play.includes('await speechPlayStream(item, token)'), 'streaming must be tried first')
  assert.ok(play.indexOf('await speechPlayStream(item, token)') < play.indexOf("SPEECH_BASE + 'synthesize'"), 'the whole-clip route is the fallback, not the path')
  assert.ok(!source.includes('speechWarm('), 'a click must not pay for a second full synthesis')
  assert.ok(source.includes("SPEECH_BASE + 'stream'"), 'the browser must talk to the streaming route')
  assert.ok(source.includes('const SPEECH_PCM_RATE = 24000'), 'PCM scheduling rate must match what the provider sends')
  assert.ok(source.includes('createBufferSource'), 'chunks must be scheduled on one AudioContext, back to back')
})

/* 3.21.9：只有一个声音。用户连点三条消息时，被切掉的那条曾经在流里刚断开就
   走“整段 mp3”的回退，于是自己又活过来，和新点的那条一起说 —— 听上去就是
   “切了几次就不行了”。台词 `token` 是这一句的身份，丢了身份的播放只能退场。 */
test('a cut sentence never comes back through the whole-clip fallback', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const stream = source.slice(source.indexOf('const speechPlayStream = async'), source.indexOf('const speechPlay = async'))
  assert.ok(stream.includes("if (abort.signal.aborted || speech.token !== token) return 'aborted'"), 'an aborted stream reports itself as aborted')
  assert.ok(stream.includes("if (speech.token !== token || abort.signal.aborted) return 'aborted'"), 'so does one that lost ownership while its buffers played')
  const play = source.slice(source.indexOf('const speechPlay = async'), source.indexOf('const speechPump = async'))
  assert.ok(play.includes("if (streamed === 'played' || streamed === 'aborted') return"), 'an aborted stream must not fall through to the mp3 route')
  const fallback = play.slice(play.indexOf("SPEECH_BASE + 'synthesize'"))
  assert.ok(fallback.includes('if (speech.token !== token) return'), 'a stale play must not fetch or start a clip')
  assert.ok(play.indexOf('if (speech.token !== token)') < play.indexOf('const audio = new Audio(url)'), 'ownership is checked before an <audio> is created')
})

/* 3.21.10：按一下 = 一个决定。播放中点自己那条＝终止，终止就停在那儿；
   再按一下才是重新从头念。不能“按一下先停再自己接上”，也不能把一次物理按键
   读成两次（指针事件 + click），否则终止会被自己的重播盖掉。 */
test('a press while playing stops and stays stopped; the next press starts over', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const action = source.slice(source.indexOf('const click = () => {'), source.indexOf("return e('button'"))
  const stopAt = action.indexOf('speech-click-stop')
  assert.ok(stopAt > 0, 'the stop must leave a trace, so a report of "it restarted" is diagnosable')
  assert.ok(action.indexOf('speechStopCurrent()') > stopAt, 'the traced branch is the one that stops')
  assert.ok(action.indexOf('return', stopAt) > stopAt, 'the stop branch returns: it must not fall through to a new play')
  assert.ok(action.indexOf('speechStopCurrent()') < action.indexOf('void (async'), 'the stop happens before any lookup')
  assert.ok(action.includes('messageId === speech.lastClickId'), 'a repeated press of the same button must be debounced')
  assert.ok(
    action.indexOf('now - speech.lastClickAt < 250') < action.indexOf('speech.current.messageId === messageId'),
    'the debounce runs before the toggle decides anything',
  )
})

test('the stop is real for both kinds of playback', () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const stop = source.slice(source.indexOf('const speechStopCurrent = '), source.indexOf('const speechPendingSet = '))
  assert.ok(stop.includes('speech.token += 1'), 'stopping takes ownership away from the play in flight')
  assert.ok(stop.includes('speech.pcmStop()'), 'scheduled PCM must be silenced')
  assert.ok(stop.includes('audio.pause()'), 'a whole clip must be paused')
  assert.ok(stop.includes("speechReport(current, 'interrupted'"), 'a cut sentence is reported as interrupted, not played')
  assert.ok(source.includes('speechPendingClear(messageId)'), 'a failed click must clear its own pending state')
})

test('the summary is asked for before any sound, and a sentence reports once', async () => {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  assert.ok(source.includes("SPEECH_BASE + 'summary'"), 'the browser must ask the Host to summarise')
  const play = source.slice(source.indexOf('const speechPlay = async (item) => {'), source.indexOf('const speechPlayBuffered'))
  const called = play.indexOf('await speechSummarise(item, token)')
  const streamed = play.indexOf('const streamed = await speechPlayStream(item, token)')
  assert.ok(called > 0 && streamed > called, 'the summary is asked for before the first clip starts')
  assert.ok(play.includes("if (summarised === 'played' || summarised === 'aborted') return"), 'a summary that played is not played again')
  const summary = source.slice(source.indexOf('const speechSummarise = async'), source.indexOf('const speechPlay = async'))
  assert.ok(summary.includes("diag('speech-summary'"), 'a summary leaves a trace with its numbers')
  assert.ok(summary.includes("diag('speech-summary-failed'"), 'a failed summary leaves a different trace')
  assert.ok(summary.includes('report: false'), 'each sentence plays without reporting the whole item')
  /* 3.22.0: a sentence is played from a copy that carries its own text, so the
     copy must name the button's item as the identity to compare against —
     otherwise `speech.current !== item` reads as "interrupted" and the second
     sentence never plays. */
  assert.ok(summary.includes('identity: item'), 'a sentence copy keeps the original item as its identity')
  assert.ok(
    source.includes('options.identity === undefined ? item : options.identity'),
    'speechPlayStream must compare against the identity it was given',
  )
  assert.ok(summary.includes("item.text = summaryText.trim()"), 'a buffered provider gets the whole summary as one text')
  assert.ok(source.includes('speechSummarise(item, token)'), 'both the button and auto reading reach the same path')
})
