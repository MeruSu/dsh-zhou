/**
 * `mps_memo` and the task→done edit, exercised through the real tool registry.
 *
 * The tool is the only writer, so these tests are the contract the design asked
 * for: a valid memo is written whole, an over-budget one is refused with a code
 * and byte counts while the file on disk keeps its md5, and a finished task
 * flips one status word in `## 我在做什么`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';
import { installMemoSections, memoPath, validateMemo } from '../../lib/chief/memo.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

isolateDshHome('meru-memo-tool-');

const ROOT = 's-memo-root';
const DEV = 's-memo-dev';

function makeHost() {
  const state = { clock: 1_700_000_000_000, delivered: [] };
  const rows = [
    { sessionId: ROOT, title: 'root', cwd: 'C:\\root', projections: { values: { agentPreset: 'chief' } } },
    { sessionId: DEV, title: 'worker', cwd: 'C:\\dev', projections: { values: { agentPreset: 'dev' } } },
  ];
  const agentFor = (id) => ({
    id,
    inbox: { nextTurn: [], nextStep: [] },
    session: { id, snapshotEvents: () => [] },
    followup(message) { state.delivered.push({ id, mode: 'followup', message }); },
    steer() {},
    inject() {},
  });
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, when: options?.when, definition });
        return () => {};
      },
    },
    sessionController: {
      async list() { return { items: rows }; },
      async resolveAgent(sessionId) { return { agent: agentFor(sessionId) }; },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: ROOT, memo: true },
    logger: ctx.logger,
    clock: () => state.clock,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, name, preset] of [[ROOT, 'root', 'chief'], [DEV, 'worker', 'dev']]) {
    core.roster.upsert({ sessionId: id, title: name, preset, state: 'active', createdBy: id === ROOT ? '' : ROOT });
  }
  registerTools(ctx, core);
  return { core, state, regs };
}

const exec = (id) => ({ agent: { id, session: { header: { agentPreset: 'chief' } } } });

/** A body of exactly `size` bytes, in 150-character lines. */
function bodyOf(size) {
  if (size === 0) return '';
  // 150 keeps every line under the 160 B limit and few enough lines fit the
  // 24-line limit even with four large bodies; newlines count inside `size`.
  for (let k = Math.floor(size / 150); k >= 0; k -= 1) {
    if (k === 0) {
      if (size <= 150) return 'z'.repeat(size);
      break;
    }
    const rest = size - k * 150 - k;
    if (rest >= 1 && rest <= 150) {
      const lines = Array.from({ length: k }, () => 'z'.repeat(150));
      lines.push('z'.repeat(rest));
      return lines.join('\n');
    }
    if (size - k * 150 - (k - 1) === 0) {
      return Array.from({ length: k }, () => 'z'.repeat(150)).join('\n');
    }
  }
  throw new Error(`cannot build a ${size} B body`);
}

/** A memo whose four bodies are exactly `sizes` bytes. */
function memoOf(sizes) {
  const headings = ['## 我是谁', '## 我在做什么', '## 固定流程', '## 常联系'];
  const parts = [];
  for (let index = 0; index < headings.length; index += 1) {
    parts.push(headings[index], bodyOf(sizes[index]), '');
  }
  return `${parts.join('\n').trimEnd()}\n`;
}

function md5Of(file) {
  try {
    return createHash('md5').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

const memo = () => makeHost().regs.find((entry) => entry.name === 'mps_memo').definition;

test('mps_memo is registered and visible to every preset', () => {
  const { regs } = makeHost();
  const entry = regs.find((row) => row.name === 'mps_memo');
  assert.ok(entry, 'mps_memo must be registered');
  for (const preset of ['chief', 'maid', 'dev', 'clerk', 'scholar', 'temp', 'captain', 'standard']) {
    const activation = { agent: { id: 'caller', session: { header: { agentPreset: preset } } } };
    assert.equal(typeof entry.when === 'function' ? entry.when(activation) : true, true, preset);
  }
});

test('the memo tool disappears when the feature is off', () => {
  const { core, regs } = makeHost();
  core.config.memo = false;
  const entry = regs.find((row) => row.name === 'mps_memo');
  assert.equal(entry.when({ agent: { id: 'x', session: {} } }), false);
});

test('reading a memo that does not exist yet is not an error', async () => {
  const tool = memo();
  const result = await tool.execute({}, exec(DEV));
  assert.equal(result.ok, true);
  assert.equal(result.content, '');
  assert.match(result.message, /no memo yet/u);
});

test('a 1750 B memo is written whole, and reads back byte-identical', async () => {
  const tool = memo();
  const text = memoOf([200, 300, 1000, 182]);
  const checked = validateMemo(text);
  assert.equal(checked.ok, true, checked.ok ? '' : checked.message);
  assert.ok(checked.bytes < 2000 && checked.bytes >= 1700, `${checked.bytes} B`);
  const result = await tool.execute({ content: text }, exec(ROOT));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.written, true);
  assert.equal(result.bytes, checked.bytes);
  assert.equal(result.soft, true);
  assert.equal(fs.readFileSync(memoPath(ROOT), 'utf8'), text);

  const read = await tool.execute({}, exec(ROOT));
  assert.equal(read.content, text);
  assert.equal(read.sections.length, 4);
});

test('a 2188 B memo is refused and the file keeps its md5', async () => {
  const tool = memo();
  const before = memoOf([200, 300, 1000, 182]);
  assert.equal((await tool.execute({ content: before }, exec(ROOT))).ok, true);
  const target = memoPath(ROOT);
  const digest = md5Of(target);

  const over = memoOf([260, 360, 1150, 350]);
  assert.ok(Buffer.byteLength(over, 'utf8') > 2000);
  const result = await tool.execute({ content: over }, exec('s-memo-budget'));
  // Use the same Session whose file we are watching, so md5 is the whole story.
  const refused = await tool.execute({ content: over }, exec(ROOT));
  assert.equal(refused.ok, false);
  assert.equal(refused.written, false);
  assert.equal(refused.code, 'E_MEMO_TOO_LONG');
  assert.match(refused.message, /2000 B budget/u);
  assert.equal(refused.sections.length, 4);
  assert.equal(md5Of(target), digest, 'a refused write must not touch the file');
  assert.equal(fs.readFileSync(target, 'utf8'), before);
  // The same content under another Session never lands either.
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(memoPath('s-memo-budget')), false);
});

test('a dry run validates without writing', async () => {
  const tool = memo();
  const target = memoPath('s-memo-dry');
  const text = memoOf([100, 100, 100, 40]);
  const result = await tool.execute({ content: text, dry_run: true }, exec('s-memo-dry'));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.dryRun, true);
  assert.equal(result.written, false);
  assert.equal(fs.existsSync(target), false);
});

test('a wrongly shaped memo is refused with E_MEMO_BAD_SHAPE and no write', async () => {
  const tool = memo();
  const target = memoPath('s-memo-shape');
  const result = await tool.execute({ content: '## 我是谁\n只有一栏\n' }, exec('s-memo-shape'));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_MEMO_BAD_SHAPE');
  assert.equal(fs.existsSync(target), false);
});

test('CRLF is the same memo: it is stored with LF', async () => {
  const tool = memo();
  const lf = memoOf([80, 80, 80, 20]);
  const result = await tool.execute({ content: lf.replace(/\n/gu, '\r\n') }, exec(DEV));
  assert.equal(result.ok, true, result.message);
  assert.equal(fs.readFileSync(memoPath(DEV), 'utf8'), lf);
});

test('an empty template is created when the Agent is created, and not resurrected later', async () => {
  const handlers = {};
  const created = { id: 's-memo-new', ctx: { inject: () => ({ dispose() {} }) } };
  const ctx = {
    get: () => ({ list: () => [] }),
    on: (event, handler) => { handlers[event] = handler; },
    effect: () => {},
    logger: { warn() {} },
  };
  installMemoSections(ctx, { warn() {} });
  handlers['agent/created']({ agent: created });
  const target = memoPath('s-memo-new');
  assert.equal(fs.existsSync(target), true, 'a new Session gets the empty template');
  assert.match(fs.readFileSync(target, 'utf8'), /## 我是谁/u);
  fs.rmSync(target);
  // Reloading the plugin must not bring a deliberately deleted memo back.
  installMemoSections(ctx, { warn() {} });
  assert.equal(fs.existsSync(target), false);
});

test('closing a task marks its line done — the one automatic edit the memo allows', async () => {
  const { regs } = makeHost();
  const taskTool = regs.find((entry) => entry.name === 'mps_task').definition;
  const title = 'memo-task-alpha';
  const memoText = [
    '## 我是谁',
    '我是 root。',
    '',
    '## 我在做什么',
    `[进行] ${title}`,
    '[等谁] 等 worker 回报',
    '',
    '## 固定流程',
    '先读设计稿。',
    '',
    '## 常联系',
    's-memo-dev',
    '',
  ].join('\n');
  assert.equal(validateMemo(memoText).ok, true);
  fs.mkdirSync(path.dirname(memoPath(ROOT)), { recursive: true });
  fs.writeFileSync(memoPath(ROOT), memoText);

  const created = await taskTool.execute({ action: 'create', title }, exec(ROOT));
  const taskId = created.task.taskId;
  assert.ok(taskId);
  const updated = await taskTool.execute({ action: 'update', task_id: taskId, status: 'done' }, exec(ROOT));
  assert.equal(updated.task.status, 'done');

  const after = fs.readFileSync(memoPath(ROOT), 'utf8');
  assert.ok(after.includes(`[完成] ${title}`), after);
  assert.ok(after.includes('[等谁] 等 worker 回报'), 'only the finished task line changes');
  assert.ok(after.includes('先读设计稿。'), 'other columns are untouched');
});


// ---------------------------------------------------------------------------
// 3.27.0: `mps_memo` also answers "who am I" (the header block) and can write the
// caller's own roster row, now that `mps_whoami` and `mps_rename` are gone.
// ---------------------------------------------------------------------------

test('3.27.0: every reply starts with the six-field header, in the fixed order', async () => {
  const { regs } = makeHost();
  const memo = regs.find((entry) => entry.name === 'mps_memo').definition;
  const read = await memo.execute({}, exec(DEV));
  const fields = read.header.split('\n').map((line) => line.split(':')[0].trim());
  assert.deepEqual(fields, ['sessionId', 'name', 'description', 'leader', 'subs', 'positions'], 'fixed field order');
  const rendered = memo.output.render({}, read).map((block) => block.text).join('\n');
  assert.equal(rendered.startsWith('sessionId:'), true, 'the header is printed before everything else');
});

test('3.27.0: description and positions are written on the own row without touching the memo file', async () => {
  const { core, regs } = makeHost();
  const memo = regs.find((entry) => entry.name === 'mps_memo').definition;
  const before = fs.existsSync(memoPath(DEV));
  const value = await memo.execute({ description: '看门', positions: '验收' }, exec(DEV));
  assert.equal(value.ok, true, value.message);
  assert.deepEqual([...value.row].sort(), ['description', 'positions']);
  assert.equal(fs.existsSync(memoPath(DEV)), before, 'a row-only call creates no memo file');
  assert.equal(core.roster.entries.get(DEV).positions, '验收');
});

test('3.27.0: a bad positions value is refused before anything is written', async () => {
  const { regs } = makeHost();
  const memo = regs.find((entry) => entry.name === 'mps_memo').definition;
  const value = await memo.execute({ positions: 'x'.repeat(65) }, exec(DEV));
  assert.equal(value.ok, false);
  assert.equal(value.code, 'E_MEMO_POSITIONS');
});
