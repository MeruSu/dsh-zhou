/**
 * 2.9.1 — two writers must not silently replace one memo.
 *
 * The rule being pinned: a write that names the content it expects (`expected_hash`)
 * either lands on exactly that content or is refused with `E_MEMO_CONFLICT`. It
 * never "wins" by being later. The reason is not tidiness — the memo holds a
 * Session's own statement of who it is, and a silent overwrite deletes one
 * writer's self-description without either of them noticing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';
import {
  memoHash,
  memoPath,
  readMemoFile,
  validateMemo,
  writeMemoFile,
} from '../../lib/chief/memo.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

isolateDshHome('meru-memo-conflict-');

const A = 's-conflict-a';
const B = 's-conflict-b';

function memo(title) {
  return `## 我是谁\n${title}\n\n## 我在做什么\n[进行] 测冲突\n\n## 固定流程\n无\n\n## 常联系\n无\n`;
}

test('a read returns a hash that a matching write accepts', () => {
  const first = writeMemoFile(A, memo('第一个作者'));
  assert.equal(first.ok, true);
  const read = readMemoFile(A);
  assert.equal(read.status, 'ok');
  assert.equal(read.hash, memoHash(read.text));
  assert.equal(read.hash, first.hash);

  const second = writeMemoFile(A, memo('第一个作者改稿'), { expectedHash: read.hash });
  assert.equal(second.ok, true);
  assert.notEqual(second.hash, first.hash);
});

test('a write carrying a stale hash is refused and the file keeps the other writer’s text', () => {
  writeMemoFile(B, memo('作者甲'));
  const read = readMemoFile(B);
  // 乙 read the same content, then 甲 wrote in between.
  const theirs = writeMemoFile(B, memo('作者甲的新版本'), { expectedHash: read.hash });
  assert.equal(theirs.ok, true);

  const mine = writeMemoFile(B, memo('作者乙'), { expectedHash: read.hash });
  assert.equal(mine.ok, false);
  assert.equal(mine.code, 'E_MEMO_CONFLICT');
  assert.equal(mine.currentHash, theirs.hash);
  // 2.9.2: the refusal carries the winning text, so the caller can merge instead of
  // guessing which version to drop.
  assert.match(mine.currentText, /作者甲的新版本/u);
  // Nothing was replaced: the loser's text never reached the disk.
  assert.match(fs.readFileSync(memoPath(B), 'utf8'), /作者甲的新版本/u);
  assert.doesNotMatch(fs.readFileSync(memoPath(B), 'utf8'), /作者乙/u);
});

test('expectedHash:null means "I read it as absent" and refuses a file that now exists', () => {
  const fresh = 's-conflict-fresh';
  const created = writeMemoFile(fresh, memo('空位'), { expectedHash: null });
  assert.equal(created.ok, true);
  const again = writeMemoFile(fresh, memo('抢占'), { expectedHash: null });
  assert.equal(again.ok, false);
  assert.equal(again.code, 'E_MEMO_CONFLICT');
  assert.match(fs.readFileSync(memoPath(fresh), 'utf8'), /空位/u);
});

test('an unconditional write (no expectedHash) still lands — the common single-writer case', () => {
  const id = 's-conflict-solo';
  writeMemoFile(id, memo('独写'));
  const second = writeMemoFile(id, memo('独写改稿'));
  assert.equal(second.ok, true);
  assert.match(fs.readFileSync(memoPath(id), 'utf8'), /独写改稿/u);
});

/** A minimal Host so the tool contract can be checked end to end. */
function makeHost() {
  const rows = [
    { sessionId: A, title: 'a', cwd: 'C:\\a', projections: { values: { agentPreset: 'chief' } } },
  ];
  const regs = [];
  const ctx = {
    tools: { register(definition, options) { regs.push({ definition, options }); return () => {}; } },
    sessionController: {
      async list() { return { items: rows }; },
      async resolveAgent(id) {
        return { agent: { id, inbox: { nextTurn: [], nextStep: [] }, session: { id, snapshotEvents: () => [] }, followup() {}, steer() {}, inject() {} } };
      },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({ ctx, config: { persistState: false, mainBrainId: A, memo: true }, logger: ctx.logger, persist: false });
  core.attach(ctx);
  core.roster.upsert({ sessionId: A, title: 'a', preset: 'chief', state: 'active', createdBy: '' });
  registerTools(ctx, core);
  const tool = regs.find((entry) => entry.definition.name === 'mps_memo').definition;
  return { tool, exec: { agent: { id: A, session: { header: { agentPreset: 'chief' } } } } };
}

test('mps_memo: the read hands back a hash and the write honours expected_hash', async () => {
  const { tool, exec } = makeHost();
  const created = await tool.execute({ content: memo('工具写') }, exec);
  assert.equal(created.ok, true);
  assert.equal(created.hash, memoHash(fs.readFileSync(memoPath(A))));

  const read = await tool.execute({}, exec);
  assert.equal(read.ok, true);
  assert.equal(read.hash, created.hash);

  // Someone else writes; the tool's conditional write must refuse.
  writeMemoFile(A, memo('别处写的'));

  const stale = await tool.execute({ content: memo('工具再写'), expected_hash: read.hash }, exec);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'E_MEMO_CONFLICT');
  assert.equal(stale.hash, memoHash(fs.readFileSync(memoPath(A))));
  assert.match(fs.readFileSync(memoPath(A), 'utf8'), /别处写的/u);
  assert.match(stale.currentText, /别处写的/u, 'the conflict payload carries the text that won');

  // With the fresh hash the same write goes through.
  const fresh = await tool.execute({ content: memo('工具再写'), expected_hash: stale.hash }, exec);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.written, true);
  assert.equal(validateMemo(fs.readFileSync(memoPath(A), 'utf8')).ok, true);
});

test('a huge file (written by something else) is excerpted, not pasted whole', () => {
  const id = 's-conflict-big';
  const big = memo('大文件').padEnd(9000, 'x');
  writeMemoFile(id, big);
  const refused = writeMemoFile(id, memo('想写'), { expectedHash: 'f'.repeat(64) });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_MEMO_CONFLICT');
  assert.ok(refused.currentText.length < 400, 'the payload stays small');
  assert.match(refused.currentText, /\d+ B on disk; only the first 200 characters are shown/u, 'but says how big the real file is');
});

/**
 * 2.9.4 — a value that is not a hash string is a caller mistake, not "no
 * condition". Before the guard, a number fell through to `undefined` and the
 * write landed unconditionally, silently replacing the other writer's text: the
 * exact outcome 2.9.1 exists to prevent, reached by a typo instead of a race.
 */
async function refusedHashWrite(expected_hash) {
  const { tool, exec } = makeHost();
  writeMemoFile(A, memo('磁盘上的版本'));
  const before = fs.readFileSync(memoPath(A));
  // Two layers can refuse, and both are correct: the tool guard (3.9.x,
  // E_MEMO_BAD_ARG) and, since 3.11.0, the toolkit oneOf check, which fires
  // first for anything that is neither a string nor null.
  const result = await tool.execute({ content: memo('要覆盖的版本'), expected_hash }, exec).catch((err) => {
    assert.match(err.message, /"expected_hash" must match one of: string \| null/u);
    return { ok: false, code: 'E_TOOLKIT_ARGS', written: false, message: err.message };
  });
  assert.equal(result.ok, false);
  assert.ok(result.code === 'E_MEMO_BAD_ARG' || result.code === 'E_TOOLKIT_ARGS', result.code);
  assert.equal(result.written, false);
  if (result.code === 'E_MEMO_BAD_ARG') {
    assert.match(result.message, /expected_hash must be the hash string a read returned, or null meaning "I read it as absent"; got /u);
  }
  const after = fs.readFileSync(memoPath(A));
  assert.ok(after.equals(before), 'not one byte reached the disk');
  assert.match(after.toString('utf8'), /磁盘上的版本/u);
  return result;
}

test('mps_memo refuses a numeric expected_hash instead of writing unconditionally', async () => {
  const result = await refusedHashWrite(123);
  assert.match(result.message, /got a number \(123\)|must match one of: string \| null/u);
});

test('mps_memo refuses an object expected_hash instead of writing unconditionally', async () => {
  const result = await refusedHashWrite({ hash: 'whatever' });
  assert.match(result.message, /got an object|must match one of: string \| null/u);
});

test('mps_memo refuses a boolean expected_hash instead of writing unconditionally', async () => {
  const result = await refusedHashWrite(true);
  assert.match(result.message, /got a boolean \(true\)|must match one of: string \| null/u);
});

test('mps_memo refuses an empty expected_hash — a read hands back "" only when there is no file', async () => {
  const result = await refusedHashWrite('');
  assert.match(result.message, /got an empty string/u);
});

test('mps_memo: a hash string a read returned still works after the type guard', async () => {
  const { tool, exec } = makeHost();
  writeMemoFile(A, memo('守卫前'));
  const read = await tool.execute({}, exec);
  const written = await tool.execute({ content: memo('守卫后'), expected_hash: read.hash }, exec);
  assert.equal(written.ok, true);
  assert.equal(written.written, true);
  assert.match(fs.readFileSync(memoPath(A), 'utf8'), /守卫后/u);
});
