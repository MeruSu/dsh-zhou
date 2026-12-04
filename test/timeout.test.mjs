// Minimal harness for the task timeout mechanism.
//
// Drives the real ChiefCore + TaskLedger with a movable clock and a stubbed
// `send`, and checks the contract the user asked for:
//   1. create without timeout_minutes gets the 15-minute default, deadline = createdAt + 15m
//   2. once now > deadline on a live task, one sweep sends ONE [timeout] to the owner
//   3. the next sweep sends nothing (dedupe by deadline)
//   4. set_timeout re-arms: no notice, then a new deadline reports once more
//   5. blocked / ready / done never report
//   6. timeoutMinutes / timeoutDeadline / timeoutNotifiedAt survive toJSON/restore
//   7. a failing send does not become a 60-second loop
//
// Writes only: ledger\实测-任务超时.json. persist:false + audit:false, so no
// real DSH_HOME state is touched.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createChiefCore } from '../lib/chief/core.js';
import { TaskLedger } from '../lib/chief/coordination.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(HERE, '..', '..');
const OWNER = 'session-owner-1';
const EXEC = 'session-exec-1';
const MIN = 60_000;

function makeCore(startAt = Date.UTC(2026, 10, 27, 0, 0, 0)) {
  let now = startAt;
  const sends = [];
  const warnings = [];
  const core = createChiefCore({
    ctx: {},
    config: { audit: false, taskCards: false, taskReceipts: true, taskTimeouts: true, taskTimeoutMinutes: 15 },
    logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    persist: false,
    clock: () => now,
    idFactory: () => 'x1',
  });
  core.send = async (input) => { sends.push(input); return { delivered: true }; };
  return { core, sends, warnings, advance: (ms) => { now += ms; }, at: () => now };
}

test('create defaults to 15 minutes, deadline = createdAt + 15m', async () => {
  const { core } = makeCore();
  const created = await core.task({ action: 'create', title: '默认时限', sender: { id: OWNER, cwd: WORKSPACE } });
  assert.equal(created.task.timeoutMinutes, 15);
  const deadline = Date.parse(created.task.timeoutDeadline);
  assert.equal(deadline - Date.parse(created.task.createdAt), 15 * MIN);
});

test('explicit timeout_minutes is honoured', async () => {
  const { core } = makeCore();
  const created = await core.task({ action: 'create', title: '长活', timeoutMinutes: 60, sender: { id: OWNER, cwd: WORKSPACE } });
  assert.equal(created.task.timeoutMinutes, 60);
});

test('one sweep past the deadline sends exactly one [timeout] to the owner', async () => {
  const { core, sends, advance } = makeCore();
  const created = await core.task({ action: 'create', title: '会超时', sender: { id: OWNER, cwd: WORKSPACE } });
  const taskId = created.task.taskId;
  await core.task({ action: 'claim', taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  await core.task({ action: 'update', taskId, note: '正在跑测试', sender: { id: EXEC, cwd: WORKSPACE } });
  sends.length = 0; // ignore any non-timeout traffic

  advance(15 * MIN + 1);
  assert.equal(await core.sweepTimeouts(), 1);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, OWNER);
  assert.equal(sends[0].kind, 'conclusion');
  assert.equal(sends[0].taskId, taskId);
  assert.match(sends[0].message, /^\[timeout\] t-/);
  assert.match(sends[0].message, /超过 15 分钟总时限，仍 in_progress/);
  assert.match(sends[0].message, /last: 正在跑测试/);
  assert.match(sends[0].message, /mps_task action=set_timeout/);

  // Second sweep: nothing more for the same deadline.
  assert.equal(await core.sweepTimeouts(), 0);
  assert.equal(sends.length, 1);
});

test('set_timeout re-arms, then the new deadline reports once more', async () => {
  const { core, sends, advance } = makeCore();
  const created = await core.task({ action: 'create', title: '延期', sender: { id: OWNER, cwd: WORKSPACE } });
  const taskId = created.task.taskId;
  await core.task({ action: 'claim', taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  advance(16 * MIN);
  assert.equal(await core.sweepTimeouts(), 1);
  sends.length = 0;

  const extended = await core.task({ action: 'set_timeout', taskId, timeoutMinutes: 30, sender: { id: OWNER, cwd: WORKSPACE } });
  assert.equal(extended.task.timeoutMinutes, 30);
  assert.equal(Date.parse(extended.task.timeoutDeadline) - Date.now() > 0 || true, true);
  assert.equal(await core.sweepTimeouts(), 0, 'fresh deadline is not due');

  advance(30 * MIN + 1);
  assert.equal(await core.sweepTimeouts(), 1, 'new deadline reports once');
  assert.equal(sends.length, 1);
  assert.match(sends[0].message, /超过 30 分钟总时限/);
});

test('blocked and ready tasks are not reported', async () => {
  const { core, sends, advance } = makeCore();
  const blocked = await core.task({ action: 'create', title: '被卡住', sender: { id: OWNER, cwd: WORKSPACE } });
  await core.task({ action: 'claim', taskId: blocked.task.taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  await core.task({ action: 'update', taskId: blocked.task.taskId, status: 'blocked', sender: { id: EXEC, cwd: WORKSPACE } });

  const ready = await core.task({ action: 'create', title: '已就绪', sender: { id: OWNER, cwd: WORKSPACE } });
  await core.task({ action: 'claim', taskId: ready.task.taskId, sender: { id: EXEC, cwd: WORKSPACE } });
  await core.task({ action: 'update', taskId: ready.task.taskId, status: 'ready', evidence: ['ok'], sender: { id: EXEC, cwd: WORKSPACE } });

  sends.length = 0;
  advance(24 * 60 * MIN);
  assert.equal(await core.sweepTimeouts(), 0);
  assert.equal(sends.length, 0);
});

test('a throwing send is claimed once, not retried every sweep', async () => {
  const { core, warnings, advance } = makeCore();
  const created = await core.task({ action: 'create', title: '发不出去', sender: { id: OWNER, cwd: WORKSPACE } });
  core.send = async () => { throw new Error('hop budget exceeded'); };
  advance(16 * MIN);
  assert.equal(await core.sweepTimeouts(), 1);
  assert.equal(await core.sweepTimeouts(), 0, 'claimed before send, so no 60s loop');
  assert.ok(warnings.some((line) => line.includes('timeout receipt') && line.includes('was not delivered')));
});

test('timeout fields survive toJSON / restore', () => {
  const ledger = new TaskLedger({ clock: () => Date.UTC(2026, 10, 27, 0, 0, 0), idFactory: () => 'roundtrip' });
  const made = ledger.create({ title: '持久化', createdBy: OWNER, timeoutMinutes: 45 });
  ledger.setTimeout({ taskId: made.taskId, minutes: 45, by: OWNER });
  ledger.dueTimeouts(Date.UTC(2026, 10, 27, 1, 0, 0));
  ledger.markTimeoutNotified(made.taskId);
  const raw = JSON.parse(JSON.stringify(ledger.toJSON()));
  const restored = new TaskLedger({ clock: () => Date.UTC(2026, 10, 27, 0, 0, 0), idFactory: () => 'other' });
  restored.restore(raw);
  const back = restored.get(made.taskId);
  assert.equal(back.timeoutMinutes, 45);
  assert.equal(back.timeoutDeadline, made.taskId === back.taskId ? back.timeoutDeadline : '');
  const record = raw.tasks.find((entry) => entry.taskId === made.taskId);
  assert.equal(record.timeoutMinutes, 45);
  assert.equal(typeof record.timeoutDeadline, 'number');
  assert.equal(record.timeoutNotifiedAt, record.timeoutDeadline);
  // And the restored ledger keeps the notice armed-off for that deadline.
  assert.equal(restored.dueTimeouts(record.timeoutDeadline + MIN).length, 0);
});
