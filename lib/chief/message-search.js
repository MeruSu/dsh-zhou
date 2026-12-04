const THINK_CHARS = 400;
const PARAM_CHARS = 300;
const DETAIL_CHARS = 120;
const MAX_STEPS = 20;

/** Cut to `limit` characters and say how much was left out. */
function cut(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}…+${value.length - limit}字符`;
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/u, 1)[0] ?? '';
}

function textBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block !== null && typeof block === 'object')
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function argumentsOf(block) {
  const raw = block?.arguments ?? block?.input ?? block?.args;
  if (typeof raw === 'string') return raw;
  if (raw === undefined) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

/** One call line: `〔调用〕→ name(args)`. */
function callLine(name, raw) {
  return `〔调用〕→ ${String(name ?? '(unknown)')}(${cut(raw, PARAM_CHARS)})`;
}

/** The id a tool-call block or a `tool/call` event carries, if any. */
function callIdOf(block) {
  const id = block?.id ?? block?.toolCallId ?? block?.tool_call_id ?? block?.callId;
  return typeof id === 'string' && id !== '' ? id : '';
}

/**
 * The steps inside one assistant message, in block order.
 *
 * A block list like `[reasoning, tool-call, text]` is the real shape: the
 * thinking and the calls belong to the message that produced them, so they are
 * read from here rather than from separate events.
 * @param {object} message - `data.message`.
 * @returns {{steps: string[], text: string, calls: string[]}} steps, reply text, call ids.
 */
function stepsOfMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  const steps = [];
  const calls = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '') {
      steps.push(`〔思考〕${cut(block.text, THINK_CHARS)}`);
      continue;
    }
    if ((block.type === 'tool-call' || block.type === 'tool_call') && block.name !== undefined) {
      steps.push(callLine(block.name, argumentsOf(block)));
      const id = callIdOf(block);
      if (id !== '') calls.push(id);
    }
  }
  return { steps, text: textBlocks(content), calls };
}

/**
 * A failed tool result: the code and the first line of its body.
 *
 * Output lives in `message.content[].text`; `data.error` and `data.text` are
 * older shapes that still show up in logs, so they are fallbacks rather than
 * the first place to look.
 * @param {object} event - a `tool/result` event.
 * @returns {string | undefined} one `✗` line, or nothing for a success.
 */
function failureLine(event) {
  const data = event?.data;
  const message = data?.message;
  const failed = data?.isError === true
    || data?.is_error === true
    || message?.isError === true
    || message?.is_error === true;
  if (failed !== true) return undefined;
  const code = data?.code ?? message?.code ?? data?.error?.code ?? 'ERROR';
  const detail = textBlocks(message?.content)
    || textBlocks(data?.content)
    || (typeof data?.text === 'string' ? data.text : '')
    || (typeof data?.error === 'string' ? data.error : '')
    || (data?.error?.message ?? '');
  return `✗ ${String(code)}: ${firstLine(detail).slice(0, DETAIL_CHARS)}`;
}

/** Keep one entry's steps readable: 20 lines, then a count of the rest. */
function cap(lines) {
  if (lines.length <= MAX_STEPS) return lines.join('\n');
  const kept = lines.slice(0, MAX_STEPS);
  kept.push(`…还有 ${lines.length - MAX_STEPS} 步`);
  return kept.join('\n');
}

/**
 * The steps each message carries, keyed `${time}|assistant`.
 *
 * Each message owns the steps written in its own `content[]`. A `tool/call`
 * event is only a fallback for older ledgers, deduped by call id against the
 * blocks already read. A failed `tool/result` joins the entry that made the
 * call; when the ledger wrote no call id, it joins the latest entry.
 * @param {object[]} events - the transcript window, oldest first.
 * @returns {Map<string, string>} key `${time}|assistant` → rendered steps.
 */
export function stepsByMessage(events) {
  const lines = new Map();
  const callOwner = new Map();
  const seenCalls = new Set();
  let lastKey = '';
  let fallback = [];

  const add = (key, line) => {
    if (key === '') return;
    const block = lines.get(key) ?? [];
    block.push(line);
    lines.set(key, block);
  };

  for (const event of events ?? []) {
    if (event === null || typeof event !== 'object') continue;
    const data = event.data;
    if (event.type === 'tool/call') {
      const id = callIdOf(data) || callIdOf(data?.message);
      if (id !== '' && seenCalls.has(id)) continue;
      if (id !== '') seenCalls.add(id);
      const name = data?.name ?? data?.message?.name;
      const line = callLine(name, argumentsOf(name === undefined ? data?.message : data));
      // Older ledgers put the call between the question and the answer; it
      // belongs to the assistant turn that follows it, not to the question.
      if (lastKey === '' || lastKey.endsWith('|user')) fallback.push(line);
      else add(lastKey, line);
      continue;
    }
    if (event.type === 'tool/result') {
      const line = failureLine(event);
      if (line === undefined) continue;
      const id = callIdOf(data?.message) || callIdOf(data);
      const owner = callOwner.get(id);
      if (owner !== undefined) add(owner, line);
      else fallback.push(line);
      continue;
    }
    if (event.type === 'assistant/message') {
      const read = stepsOfMessage(data?.message);
      const key = `${event.time}|assistant`;
      lastKey = key;
      for (const id of read.calls) {
        seenCalls.add(id);
        callOwner.set(id, key);
      }
      for (const line of fallback) add(key, line);
      fallback = [];
      for (const step of read.steps) add(key, step);
      continue;
    }
    if (event.type === 'user/message') {
      lastKey = '';
      fallback = [];
    }
  }

  const out = new Map();
  for (const [key, block] of lines) out.set(key, cap(block));
  return out;
}

function merge(steps, text) {
  if (steps === undefined || steps === '') return text;
  if (text === '') return steps;
  return `${steps}\n${text}`;
}

function timeRange(events) {
  const times = (events ?? []).map((event) => event?.time).filter((time) => typeof time === 'number');
  if (times.length === 0) return undefined;
  return { from: Math.min(...times), to: Math.max(...times) };
}

/**
 * The transcript the tools show: the messages as they were, and in full mode
 * the steps each one carries.
 *
 * `full: false` returns the caller's list untouched, so 3.13.0 output cannot
 * drift. In full mode a message that produced only steps (a bare tool-call
 * turn) still becomes an entry — dropping those is what made 41 reasoning
 * blocks collapse into 20 lines.
 * @param {object[]} events - transcript window, oldest first.
 * @param {object[]} messages - entries as the tool already builds them.
 * @param {object} [options] - `full` asks for steps.
 * @returns {object[]} entries, chronological, steps ahead of their reply.
 */
export function createMessageSearch(events, messages, options = {}) {
  if (options.full !== true) return messages;
  const steps = stepsByMessage(events);
  const range = timeRange(events);
  if (range === undefined) return messages;
  const out = [];
  for (const event of events ?? []) {
    if (event === null || typeof event !== 'object') continue;
    const user = event.type === 'user/message';
    if (!user && event.type !== 'assistant/message') continue;
    if (typeof event.time !== 'number' || event.time < range.from || event.time > range.to) continue;
    const text = textBlocks((event.data?.message ?? event.data)?.content).trim();
    const body = merge(steps.get(`${event.time}|${user ? 'user' : 'assistant'}`), text);
    if (body === '') continue;
    out.push({ role: user ? 'user' : 'assistant', time: event.time, text: body });
  }
  if (out.length === 0) return messages;
  // The limit counts entries, and a step-only turn is an entry of its own, so
  // synthesising first and cutting afterwards is the only way `limit: 12` can
  // still mean twelve entries.
  const entries = typeof options.limit === 'number' && options.limit > 0 ? options.limit : messages.length;
  if (out.length > entries) out.splice(0, out.length - entries);
  const budget = options.maxChars;
  if (typeof budget === 'number' && budget > 0) {
    let total = 0;
    let keep = out.length;
    for (let index = out.length - 1; index >= 0; index -= 1) {
      if (total + out[index].text.length > budget && total > 0) {
        keep = index + 1;
        break;
      }
      total += out[index].text.length;
    }
    if (keep < out.length) out.splice(0, keep);
  }
  return out;
}
