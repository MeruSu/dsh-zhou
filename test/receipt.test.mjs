// Minimal harness for the task completion receipt (v1.0.20 semantics).
//
// It drives the real ChiefCore (task ledger + receipt path) with a fake ctx and a
// stubbed `send`, then checks the four rules that matter:
//   1. executor reports ready            -> exactly one conclusion to the owner
//   2. the same report repeated          -> nothing more (dedupe by taskId:status)
//   3. owner closes its own task         -> nothing (no self-applause)
//   4. executor reports done, no evidence -> one receipt, body says 无 evidence
// plus: a blocked report sends nothing, and the old per-turn "still in_progress"
// path is gone from the source.
//
// Writes only: ledger\实测-任务回执.json. Never touches DSH_HOME's real state
// (persist:false, audit:false) or any profile.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createChiefCore } from '../lib/chief/core.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(HERE, '..', '..');

/** A core with no Host services: only what the task receipt path touches. */
function makeCore() {
  const sends = [];
  const warnings = [];
  const core = createChiefCore({
    ctx: {},
    config: { audit: false, taskCards: false, taskReceipts: true },
    logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    persist: false,
    clock: () => Date.UTC(2026, 10, 27, 0, 0, 0),
    idFactory: () => 'x1',
  });
  core.send = async (input) => {
    sends.push(input);
    return { delivered: true, messageId: `m-${sends.length}` };
  };
  return { core, sends, warnings };
}

const OWNER = 'session-owner-1';
const EXEC = 'session-exec-1';

test('ready by executor sends exactly one conclusion to the owner', async () => {
  const { core, sends } = makeCore();
  const created = await core.task({ action: 'create', title: '写一格回执', sender: { id: OWNER, cwd: WORKSPACE } });
  const taskId = created.task.taskId;
  await core.task({ action: 'claim', taskId, sender: { id: EXEC, cwd: WORKSPACE } });

  await core.task({
    action: 'update',
    taskId,
    status: 'ready',
    evidence: ['node --test test/guard.test.js -> 13 pass', 'commit abc1234'],
    note: 'done, please review',
    sender: { id: EXEC, cwd: WORKSPACE },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(sends.length, 1, 'one receipt for the first ready');
  const [receipt] = sends;
  assert.equal(receipt.to, OWNER);
  assert.equal(receipt.kind, 'conclusion');
  assert.equal(receipt.taskId, taskId);
  assert.match(receipt.message, /^\[completion\] t-/);
  assert.match(receipt.message, /— now ready\./);
  assert.match(receipt.message, /evidence:/);
  assert.match(receipt.message, /- node --test test\/guard\.test\.js -> 13 pass/);
  assert.match(receipt.message, /note: done, please review/);
  assert.match(receipt.message, /review with mps_read task=t-/);

  // The same report again must not produce a second message.
  await core.task({
    action: 'update',
    taskId,
    status: 'ready',
    note: 'again',
    sender: { id: EXEC, cwd: WORKSPACE },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sends.length, 1, 'dedupe: same taskId:status only once');
});

test('owner closing its own task sends nothing', async () => {
  const { core, sends } = makeCore();
  const created = await core.task({ action: 'create', title: 'self close', sender: { id: OWNER, cwd: WORKSPACE } });
  const taskId = created.task.taskId;
  await core.task({ action: 'claim', taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  await core.task({ action: 'update', taskId, status: 'ready', evidence: ['done'], sender: { id: EXEC, cwd: WORKSPACE } });
  sends.length = 0; // drop the ready receipt; we only look at the owner's own done

  await core.task({ action: 'update', taskId, status: 'done', sender: { id: OWNER, cwd: WORKSPACE } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sends.length, 0, 'owner updating its own task is not news');
});

test('done without evidence still sends, flagged 无 evidence', async () => {
  const { core, sends } = makeCore();
  const created = await core.task({ action: 'create', title: 'no proof', sender: { id: OWNER, cwd: WORKSPACE } });
  const taskId = created.task.taskId;
  await core.task({ action: 'claim', taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  await core.task({ action: 'update', taskId, status: 'done', sender: { id: EXEC, cwd: WORKSPACE } });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(sends.length, 1);
  assert.match(sends[0].message, /— now done\./);
  assert.match(sends[0].message, /无 evidence（空口报）/);
});

test('blocked is not a completion and sends nothing', async () => {
  const { core, sends } = makeCore();
  const created = await core.task({ action: 'create', title: 'blocked one', sender: { id: OWNER, cwd: WORKSPACE } });
  const taskId = created.task.taskId;
  await core.task({ action: 'claim', taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  await core.task({ action: 'update', taskId, status: 'blocked', note: 'waiting', sender: { id: EXEC, cwd: WORKSPACE } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sends.length, 0);
});

test('a throwing send never breaks the update', async () => {
  const { core, warnings } = makeCore();
  const created = await core.task({ action: 'create', title: 'send fails', sender: { id: OWNER, cwd: WORKSPACE } });
  const taskId = created.task.taskId;
  await core.task({ action: 'claim', taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  core.send = async () => { throw new Error('hop budget exceeded'); };
  const result = await core.task({ action: 'update', taskId, status: 'ready', evidence: ['x'], sender: { id: EXEC, cwd: WORKSPACE } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(result.task.status, 'ready');
  assert.ok(warnings.some((line) => line.includes('was not delivered')), 'warn, not throw');
});

test('the old per-turn in_progress receipt path is gone from the source', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'lib', 'chief', 'core.js'), 'utf8');
  assert.equal(source.includes('#pushTaskReceipts'), false);
  assert.equal(source.includes('still ${task.status} after this turn'), false);
  assert.equal(source.includes('#lastAssistantText'), false);
  assert.ok(source.includes('#pushCompletionReceipt'));
  // A turn/end hook must no longer push any receipt (a comment may name it).
  const attach = source.slice(source.indexOf('attach(ctx)'), source.indexOf('#injectTaskCard'));
  assert.equal(/this\.#pushCompletionReceipt\s*\(/.test(attach), false);
  assert.equal(/this\.#pushTaskReceipts\s*\(/.test(attach), false);
});
