/**
 * `mps_emoji` — throw an emoji at the user, nothing more.
 *
 * The Host cannot draw: it resolves *which* emoji belongs to a Session and drops
 * one entry per pop into the mailbox below. The browser half polls
 * `GET /dsh-zhou/emoji`, takes everything waiting and animates it. That is the
 * same channel `mps_speak` uses for `/dsh-zhou/focus` — a route the page polls —
 * so there is one delivery story in this plugin, not two.
 *
 * Three numbers decide everything, and they are deliberately small:
 *
 *   - `EMOJI_MAX_COUNT` (99) is the most one request may ask for. Above that the
 *     call is refused with a message that names the limit, because "a thousand"
 *     is not a request this tool can honour quietly.
 *   - `EMOJI_ON_SCREEN` (37) is how many may be on the page at once. The browser
 *     enforces it; the mailbox does not need to know.
 *   - `EMOJI_CARRY` (3 × 37 = 111) is how many pops may be waiting for the page.
 *     Past that the oldest concern is irrelevant — the mailbox refuses the rest
 *     and the tool reports exactly how many it dropped.
 *
 * Every failure is loud in the receipt and silent on the page: a pop that never
 * appears is a cosmetic miss, and it must never make `mps_emoji` look broken.
 *
 * @module dsh-zhou/emoji
 */

export const EMOJI_PATH = '/dsh-zhou/emoji';

/** The most pops one `mps_emoji` call may ask for. */
export const EMOJI_MAX_COUNT = 99;

/** How many pops the page shows at the same time. */
export const EMOJI_ON_SCREEN = 37;

/** How many pops may wait for the page: three screens' worth. */
export const EMOJI_CARRY = EMOJI_ON_SCREEN * 3;

/** A pop older than this is not worth animating; the page discards it. */
export const EMOJI_FRESH_MS = 30000;

/**
 * The fallback faces, used when a Session's title carries no emoji of its own.
 * Twelve of them, all faces, because this tool is a nudge and not a decoration.
 */
export const FACE_POOL = Object.freeze([
  '😀', '😄', '😁', '🙂', '😉', '😊',
  '😎', '🤔', '😅', '😴', '🥳', '😇',
]);

/** Members of an emoji cluster: the pictographs, flags and keycap marks. */
const EMOJI_MARK = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u;

/**
 * One whole emoji, cluster by cluster, for runtimes without `Intl.Segmenter`.
 * The ZWJ branch is what keeps 👨‍👩‍👧 together instead of handing back 👨.
 */
const EMOJI_CLUSTER = /(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:[\uFE0E\uFE0F])?(?:\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:[\uFE0E\uFE0F])?(?:\p{Emoji_Modifier})?)*)/u;

/** The cached grapheme segmenter, or `undefined` where the runtime has none. */
let segmenter;

function graphemeSegmenter() {
  if (segmenter !== undefined) return segmenter;
  try {
    segmenter = typeof Intl === 'object' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null;
  } catch {
    segmenter = null;
  }
  return segmenter;
}

/**
 * The first emoji in a string, as one whole cluster, or `''`.
 *
 * A Session's title is user text: `👨‍👩‍👧 带娃写代码` must yield the family, not
 * the man, and `🛠️` must keep its variation selector so it renders as the tool
 * it is rather than a monochrome glyph.
 *
 * @param {unknown} text - the title (or anything else) to scan.
 * @returns {string} the first emoji cluster, or `''` when there is none.
 */
export function firstEmoji(text) {
  if (typeof text !== 'string' || text === '') return '';
  const splitter = graphemeSegmenter();
  if (splitter !== null) {
    for (const part of splitter.segment(text)) {
      if (typeof part?.segment === 'string' && EMOJI_MARK.test(part.segment)) return part.segment;
    }
    return '';
  }
  const match = text.match(EMOJI_CLUSTER);
  return match === null ? '' : match[0];
}

/**
 * One face from {@link FACE_POOL}.
 * @param {() => number} [rng] - injected for tests; `Math.random` by default.
 * @returns {string} a face.
 */
export function pickFace(rng = Math.random) {
  const at = Math.floor(Math.abs(Number(rng())) * FACE_POOL.length);
  return FACE_POOL[Math.min(FACE_POOL.length - 1, Number.isFinite(at) ? at : 0)];
}

/**
 * Which emoji this pop uses, in the order the task fixed: what the caller asked
 * for, then the first emoji in the target's title, then a random face.
 *
 * @param {object} input - the three candidates.
 * @param {unknown} [input.emoji] - an explicit emoji from the tool call.
 * @param {unknown} [input.title] - the target Session's title.
 * @param {() => number} [input.rng] - injection point for the random face.
 * @returns {string} never empty: the fallback is a face.
 */
export function resolveEmoji(input = {}) {
  const explicit = typeof input.emoji === 'string' ? input.emoji.trim() : '';
  if (explicit !== '') return Array.from(explicit).slice(0, 8).join('');
  const fromTitle = firstEmoji(input.title);
  if (fromTitle !== '') return fromTitle;
  return pickFace(input.rng);
}

/**
 * Validate the `count` argument.
 *
 * The declared schema already says `maximum: 99`, but the argument validator in
 * this plugin checks types only, so the ceiling has to be enforced here — a model
 * that sends 500 gets a sentence naming the limit, not 500 emoji.
 *
 * @param {unknown} value - the raw argument.
 * @returns {{ok: true, count: number}|{ok: false, code: string, message: string}}
 */
export function normalizeCount(value) {
  if (value === undefined || value === null) return { ok: true, count: 1 };
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return {
      ok: false,
      code: 'E_EMOJI_COUNT',
      message: `count must be a whole number between 1 and ${EMOJI_MAX_COUNT}; got ${JSON.stringify(value)}.`,
    };
  }
  if (value < 1) {
    return { ok: false, code: 'E_EMOJI_COUNT', message: `count must be at least 1; got ${value}.` };
  }
  if (value > EMOJI_MAX_COUNT) {
    return {
      ok: false,
      code: 'E_EMOJI_COUNT',
      message: `count is capped at ${EMOJI_MAX_COUNT} per request; asked for ${value}. Send fewer, or several calls.`,
    };
  }
  return { ok: true, count: value };
}

/**
 * Turn the arguments into the list of pops to resolve.
 *
 * `batch` is all-or-nothing: a malformed item refuses the whole call, because
 * half a batch would leave the caller unsure which pop it is looking at.
 *
 * @param {object} [args] - the tool arguments.
 * @returns {{ok: true, requests: object[]}|{ok: false, code: string, message: string}}
 */
export function expandRequests(args = {}) {
  const source = args !== null && typeof args === 'object' ? args : {};
  if (source.batch === undefined || source.batch === null) {
    const count = normalizeCount(source.count);
    if (!count.ok) return count;
    return { ok: true, requests: [{ sessionId: source.sessionId, emoji: source.emoji, count: count.count }] };
  }
  if (!Array.isArray(source.batch)) {
    return { ok: false, code: 'E_EMOJI_BATCH', message: 'batch must be an array of { sessionId?, emoji?, count? } objects.' };
  }
  if (source.batch.length === 0) {
    return { ok: false, code: 'E_EMOJI_BATCH', message: 'batch is empty; send at least one { sessionId?, emoji?, count? } item.' };
  }
  const requests = [];
  for (let index = 0; index < source.batch.length; index += 1) {
    const item = source.batch[index];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, code: 'E_EMOJI_BATCH', message: `batch[${index}] must be an object with sessionId, emoji or count.` };
    }
    const count = normalizeCount(item.count);
    if (!count.ok) return { ok: false, code: count.code, message: `batch[${index}]: ${count.message}` };
    requests.push({ sessionId: item.sessionId, emoji: item.emoji, count: count.count });
  }
  return { ok: true, requests };
}

/**
 * The mailbox the Host fills and the page drains.
 *
 * Reads are destructive on purpose: a pop is an animation, not a record. A page
 * that reloads therefore starts with an empty screen instead of replaying the
 * last minute of emoji, and a pop nobody looked at costs nothing to lose.
 *
 * @param {object} [options] - seams, all of them for tests.
 * @param {number} [options.carry] - how many pops may wait (default 111).
 * @param {number} [options.freshMs] - how long a waiting pop stays worth showing.
 * @param {() => number} [options.now] - clock.
 * @returns {{size: number, push: Function, take: Function}} the mailbox.
 */
export function createEmojiMailbox(options = {}) {
  const carry = Number.isInteger(options.carry) && options.carry > 0 ? options.carry : EMOJI_CARRY;
  const freshMs = Number.isFinite(options.freshMs) ? options.freshMs : EMOJI_FRESH_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const pending = [];
  let nextSeq = 1;

  const prune = () => {
    const cutoff = now() - freshMs;
    while (pending.length > 0 && pending[0].at < cutoff) pending.shift();
  };

  return {
    get size() { return pending.length },
    /**
     * Queue pops in order.
     * @param {Array<{sessionId?: string, emoji: string, at?: number}>} entries - pops.
     * @returns {{accepted: number, dropped: number, seq: number}} the receipt.
     */
    push(entries) {
      const list = Array.isArray(entries) ? entries : [];
      let accepted = 0;
      let dropped = 0;
      for (const entry of list) {
        if (entry === null || typeof entry !== 'object') { dropped += 1; continue }
        if (typeof entry.emoji !== 'string' || entry.emoji === '') { dropped += 1; continue }
        prune();
        if (pending.length >= carry) { dropped += 1; continue }
        pending.push({
          seq: nextSeq,
          sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
          emoji: entry.emoji,
          at: Number.isFinite(entry.at) ? entry.at : now(),
        });
        nextSeq += 1;
        accepted += 1;
      }
      return { accepted, dropped, seq: nextSeq - 1 };
    },
    /**
     * Hand over everything waiting, oldest first.
     * @returns {{seq: number, items: object[]}} the batch, and its high-water seq.
     */
    take() {
      prune();
      const items = pending.splice(0, pending.length);
      return { seq: items.length === 0 ? nextSeq - 1 : items[items.length - 1].seq, items };
    },
  };
}

/** The mailbox this Host process shares between the tool and the route. */
let shared;
export function emojiMailbox() {
  if (shared === undefined) shared = createEmojiMailbox();
  return shared;
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

/**
 * The route handler, kept out of `install` so a test can drive it with a fake
 * request instead of booting a Host.
 *
 * @param {object} mailbox - a mailbox from {@link createEmojiMailbox}.
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function emojiHandler(mailbox) {
  const box = mailbox ?? emojiMailbox();
  return async (req, res) => {
    const method = req?.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, code: 'E_EMOJI_METHOD', message: 'only GET is answered' });
      return;
    }
    const taken = box.take();
    sendJson(res, 200, { ok: true, seq: taken.seq, items: taken.items });
  };
}

/**
 * Register the route on the Host web server.
 * @param {object} ctx - plugin context providing `webServer`.
 * @param {object} [mailbox] - the mailbox to serve; defaults to this process's.
 * @returns {void}
 */
export function installEmojiRoute(ctx, mailbox = emojiMailbox()) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: EMOJI_PATH,
    handler: emojiHandler(mailbox),
  }));
}

/**
 * Throw an emoji without a tool call — the seam other Host tool modules import.
 *
 * A caller that already knows the title passes it; one that only has an id gets a
 * random face, which is the documented fallback anyway. Nothing here can throw:
 * a missing page or a full mailbox only changes the numbers in the answer.
 *
 * @param {object} [input] - what to throw, and at whom.
 * @param {string} [input.sessionId] - the Session this pop stands for.
 * @param {string} [input.emoji] - an explicit emoji.
 * @param {string} [input.title] - the target's title, for the title emoji.
 * @param {number} [input.count] - how many pops; 1..99.
 * @param {object} [options] - seams for tests.
 * @param {object} [options.mailbox] - the mailbox to fill.
 * @param {() => number} [options.rng] - random source for the fallback face.
 * @returns {{ok: boolean, emoji?: string, count?: number, queued?: number, dropped?: number, code?: string, message?: string}}
 */
export function notifyEmoji(input = {}, options = {}) {
  const count = normalizeCount(input?.count);
  if (!count.ok) return { ok: false, code: count.code, message: count.message };
  const mailbox = options.mailbox ?? emojiMailbox();
  const emoji = resolveEmoji({ emoji: input?.emoji, title: input?.title, rng: options.rng });
  const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : '';
  const entries = [];
  for (let index = 0; index < count.count; index += 1) entries.push({ sessionId, emoji });
  const pushed = mailbox.push(entries);
  return { ok: true, emoji, count: count.count, queued: pushed.accepted, dropped: pushed.dropped };
}
