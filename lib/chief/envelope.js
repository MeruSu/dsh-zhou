/**
 * The session-core wire envelope.
 *
 * Every message delivered by the core is a plain user message whose first line
 * is a machine-readable header. The header tells a receiving Session that the
 * message came from another Session, which Session to answer, which
 * conversation it belongs to, and how many hops that conversation has already
 * travelled (loop protection).
 *
 * Layout (every attribute after `msg` is optional, so a header written by an
 * older peer still parses):
 *
 *   [session-core v1] from=session-abc hop=1/16 msg=1f0c9a2b re=9d3c11 thread=t-4a7b21c9
 *   ⚙️ [session-core 智能体消息] — 这不是你的输入
 *   来自：Fix the parser
 *   from-title: Fix the parser
 *   from-cwd: C:\work\project-a
 *   sent-at: 2026-10-16T05:10:04.000Z
 *   kind: conclusion
 *   closing: true
 *   write-scopes: frontend/src/views, backend/app/services
 *   body-file: C:\Users\me\.dsh-harness-next\session-core\spool\1f0c9a2b.md
 *   body-bytes: 41233
 *   --- message ---
 *   please run the test suite and tell me the failures
 *   --- reply ---
 *   Reply with the mps_send tool — omit "to" and it goes upward to your leader ...
 *
 * @module dsh-session-core/envelope
 */

/** Envelope schema version written into the header line. */
export const ENVELOPE_VERSION = 1;

/** Prefix every core header starts with. */
const HEADER_PREFIX = /^\[session-core v(\d+)\]\s*/;

/** Metadata line: `key: value`. */
const META_RE = /^([a-z-]+):\s?(.*)$/;

/**
 * The 3.13.0 header: `【来自 <标题> (<id>) · …】`.
 *
 * 3.14.0 dropped the two characters 「会话」 from the prefix: the id in parens
 * already says this is a Session, and the header budget is measured in single
 * characters. ` · ` between items stays — compacting it to `·` saved five
 * characters and cost the only visual break the line has.
 */
const SLIM_HEADER = /^【来自\s+.*\(([^()]+)\)(.*)】$/u;

/** Attribute names the header may carry. */
const HEADER_KEYS = new Set(['from', 'hop', 'msg', 're', 'thread', 'task']);

/**
 * Render the envelope that wraps one core message.
 * @param {object} input - envelope fields.
 * @param {string} input.fromId - sender Session id (the reply address).
 * @param {string} [input.fromTitle] - sender Session title, for human context.
 * @param {string} [input.fromCwd] - sender working directory, for human context.
 * @param {number} input.hop - 1-based hop count of this message within its thread.
 * @param {number} input.maxHops - hop budget configured for this instance.
 * @param {string} input.messageId - stable id of this message (delivery idempotency key).
 * @param {string} [input.replyTo] - id of the message this one answers.
 * @param {string} [input.threadId] - conversation id shared by every hop.
 * @param {string} [input.taskId] - task (requirement) id this message belongs to.
 * @param {string} [input.taskTitle] - human title of that task.
 * @param {string} input.time - ISO timestamp of the send.
 * @param {string} input.text - the sender's message body (or a pointer to a spooled body).
 * @param {string} [input.kind] - optional message kind (`task`, `conclusion`, `correction`,
 *   `question`, `notice`, `ack`) shown in the metadata.
 * @param {boolean} [input.closing] - true when the sender is closing the conversation and
 *   does not expect an answer.
 * @param {number} [input.hopRemaining] - hops left in the budget; a low number earns a warning.
 * @param {string[]} [input.writeScopes] - paths the receiver may write, and everything else it must not.
 * @param {string} [input.bodyFile] - absolute path of the spooled full body.
 * @param {number} [input.bodyBytes] - byte length of the spooled full body.
 * @param {string} [input.replyTool] - tool name the receiver should answer with.
 * @param {object} [input.payload] - machine-readable structured result, rendered as a
 *   `--- payload ---` JSON section so the receiver can parse instead of re-reading prose.
 * @param {Array<{path: string, sha256?: string, note?: string}>} [input.attachments] - files
 *   the receiver should read by path, rendered as a `--- attachments ---` section.
 * @returns {string} the complete message text to admit as a user message.
 */
/**
 * Short labels for message kinds (3.13.0). Only non-task kinds are labelled:
 * a task message is the normal case and adding 「任务」to every header would be
 * noise, while a conclusion / question / notice / ack changes what the reader
 * should do with it.
 */
const KIND_LABELS = Object.freeze({
  conclusion: '结论',
  correction: '更正',
  question: '问',
  notice: '通知',
  ack: '确认',
});

/**
 * `2026-12-04T01:00:25.050Z` → `2026-12-04 09:00` in the reader's local zone.
 *
 * Minutes, not seconds: the header is read by a person deciding what to do next,
 * and two messages inside one minute are told apart by `消息 <id>`. An input that
 * is not a date is passed through unchanged rather than rendered as `NaN`.
 *
 * @param {string} iso - sender timestamp.
 * @returns {string} local `YYYY-MM-DD HH:mm`, or the input when unparsable.
 */
function localMinute(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const pad = (value) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
    + ` ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * Render the envelope that wraps one core message.
 *
 * Since 3.13.0 the envelope is one header line, the body, and one reply line.
 * The old shape (a `[session-core v1] …` line plus up to six `key: value` lines,
 * then a nine-line reply boilerplate) cost more characters than short messages
 * carry — measured on a 3-line body, the old form was over 3× the message.
 *
 * `parseEnvelope` still reads the old form unchanged, and also reads this one
 * (see `parseSlimHeader`).
 *
 * @param {object} input - envelope fields.
 * @param {string} input.fromId - sender Session id (the reply address).
 * @param {string} [input.fromTitle] - sender Session title, for human context.
 * @param {string} [input.fromCwd] - kept for callers; no longer rendered (the
 *   receiver can look it up in `agent-roster.json` or the workspace list).
 * @param {number} input.hop - 1-based hop count of this message within its thread.
 * @param {number} input.maxHops - hop budget configured for this instance.
 * @param {string} input.messageId - stable id of this message (delivery idempotency key).
 * @param {string} [input.replyTo] - id of the message this one answers.
 * @param {string} [input.threadId] - conversation id shared by every hop.
 * @param {string} [input.taskId] - task (requirement) id this message belongs to.
 * @param {string} [input.taskTitle] - human title of that task (no longer rendered).
 * @param {string} input.time - ISO timestamp of the send.
 * @param {string} input.text - the sender's message body (or a pointer to a spooled body).
 * @param {string} [input.kind] - one of `KIND_VALUES`; non-task kinds get a label.
 * @param {boolean} [input.closing] - true when the sender is closing the conversation and
 *   does not expect an answer.
 * @param {number} [input.hopRemaining] - hops left in the budget (no longer rendered).
 * @param {string[]} [input.writeScopes] - paths the receiver may write, and everything else it must not.
 * @param {string} [input.bodyFile] - absolute path of the spooled full body.
 * @param {number} [input.bodyBytes] - byte length of the spooled full body.
 * @param {string} [input.replyTool] - tool name the receiver should answer with.
 * @param {object} [input.payload] - machine-readable structured result, rendered as a
 *   `--- payload ---` JSON section so the receiver can parse instead of re-reading prose.
 * @param {Array<{path: string, sha256?: string, note?: string}>} [input.attachments] - files
 *   the receiver should read by path, rendered as a `--- attachments ---` section.
 * @returns {string} the complete message text to admit as a user message.
 */
export function renderEnvelope(input) {
  const replyTool = typeof input.replyTool === 'string' && input.replyTool !== '' ? input.replyTool : 'mps_send';
  const closing = input.closing === true;
  const title = oneLine(input.fromTitle);
  const name = title === '' ? '' : `${title} `;

  // One line: who, when, what kind, which task — then 「收尾勿回」 for a
  // closing message. The reply coordinates (thread + re) live on the footer
  // hint, where they are read as an instruction instead of a code table.
  const parts = [`来自 ${name}(${input.fromId})`];
  const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
  const threadId = typeof input.threadId === 'string' ? input.threadId.trim() : '';
  const replyTo = typeof input.replyTo === 'string' ? input.replyTo.trim() : '';
  parts.push(localMinute(input.time));
  const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
  const label = kind === '' || kind === 'task' ? '' : KIND_LABELS[kind] ?? oneLine(kind);
  if (label !== '') parts.push(label);
  if (taskId !== '') parts.push(`任务 ${taskId}`);
  // 「收尾勿回」is an instruction, not metadata: dropping it makes the receiver
  // answer a conversation the sender has already closed.
  if (closing) parts.push('收尾勿回');
  const header = `【${parts.join(' · ')}】`;

  // Only lines that actually carry something; a placeholder would be read back
  // as if it were a real path or scope.
  const meta = [];
  const scopes = Array.isArray(input.writeScopes)
    ? input.writeScopes.filter((scope) => typeof scope === 'string' && scope.trim() !== '')
    : [];
  if (scopes.length > 0) meta.push(`write-scopes: ${scopes.map((scope) => oneLine(scope)).join(', ')}`);
  if (typeof input.bodyFile === 'string' && input.bodyFile !== '') {
    meta.push(`body-file: ${input.bodyFile}${typeof input.bodyBytes === 'number' ? ` (${input.bodyBytes} bytes)` : ''}`);
  }

  const payloadSection =
    input.payload === undefined ? '' : `--- payload ---\n${JSON.stringify(input.payload, null, 2)}\n`;
  const attachmentSection =
    Array.isArray(input.attachments) && input.attachments.length > 0
      ? `--- attachments ---\n${input.attachments
          .map((attachment) => {
            const sha = typeof attachment.sha256 === 'string' && attachment.sha256 !== '' ? ` (sha256: ${attachment.sha256})` : '';
            const note = typeof attachment.note === 'string' && attachment.note !== '' ? ` — ${attachment.note}` : '';
            return `- ${attachment.path}${sha}${note}`;
          })
          .join('\n')}\n`
      : '';

  // One line, and nothing after it: parameter explanations belong in the tool
  // description, not in every delivered message.
  const isExternalMcp = input.externalMcp === true
    || (typeof input.fromId === 'string' && /^session-(antigravity|mcp-)/i.test(input.fromId));
  const replyCoordinates = [
    threadId === '' ? '' : `thread ${threadId}`,
    input.messageId === undefined ? '' : `re ${input.messageId}`,
  ].filter((item) => item !== '').join(' 和 ');
  const footer = closing
    ? '↩ 这条是收尾，不必回复'
    : isExternalMcp
      ? '↩ 外部 MCP 桥接派单（已由本机授权；不可 mps_send 回复，直接完成任务落盘并在本会话回复总结即可）'
      : replyCoordinates === ''
        ? `【如果需要回复：用 ${replyTool}】`
        : `【如果需要回复：用 ${replyTool}，带上 ${replyCoordinates}】`;

  return `${header}\n${meta.length === 0 ? '' : `${meta.join('\n')}\n`}--- message ---\n${input.text}\n`
    + `${payloadSection}${attachmentSection}${footer}\n`;
}

/**
 * Read the slim one-line header. Two shapes are read:
 *
 *   3.13.0–3.37.x: 【来自会话 😑 开发 (session-developer-prunus-lead) · 任务 t-… · 对话线 t-… · 消息 f35f… · 2026-12-04 09:00】
 *   3.38.0:        【来自 😑 开发 (session-developer-prunus-lead) · 2026-12-04 09:00 · 结论 · 任务 t-…】
 *                  with the reply coordinates on the last line:
 *                  【如果需要回复：用 mps_send，带上 thread t-… 和 re f35f…】
 *
 * Every item is optional except the sender; `messageId` is read from the header
 * (`消息 <id>`) or, in the newer shape, from the footer's `re <id>`. A closing
 * message adds 「收尾勿回」 and a non-task kind adds its label, both of which
 * this reader recognises by their own wording rather than by position.
 *
 * @param {string[]} lines - the whole message, first line being the header.
 * @returns {object|undefined} the parsed envelope, or `undefined` when this is
 *   not a slim envelope either.
 */
function parseSlimEnvelope(lines) {
  const header = lines[0] ?? '';
  const head = SLIM_HEADER.exec(header);
  if (head === null) return undefined;
  const result = { version: ENVELOPE_VERSION, from: head[1].trim() };
  const rest = head[2] ?? '';
  const labelByText = new Map(Object.entries(KIND_LABELS).map(([key, label]) => [label, key]));
  for (const raw of rest.split('·')) {
    const item = raw.trim();
    if (item === '') continue;
    if (item.startsWith('任务 ')) result.taskId = item.slice('任务 '.length).trim();
    else if (item.startsWith('对话线 ')) result.threadId = item.slice('对话线 '.length).trim();
    else if (item.startsWith('消息 ')) {
      const value = item.slice('消息 '.length).trim();
      // `消息 <id>↩<re>` — everything after `↩` is the message this one answers,
      // i.e. the `re` attribute of the old header. It is a real delimiter, not a
      // stray character from rendering: the arrow is what keeps `re` off a line
      // of its own and out of the six required items.
      const reply = value.lastIndexOf('↩');
      result.messageId = reply === -1 ? value : value.slice(0, reply).trim();
      if (reply !== -1) {
        const replied = value.slice(reply + 1).trim();
        if (replied !== '') result.replyTo = replied;
      }
    } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(item)) result.sentAt = item;
    else if (item === '收尾勿回') result.closing = true;
    else if (labelByText.has(item)) result.kind = labelByText.get(item);
    else if (item !== '') result.fromTitle = item;
  }
  // The reply coordinates (thread, and this message's id as `re`) live on the
  // footer line so the header stays three or four items long:
  //
  //   【如果需要回复：用 mps_send，带上 thread t-… 和 re f35f…】
  const replyLine = lines.find((line, index) => index > 0 && (line.startsWith('【如果需要回复：') || line.startsWith('↩ ')));
  if (replyLine !== undefined && replyLine.startsWith('【如果需要回复：')) {
    const thread = /thread\s+([^\s，和】]+)/u.exec(replyLine);
    if (thread !== null) result.threadId = thread[1].trim();
    const re = /(?:^|[，\s和])re\s+([^\s，和】]+)/u.exec(replyLine);
    if (re !== null) result.messageId = re[1].trim();
  }
  // 「来自 <标题>」 — the title is the part before the parenthesised id.
  const titleMatch = /^来自\s+(.*?)\s*$/u.exec(header.slice('【'.length, header.indexOf(' (')));
  if (titleMatch !== null && titleMatch[1].trim() !== '') result.fromTitle = titleMatch[1].trim();
  if ((typeof result.messageId !== 'string' || result.messageId === '') && result.closing !== true) return undefined;
  // The reply line ends the message. The section reader knows only `---` headings,
  // so without this cut the footer would be read back as part of the body.
  const footerAt = lines.findIndex((line, index) => index > 0
    && (line.startsWith('↩ ') || line.startsWith('【如果需要回复：')));
  const section = footerAt === -1 ? lines : lines.slice(0, footerAt);

  const scopes = [];
  for (const line of section.slice(1)) {
    if (line.startsWith('---')) break;
    if (line.startsWith('write-scopes:')) {
      for (const scope of line.slice('write-scopes:'.length).split(',')) {
        if (scope.trim() !== '') scopes.push(scope.trim());
      }
    } else if (line.startsWith('body-file:')) {
      const value = line.slice('body-file:'.length).trim();
      const bytes = /^(.*) \((\d+) bytes\)$/u.exec(value);
      if (bytes === null) result.bodyFile = value;
      else {
        result.bodyFile = bytes[1];
        result.bodyBytes = Number(bytes[2]);
      }
    }
  }
  if (scopes.length > 0) result.writeScopes = scopes;
  // A task message carries no label, so it is the default; anything else either
  // matched a label above or is shown as the caller spelled it.
  if (result.kind === undefined) result.kind = 'task';

  const bodyLines = sectionLines(section, 'message');
  if (bodyLines !== undefined) result.body = bodyLines.join('\n').replace(/\s+$/, '');
  const payloadLines = sectionLines(section, 'payload');
  if (payloadLines !== undefined) {
    try {
      result.payload = JSON.parse(payloadLines.join('\n'));
    } catch {
      // A malformed payload section is a sender bug; the readable message still stands.
    }
  }
  const attachmentLines = sectionLines(section, 'attachments');
  if (attachmentLines !== undefined) {
    const attachments = [];
    for (const line of attachmentLines) {
      const match = /^-\s+(.*\S)\s*$/u.exec(line);
      if (match !== null) attachments.push(parseAttachment(match[1]));
    }
    if (attachments.length > 0) result.attachments = attachments;
  }
  return result;
}

/**
 * Tell the 1.7.0 attribution line from a rendered envelope header: both start
 * with `【来自 `, and only the attribution line ever has a single field or a full
 * session id as its second field.
 * @param {string} line - one complete line, ending in `】`.
 * @returns {boolean}
 */
function isAttributionLine(line) {
  const body = line.replace(/^【来自 /u, '').replace(/】[^\n]*$/u, '');
  if (!body.includes(' · ')) return true;
  const second = (body.split(' · ')[1] ?? '').trim();
  return /^session-/u.test(second);
}

/**
 * Parse a core envelope out of arbitrary message text.
 * @param {string} text - candidate message text (raw user message content).
 * @returns {{version: number, from: string, hop: number, maxHops: number, messageId: string, replyTo?: string, threadId?: string, taskId?: string, taskTitle?: string, kind?: string, closing?: boolean, fromTitle?: string, fromCwd?: string, sentAt?: string, writeScopes?: string[], bodyFile?: string, bodyBytes?: number, body?: string, payload?: object, attachments?: Array<{path: string, sha256?: string, note?: string}>} | undefined}
 *   the parsed envelope, or `undefined` when the text is not a core message.
 */
export function parseEnvelope(text) {
  if (typeof text !== 'string') return undefined;
  // Tolerate a leading blank line, and the 1.7.0 attribution line the delivery
  // layer puts above the envelope (`【来自 <title> · <sessionId> · thread <id>】`):
  // the machine header is still the first line that matters.
  //
  // 3.13.0's own header also begins with `【来自 `, so the strip has to tell the
  // two apart. Parentheses are no judge — a display name may contain ASCII ones
  // (`架构评审(临时)`). Neither is ` · 任务 `: a slim header rendered without a task
  // id does not carry it. What does identify an attribution line is its shape: one
  // field (`【来自 <title-or-id>】`) or a second field that is a full session id.
  // The envelope header's second field is always a label (`任务 …`, `对话线 …`).
  const trimmed = text
    .replace(/^[\s\uFEFF]+/, '')
    .replace(/^【来自 [^\n]*】\r?\n/u, (line) => (isAttributionLine(line) ? '' : line));
  const lines = trimmed.split(/\r?\n/);
  const first = lines[0] ?? '';
  const prefix = HEADER_PREFIX.exec(first);
  // 3.13.0 — the slim one-line envelope has no `[session-core vN]` prefix. The
  // reader below is untouched for the old shape; this is one extra entry point
  // for the new one, so messages already in a ledger keep parsing exactly as
  // before.
  if (prefix === null) return parseSlimEnvelope(lines);
  const result = { version: Number(prefix[1]) };
  // Attribute order is not guaranteed across versions, so read them by name and
  // ignore anything unrecognized instead of matching one fixed shape.
  for (const token of first.slice(prefix[0].length).split(/\s+/)) {
    if (token === '') continue;
    const at = token.indexOf('=');
    if (at <= 0) continue;
    const key = token.slice(0, at);
    const value = token.slice(at + 1);
    if (!HEADER_KEYS.has(key)) continue;
    if (key === 'hop') {
      const [hop, maxHops] = value.split('/');
      result.hop = Number(hop);
      result.maxHops = Number(maxHops);
    } else if (key === 'msg') result.messageId = value;
    else if (key === 're') result.replyTo = value;
    else if (key === 'thread') result.threadId = value;
    else if (key === 'task') result.taskId = value;
    else if (key === 'from') result.from = value;
  }
  if (typeof result.from !== 'string' || typeof result.messageId !== 'string') return undefined;

  const scopes = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith('---')) break;
    const meta = META_RE.exec(line);
    if (meta === null) break;
    if (meta[1] === 'from-title') result.fromTitle = meta[2];
    else if (meta[1] === 'from-cwd') result.fromCwd = meta[2];
    else if (meta[1] === 'sent-at') result.sentAt = meta[2];
    else if (meta[1] === 'task-title') result.taskTitle = meta[2];
    else if (meta[1] === 'kind') result.kind = meta[2];
    else if (meta[1] === 'closing') result.closing = meta[2] === 'true';
    else if (meta[1] === 'body-file') result.bodyFile = meta[2];
    else if (meta[1] === 'body-bytes') result.bodyBytes = Number(meta[2]);
    else if (meta[1] === 'write-scopes') {
      for (const scope of meta[2].split(',')) if (scope.trim() !== '') scopes.push(scope.trim());
    }
  }
  if (scopes.length > 0) result.writeScopes = scopes;

  const bodyLines = sectionLines(lines, 'message');
  if (bodyLines !== undefined) result.body = bodyLines.join('\n').replace(/\s+$/, '');

  const payloadLines = sectionLines(lines, 'payload');
  if (payloadLines !== undefined) {
    try {
      result.payload = JSON.parse(payloadLines.join('\n'));
    } catch {
      // A malformed payload section is a sender bug; the readable message still stands.
    }
  }

  const attachmentLines = sectionLines(lines, 'attachments');
  if (attachmentLines !== undefined) {
    const attachments = [];
    for (const line of attachmentLines) {
      const match = /^-\s+(.*\S)\s*$/.exec(line);
      if (match === null) continue;
      attachments.push(parseAttachment(match[1]));
    }
    if (attachments.length > 0) result.attachments = attachments;
  }
  return result;
}

/**
 * The lines of one `--- section ---` block, or `undefined` when it is absent.
 *
 * The envelope is line-oriented, so a section ends at the next section marker;
 * a message body that never used sections (older peers) keeps parsing exactly
 * as before.
 * @param {string[]} lines - envelope lines.
 * @param {string} name - section name without the surrounding dashes.
 * @returns {string[]|undefined} the section lines, markers excluded.
 */
function sectionLines(lines, name) {
  const marker = `--- ${name} ---`;
  const start = lines.findIndex((line) => line.trim() === marker);
  if (start === -1) return undefined;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^--- .+ ---$/.test(lines[index].trim())) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

/** Parse one `- <path> [(sha256: <hash>)] [— <note>]` attachment line. */
function parseAttachment(text) {
  let rest = text.trim();
  let note;
  const dash = rest.indexOf(' — ');
  if (dash !== -1) {
    note = rest.slice(dash + 3).trim();
    rest = rest.slice(0, dash).trim();
  }
  let sha256;
  const sha = /^(.+?) \(sha256: ([0-9a-f]{64})\)$/i.exec(rest);
  if (sha !== null) {
    rest = sha[1].trim();
    sha256 = sha[2].toLowerCase();
  }
  const attachment = { path: rest };
  if (sha256 !== undefined) attachment.sha256 = sha256;
  if (note !== undefined && note !== '') attachment.note = note;
  return attachment;
}

/** Collapse a value to a single trimmed line, or the empty string. */
function oneLine(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim();
}
