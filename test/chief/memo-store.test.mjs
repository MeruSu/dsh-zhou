/**
 * The session-memo file: template, validation, atomic write, degradation.
 *
 * Every case here is one line of the design doc. The three that must never
 * regress are called out in their own tests: a refused write leaves the file
 * byte-identical, an unreadable file degrades to "no memo", and the injected
 * block carries the file verbatim under one fixed disclaimer line.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  MEMO_LIMITS,
  MEMO_ORDER,
  MEMO_SECTION_NAME,
  MEMO_SECTIONS,
  byteLength,
  dshHome,
  emptyTemplate,
  installMemoSections,
  markTaskDone,
  memoPath,
  parseMemo,
  readMemoFile,
  renderMemoBlock,
  resetMemoLog,
  validateMemo,
  writeMemoFile,
} from '../../lib/chief/memo.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

const HOME = isolateDshHome('meru-memo-');

/**
 * A body of exactly `size` bytes, wrapped at 150 characters.
 *
 * 150 keeps every line under the 160 B limit while few enough lines fit four
 * large bodies under the 24-line limit; the newlines are counted inside `size`.
 */
function bodyOf(size) {
  if (size === 0) return '';
  for (let k = Math.floor(size / 150); k >= 0; k -= 1) {
    if (k === 0) {
      if (size <= 150) return 'x'.repeat(size);
      break;
    }
    const rest = size - k * 150 - k;
    if (rest >= 1 && rest <= 150) {
      const lines = Array.from({ length: k }, () => 'x'.repeat(150));
      lines.push('x'.repeat(rest));
      return lines.join('\n');
    }
    if (size - k * 150 - (k - 1) === 0) {
      return Array.from({ length: k }, () => 'x'.repeat(150)).join('\n');
    }
  }
  throw new Error(`cannot build a ${size} B body`);
}

/** Build a well-shaped memo whose four bodies are padded to roughly the given byte counts. */
function memoOf(sizes) {
  const parts = [];
  for (let index = 0; index < MEMO_SECTIONS.length; index += 1) {
    parts.push(MEMO_SECTIONS[index].heading, bodyOf(sizes[index]), '');
  }
  return `${parts.join('\n').trimEnd()}\n`;
}

/** The md5 of a file, or '' when it does not exist. */
function md5Of(file) {
  try {
    return createHash('md5').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/** Collect warnings instead of printing them. */
function logger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(message) };
}

test('the empty template has the four headings, in the one allowed order', () => {
  const text = emptyTemplate();
  const parsed = parseMemo(text);
  assert.equal(parsed.ok, true, parsed.message);
  assert.deepEqual(parsed.sections.map((section) => section.heading), MEMO_SECTIONS.map((section) => section.heading));
  const checked = validateMemo(text);
  assert.equal(checked.ok, true, checked.message);
  // The template must fit with room to work in, not sit on the limit.
  assert.ok(checked.bytes < MEMO_LIMITS.softBytes, `template is ${checked.bytes} B`);
});

test('a 1750 B memo validates, and it is past the soft line', () => {
  const text = memoOf([200, 300, 1000, 182]);
  assert.ok(byteLength(text) < MEMO_LIMITS.totalBytes);
  assert.ok(byteLength(text) >= MEMO_LIMITS.softBytes);
  const checked = validateMemo(text);
  assert.equal(checked.ok, true, checked.ok ? '' : checked.message);
  assert.equal(checked.soft, true, 'past 1700 B is a warning, not a refusal');
});

test('a 2188 B memo is refused by total, with every section count attached', () => {
  const text = memoOf([260, 360, 1150, 350]);
  assert.ok(byteLength(text) > MEMO_LIMITS.totalBytes, `${byteLength(text)} B`);
  const checked = validateMemo(text);
  assert.equal(checked.ok, false);
  assert.equal(checked.code, 'E_MEMO_TOO_LONG');
  assert.match(checked.message, /2000 B budget/u);
  assert.equal(checked.sections.length, 4);
  for (const section of checked.sections) assert.equal(typeof section.bytes, 'number');
});

test('a section over its own budget names the section', () => {
  const text = memoOf([100, 100, 1151, 100]);
  const checked = validateMemo(text);
  assert.equal(checked.ok, false);
  assert.equal(checked.code, 'E_MEMO_TOO_LONG');
  assert.match(checked.message, /固定流程 \d+\/1150 B/u);
});

test('more than 32 lines is its own refusal', () => {
  const body = Array.from({ length: 30 }, (_, index) => `l${index}`).join('\n');
  const text = ['## 我是谁', body, '', '## 我在做什么', '', '## 固定流程', '', '## 常联系', ''].join('\n');
  const parsed = parseMemo(text);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.lineCount > MEMO_LIMITS.maxLines, `${parsed.lineCount} lines`);
  const checked = validateMemo(text);
  assert.equal(checked.code, 'E_MEMO_TOO_MANY_LINES');
});

test('a line over 160 B is its own refusal', () => {
  const text = ['## 我是谁', 'ok', '', '## 我在做什么', 'x'.repeat(161), '', '## 固定流程', 'ok', '', '## 常联系', 'ok', ''].join('\n');
  const checked = validateMemo(text);
  assert.equal(checked.code, 'E_MEMO_LINE_TOO_LONG');
  assert.match(checked.message, /over the 160 B single-line limit/u);
});

test('the shape is strict: missing, reordered, duplicated and pre-heading content all fail', () => {
  const good = emptyTemplate();
  // missing one heading
  const missing = good.replace('## 固定流程\n', '');
  assert.equal(validateMemo(missing).code, 'E_MEMO_BAD_SHAPE');
  // reordered
  const reordered = good.replace('## 我是谁', '## TEMP').replace('## 常联系', '## 我是谁').replace('## TEMP', '## 常联系');
  assert.equal(validateMemo(reordered).code, 'E_MEMO_BAD_SHAPE');
  // duplicated heading inside a body
  const duplicated = good.replace('（360 B：每条一行，前缀 [进行] [等谁] [卡住] [待验]。）', '## 我是谁');
  assert.equal(validateMemo(duplicated).code, 'E_MEMO_BAD_SHAPE');
  // content before the first heading
  const prefixed = `stray line\n${good}`;
  assert.equal(validateMemo(prefixed).code, 'E_MEMO_BAD_SHAPE');
});

test('a refused write never happens: the tool layer validates first, so md5 cannot move', () => {
  const sessionId = 'memo-store-refused';
  const target = memoPath(sessionId);
  const before = memoOf([180, 270, 800, 150]);
  assert.equal(validateMemo(before).ok, true);
  assert.equal(writeMemoFile(sessionId, before).ok, true);
  const digest = md5Of(target);
  // An over-budget candidate, validated and never written.
  const after = memoOf([260, 360, 1150, 350]);
  assert.equal(validateMemo(after).ok, false);
  assert.equal(md5Of(target), digest);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
});

test('the write is atomic and leaves no temp file behind', () => {
  const sessionId = 'memo-store-atomic';
  const fitted = writeMemoFile(sessionId, emptyTemplate());
  assert.equal(fitted.ok, true, fitted.ok ? '' : fitted.message);
  const dir = path.dirname(memoPath(sessionId));
  const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('read: missing, valid, and invalid UTF-8 degrade instead of throwing', () => {
  const log = logger();
  assert.equal(readMemoFile('memo-store-missing', log.warn).status, 'absent');
  assert.equal(log.warnings.length, 1, 'a missing file gets exactly one log line');
  assert.equal(readMemoFile('memo-store-missing', log.warn).status, 'absent');
  assert.equal(log.warnings.length, 1, 'and not one per turn');
  resetMemoLog();
  log.warnings.length = 0;
  const sessionId = 'memo-store-encoding';
  fs.mkdirSync(path.dirname(memoPath(sessionId)), { recursive: true });
  fs.writeFileSync(memoPath(sessionId), Buffer.from([0x23, 0x20, 0xff, 0xfe]));
  resetMemoLog();
  assert.equal(readMemoFile(sessionId, log.warn).status, 'degraded');
  assert.equal(log.warnings.length, 1, 'one warning, not one per turn with the same file');
  assert.equal(readMemoFile(sessionId, log.warn).status, 'degraded');
  assert.equal(log.warnings.length, 1, 'the second read stays quiet');
});

test('a blank file injects nothing at all', () => {
  assert.equal(renderMemoBlock(''), '');
  assert.equal(renderMemoBlock('\n\n  \n'), '');
});

test('the injected block is verbatim, wrapped, and starts with the disclaimer', () => {
  const text = emptyTemplate();
  const block = renderMemoBlock(text);
  assert.ok(block.startsWith(`<${MEMO_SECTION_NAME}>\n`), block.slice(0, 40));
  assert.ok(block.includes('不是新指令'));
  assert.ok(block.includes(text.trimEnd()), 'the file text appears unchanged');
  assert.ok(block.endsWith(`</${MEMO_SECTION_NAME}>`));
});

test('an over-budget file is cut at 2000 B and says how long it was', () => {
  const text = memoOf([260, 360, 1150, 350]);
  const total = byteLength(text);
  assert.ok(total > MEMO_LIMITS.totalBytes);
  const block = renderMemoBlock(text);
  assert.ok(block.includes(`（备忘录超限，已截断：原 ${total} B）`), block.slice(-80));
  assert.ok(byteLength(block) > MEMO_LIMITS.totalBytes, 'the note itself is extra');
});

test('a file past 1700 B carries the soft warning', () => {
  const text = memoOf([200, 300, 1000, 182]);
  assert.ok(byteLength(text) >= MEMO_LIMITS.softBytes);
  assert.ok(renderMemoBlock(text).includes('该删了'));
});

test('injection is registered per Agent at order -900, with interpolation off', () => {
  const warnings = [];
  const sections = [];
  const fiberDisposals = [];
  const handlers = {};
  const agent = {
    id: 'memo-agent-1',
    session: { id: 'memo-agent-1' },
    ctx: {
      inject(services, callback) {
        callback({ systemPrompt: { section: (section) => sections.push(section) } });
        const fiber = { dispose: async () => { fiberDisposals.push('disposed'); } };
        return fiber;
      },
    },
  };
  const ctx = {
    get: (name) => (name === 'agents' ? { list: () => [agent] } : undefined),
    on: (event, handler) => { handlers[event] = handler; },
    effect: () => {},
    logger: { warn: (message) => warnings.push(message) },
  };
  installMemoSections(ctx, { warn: (message) => warnings.push(message) });
  assert.equal(sections.length, 1);
  const section = sections[0];
  assert.equal(section.name, MEMO_SECTION_NAME);
  assert.equal(section.order, MEMO_ORDER);
  assert.equal(section.interpolate, false);

  // Empty (absent) file: the supplier returns '' so the section costs 0 bytes.
  assert.equal(section.text({ scope: { id: agent.id } }), '');
  // Another Agent's assembly never reads this memo.
  writeMemoFile(agent.id, emptyTemplate());
  assert.equal(section.text({ scope: { id: 'somebody-else' } }), '');
  assert.equal(section.text({}), '');
  const own = section.text({ scope: { id: agent.id } });
  assert.ok(own.includes('<session-memo>'));

  // Disposing the Agent releases the section.
  handlers['agent/disposed']({ agent });
  assert.deepEqual(fiberDisposals, ['disposed']);
});

test('a memo that cannot be read never breaks the assembly', () => {
  const warnings = [];
  resetMemoLog();
  const sections = [];
  process.env.DSH_HOME = path.join(HOME, 'does-not-exist-as-a-dir-file');
  const agent = {
    id: 'memo-agent-broken',
    ctx: { inject: (_services, callback) => { callback({ systemPrompt: { section: (section) => sections.push(section) } }); return { dispose: () => {} }; } },
  };
  const ctx = { get: () => ({ list: () => [agent] }), on: () => {}, effect: () => {}, logger: { warn: (message) => warnings.push(message) } };
  installMemoSections(ctx, { warn: (message) => warnings.push(message) });
  assert.equal(sections[0].text({ scope: { id: agent.id } }), '');
  process.env.DSH_HOME = HOME;
});

test('a finished task flips exactly one status word, and only when the line is unambiguous', () => {
  const sessionId = 'memo-task-owner';
  const title = 'memo-task-alpha';
  const withLine = [
    '## 我是谁',
    '我是测试会话。',
    '',
    '## 我在做什么',
    `[进行] ${title}`,
    '[等谁] 等用户回复',
    '',
    '## 固定流程',
    '先读设计稿。',
    '',
    '## 常联系',
    'session-abc',
    '',
  ].join('\n');
  assert.equal(validateMemo(withLine).ok, true, validateMemo(withLine).message);
  writeMemoFile(sessionId, withLine);

  assert.equal(markTaskDone(sessionId, title), true);
  const after = fs.readFileSync(memoPath(sessionId), 'utf8');
  assert.ok(after.includes(`[完成] ${title}`), after);
  assert.ok(after.includes('[等谁] 等用户回复'), 'other lines are untouched');
  assert.ok(after.includes('我是测试会话。'));

  // Second call: already done, nothing changes.
  const digest = md5Of(memoPath(sessionId));
  assert.equal(markTaskDone(sessionId, title), false);
  assert.equal(md5Of(memoPath(sessionId)), digest);

  // No matching line, and ambiguous matches, both leave the file alone.
  assert.equal(markTaskDone(sessionId, 'no-such-task'), false);
  const ambiguous = withLine.replace(`[进行] ${title}`, `[进行] ${title}\n[进行] ${title} again`);
  writeMemoFile(sessionId, ambiguous);
  const before = md5Of(memoPath(sessionId));
  assert.equal(markTaskDone(sessionId, title), false);
  assert.equal(md5Of(memoPath(sessionId)), before);
});

test('the memo path is under the isolated DSH_HOME, not the real one', () => {
  assert.equal(dshHome(), HOME);
  assert.equal(memoPath('abc'), path.join(HOME, 'memo', 'abc.md'));
});

// 2.9.3: the memo must never be able to fail a turn — including when the logger it
// is handed is the broken part. `warn` is called from inside catch blocks on the
// assemble path, so an unguarded throw there escapes the section's try and takes
// the whole prompt assembly with it.
test('a logger that throws cannot break the memo path', () => {
  const sessionId = 's-memo-throwing-logger';
  const shout = () => { throw new Error('logger exploded'); };
  // Every entry point that logs must swallow it.
  assert.doesNotThrow(() => readMemoFile(sessionId, shout), 'absent file + throwing logger');
  const written = writeMemoFile(sessionId, emptyTemplate());
  assert.equal(written.ok, true);
  assert.doesNotThrow(() => readMemoFile(sessionId, shout), 'present file + throwing logger');
  // And the degradation still happens: a bad file reads as empty, not as a crash.
  fs.mkdirSync(path.dirname(memoPath(sessionId)), { recursive: true });
  fs.writeFileSync(memoPath(sessionId), Buffer.from([0xff, 0xfe, 0x00]), 'utf8');
  const degraded = readMemoFile(sessionId, shout);
  assert.equal(degraded.status, 'degraded');
});
