import assert from 'node:assert/strict';
import test from 'node:test';

import { parseEnvelope, renderEnvelope } from '../lib/chief/envelope.js';

const base = {
  fromId: 'session-parent',
  fromTitle: 'parent',
  fromCwd: 'C:/work',
  hop: 1,
  maxHops: 16,
  messageId: 'm-1',
  threadId: 'th-1',
  time: '2026-11-27T01:00:00.000Z',
  closing: false,
  text: 'please look at this',
};

/**
 * The 3.12-and-earlier envelope, rebuilt faithfully from the old renderer: the
 * `[session-core v1] …` banner, the `key: value` block, `--- message ---`, and
 * the nine-line `--- reply ---` block. It must still parse.
 */
const legacy = (input) => {
  const attributes = [`from=${input.fromId}`, `hop=${input.hop}/${input.maxHops}`, `msg=${input.messageId}`];
  if (input.replyTo) attributes.push(`re=${input.replyTo}`);
  if (input.threadId) attributes.push(`thread=${input.threadId}`);
  if (input.taskId) attributes.push(`task=${input.taskId}`);
  const meta = [
    `from-title: ${input.fromTitle}`,
    `from-cwd: ${input.fromCwd}`,
    `sent-at: ${input.time}`,
  ];
  if (input.taskTitle) meta.push(`task-title: ${input.taskTitle}`);
  if (input.kind) meta.push(`kind: ${input.kind}`);
  if (input.closing) meta.push('closing: true');
  if (input.writeScopes) meta.push(`write-scopes: ${input.writeScopes.join(', ')}`);
  const reply = [
    'You received this because another Session pushed it through the DSH session core.',
    'Reply with the mps_send tool — omit "to" and it goes upward to your leader; to reach a specific Session, call mps_list first and pass its name or sessionId as "to". Or, if this message names a ledger file, write your result there and the sender will read it. Never call a tool you do not have.',
    `Pass thread: "${input.threadId}" (and re: "${input.messageId}") so the sender can match your answer to this request.`,
    'Never reply only to acknowledge receipt; reply when you have a result, or report that you are blocked.',
    `用 mps_send 工具回（不填 to 就发往你的上级 leader；要指定哪个会话，先 mps_list 查到名字或 id，再填 to），或在本条消息指定了 ledger 文件时把结果写进去、由发起方读取；不要调用你没有的工具。回话时带上 thread: "${input.threadId}"；不要只为确认收到而回复。`,
    input.writeScopes
      ? `Write scope for this task: ${input.writeScopes.join(', ')} — do not modify files outside it; other Sessions may be working in the same workspace.`
      : 'If other Sessions share your working directory, keep writes inside the scope this message names, or ask before touching shared files.',
  ].join('\n');
  return `[session-core v1] ${attributes.join(' ')}\n${meta.join('\n')}\n--- message ---\n${input.text}\n--- reply ---\n${reply}\n`;
};

test('3.13.0: the header is one line with who, when, kind and task — and nothing else', () => {
  const text = renderEnvelope({ ...base, taskId: 't-123' });
  const lines = text.split('\n');
  assert.match(lines[0], /^【来自 parent \(session-parent\) · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · 任务 t-123】$/u);
  // The reply coordinates (thread and this message's id) moved to the footer:
  // they are an instruction for the receiver, not a field of the header.
  assert.equal(lines[0].includes('对话线'), false);
  assert.equal(lines[0].includes('消息 '), false);
  // The old shape's costs are gone: no protocol banner, no hop counter, no cwd.
  assert.equal(text.includes('[session-core v1]'), false);
  assert.equal(text.includes('hop='), false);
  assert.equal(text.includes('from-cwd'), false);
  assert.equal(text.includes('hopRemaining'), false);
  // The display name is not repeated on a metadata line of its own.
  assert.equal(text.includes('from-title'), false);
});

test('3.13.0: the footer is a single line and names only the reply tool', () => {
  const text = renderEnvelope(base);
  const lines = text.trimEnd().split('\n');
  assert.equal(lines[lines.length - 1], '【如果需要回复：用 mps_send，带上 thread th-1 和 re m-1】');
  assert.equal(text.includes('--- reply ---'), false);
  // The nine-line boilerplate is what this version exists to remove.
  assert.equal(text.includes('send_message'), false);
  assert.equal(text.includes('list_agents'), false);
  assert.equal(text.includes('tools you do not have'), false);
  assert.equal(text.includes('Answer with the'), false);
});

test('3.13.0: a closing message says so in the header and asks for no reply', () => {
  const text = renderEnvelope({ ...base, closing: true });
  assert.match(text.split('\n')[0], /· 收尾勿回】$/u);
  const lines = text.trimEnd().split('\n');
  assert.equal(lines[lines.length - 1], '↩ 这条是收尾，不必回复');
  assert.equal(text.includes('mps_send'), false);
});

test('3.13.0: only a non-task kind is labelled', () => {
  assert.equal(renderEnvelope({ ...base, kind: 'task' }).split('\n')[0].includes('任务 t-'), false);
  assert.match(renderEnvelope({ ...base, kind: 'conclusion' }).split('\n')[0], / · 结论】$/u);
  assert.match(renderEnvelope({ ...base, kind: 'question' }).split('\n')[0], / · 问】$/u);
  // An unknown kind is shown rather than silently dropped.
  assert.match(renderEnvelope({ ...base, kind: 'review' }).split('\n')[0], / · review】$/u);
});

test('3.13.0: optional lines appear only when they carry something', () => {
  const bare = renderEnvelope(base);
  assert.equal(bare.includes('write-scopes:'), false);
  assert.equal(bare.includes('body-file:'), false);

  const spooled = renderEnvelope({ ...base, writeScopes: ['ledger', 'src'], bodyFile: 'C:/tmp/body.md', bodyBytes: 4096 });
  assert.match(spooled, /^write-scopes: ledger, src$/mu);
  assert.match(spooled, /^body-file: C:\/tmp\/body\.md \(4096 bytes\)$/mu);
});

test('3.13.0: payload and attachments keep their sections verbatim', () => {
  const text = renderEnvelope({
    ...base,
    payload: { ok: true },
    attachments: [{ path: 'C:/a/b.txt', sha256: 'abc', note: 'read it' }],
  });
  assert.match(text, /^--- payload ---$/mu);
  assert.match(text, /^--- attachments ---$/mu);
  assert.match(text, /^- C:\/a\/b\.txt \(sha256: abc\) — read it$/mu);
});

test('3.13.0: parseEnvelope reads the new header back into the same fields', () => {
  const text = renderEnvelope({
    ...base,
    replyTo: 'm-0',
    taskId: 't-123',
    taskTitle: 'a requirement',
    kind: 'task',
    payload: { ok: true },
    writeScopes: ['ledger', 'src'],
  });
  const parsed = parseEnvelope(text);
  assert.ok(parsed, 'the new envelope parses');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.from, 'session-parent');
  assert.equal(parsed.fromTitle, 'parent');
  assert.equal(parsed.messageId, 'm-1');
  // `re` on the footer line is this message's own id — what the receiver must
  // pass as `re` when answering. What this message answers is no longer
  // printed, so it is not recovered; nothing downstream reads it.
  assert.equal(parsed.replyTo, undefined);
  assert.equal(parsed.threadId, 'th-1');
  assert.equal(parsed.taskId, 't-123');
  assert.equal(parsed.kind, 'task');
  assert.deepEqual(parsed.writeScopes, ['ledger', 'src']);
  assert.deepEqual(parsed.payload, { ok: true });
  assert.equal(parsed.body, 'please look at this');
  // The header carries its time to the minute by design, so `sentAt` comes back
  // as local `YYYY-MM-DD HH:mm`: the same minute as the sender's ISO stamp, with
  // seconds and milliseconds gone on purpose. Everything else is exact.
  assert.match(parsed.sentAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);
  assert.equal(parsed.sentAt, text.split('\n')[0].match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/u)[1]);
  assert.ok(Math.abs(Date.parse(parsed.sentAt) - Date.parse(base.time)) < 60_000, 'same minute as the input');
  assert.equal(
    parsed.sentAt,
    (() => {
      const at = new Date(base.time);
      const pad = (value) => String(value).padStart(2, '0');
      return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
    })(),
    'the minute string is the input formatted the same way',
  );
});

test('3.13.0: a closing header parses back into closing: true', () => {
  const parsed = parseEnvelope(renderEnvelope({ ...base, closing: true }));
  assert.equal(parsed.closing, true);
  assert.equal(parsed.body, 'please look at this');
});

test('3.13.0: a slim header without a title still names the sender', () => {
  const parsed = parseEnvelope(renderEnvelope({ ...base, fromTitle: '' }));
  assert.equal(parsed.from, 'session-parent');
  assert.equal(parsed.fromTitle, undefined);
  assert.equal(parsed.body, 'please look at this');
});

test('3.13.0: the new envelope is at most a quarter of the old one, and the overhead has a ceiling', () => {
  const body = '任务看板的卡片、抽屉、座位都已就位，全量测试逐文件跑过，只等你核这一版。\n'
    + '两个字段的颜色取自主题变量，没有任何硬编码的色值，亮暗两套都验过。\n'
    + '下一步按你给的口径收尾，不再自行扩展；有需要我改的地方直接说。';
  const rich = {
    ...base,
    replyTo: 'm-0',
    taskId: 't-b6362b37160d',
    taskTitle: '3.13.0：跨会话信封瘦身',
    writeScopes: ['lib/chief'],
    text: body,
  };
  const text = renderEnvelope(rich);
  const old = legacy(rich);
  const head = text.split('\n')[0];
  const foot = text.trimEnd().split('\n').at(-1);

  // Primary: same body, the new envelope is at most a quarter of the old one.
  assert.ok(
    text.length / old.length <= 0.25,
    `new ${text.length} / old ${old.length} = ${(text.length / old.length).toFixed(3)}`,
  );
  // Reverse assertion: the legacy shape cannot reach 0.25 on this body, so the
  // threshold cannot be loosened without this test going red.
  assert.ok(old.length / text.length > 4, 'the legacy shape must stay more than 4x heavier');
  // Secondary: a ceiling on the overhead itself, so a seventh header item cannot
  // hide behind a favourable ratio on a long body.
  assert.ok(head.length + foot.length <= 160, `header+footer ${head.length + foot.length} must stay <= 160`);
});

test('3.14.0: every id shape the host can produce stays under the hard ceiling', () => {
  // The ceiling is fixed at 190 and is not to be raised again. If a seventh field
  // ever lands in the header these four shapes go red — that is the signal to stop
  // and discuss the design, not to move the number.
  const SHAPES = [
    'session-developer-prunus-lead',
    'session-architecture-review-lead',
    'session-0f8c1c1e-5a44-4b0a-9a37-1d1a4b7a4c22',
    '0f8c1c1e-5a44-4b0a-9a37-1d1a4b7a4c22',
  ];
  const seen = [];
  for (const fromId of SHAPES) {
    const rendered = renderEnvelope({
      ...base,
      fromId,
      fromTitle: '架构评审会话主脑组',
      messageId: '12a038d1607f',
      replyTo: 'e983a491b84f',
      threadId: 't-ab34f3faf77b',
      taskId: 't-b6362b37160d',
      text: '这一行是正文。',
    });
    const head = rendered.split('\n')[0];
    const foot = rendered.trimEnd().split('\n').at(-1);
    seen.push(`${fromId.length}:${head.length + foot.length}`);
    assert.ok(head.length + foot.length <= 190, `id length ${fromId.length} => header+footer = ${head.length + foot.length}`);
  }
  assert.equal(seen.join(' '), '29:147 32:150 44:162 36:154', `per-shape totals: ${seen.join(' ')}`);
});

test('3.14.0: the typical header must not grow past 165 even though the ceiling is 190', () => {
  // The hard ceiling covers the worst input; this guards the everyday shape so
  // "we have room for 190" never becomes "let's add a seventh field".
  const typical = renderEnvelope({
    ...base,
    fromId: 'session-developer-prunus-lead',
    fromTitle: '开发主脑',
    messageId: '12a038d1607f',
    replyTo: 'e983a491b84f',
    threadId: 't-ab34f3faf77b',
    taskId: 't-b6362b37160d',
    text: '这一行是正文。',
  });
  const head = typical.split('\n')[0];
  const foot = typical.trimEnd().split('\n').at(-1);
  assert.ok(head.length + foot.length <= 165, `typical header+footer = ${head.length}+${foot.length}=${head.length + foot.length}`);
});

test('a display name that itself starts with session- is not mistaken for an attribution line', () => {
  const rendered = renderEnvelope({
    ...base,
    fromTitle: 'session-ops',
    text: 'please look at this',
  });
  const parsed = parseEnvelope(rendered);
  assert.equal(parsed.from, 'session-parent', 'the header must survive its own display name');
  assert.equal(parsed.body, 'please look at this');
});

test('the legacy attribution line above an envelope is still tolerated', () => {
  const legacyAttribution = '【来自 😑 开发 · session-developer-prunus-lead】\n';
  const parsed = parseEnvelope(`${legacyAttribution}${renderEnvelope(base)}`);
  assert.equal(parsed.from, 'session-parent', 'the envelope header itself must not be stripped');
  assert.equal(parsed.body, 'please look at this');
});

test('an attribution line whose title contains ASCII parens is still stripped', () => {
  const attribution = '【来自 架构评审(临时) · session-architecture-review-lead · thread t-ab34f3faf77b】\n';
  const parsed = parseEnvelope(`${attribution}${renderEnvelope(base)}`);
  assert.equal(parsed.from, 'session-parent', 'the paren in the title must not defeat the strip');
  assert.equal(parsed.body, 'please look at this');
});

test('legacy envelopes still parse unchanged', () => {
  const parsed = parseEnvelope(legacy({ ...base, text: 'hello' }));
  assert.equal(parsed.fromTitle, 'parent');
  assert.equal(parsed.fromCwd, 'C:/work');
  assert.equal(parsed.threadId, 'th-1');
  assert.equal(parsed.messageId, 'm-1');
  assert.equal(parsed.body, 'hello');
});

test('a body that is not an envelope is still rejected', () => {
  assert.equal(parseEnvelope('just a plain message'), undefined);
  assert.equal(parseEnvelope('【来自某人】\nhello'), undefined);
});
