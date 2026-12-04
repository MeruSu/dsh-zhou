import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../lib/chief/core.js';
import { registerTools } from '../lib/chief/tools.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

/**
 * Regression test for the `mps_task action=update` output bug: notes created
 * with a numeric `at` made the tool's output schema reject the whole result
 * (`value.task.noteTexts[0].at must be a string`), so `update` failed while
 * `create` and `get` looked fine. The view must hand out ISO strings only.
 */

function makeHost() {
  const ctx = {
    sessionController: {
      async list() {
        return { items: [] };
      },
      async resolveAgent() {
        return { error: 'not-implemented' };
      },
    },
    get() {
      return undefined;
    },
    on() {},
    logger: { info() {}, warn() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.send = async () => ({ delivered: true });
  core.attach(ctx);
  const regs = [];
  const toolCtx = {
    tools: {
      register(definition) {
        regs.push(definition);
        return () => {};
      },
    },
    get() {
      return undefined;
    },
    logger: ctx.logger,
  };
  registerTools(toolCtx, core);
  const taskTool = regs.find((definition) => definition.name === 'mps_task');
  assert.ok(taskTool, 'mps_task is registered');
  const exec = { agent: { id: 's-main', session: { header: { agentPreset: 'chief' } } }, signal: undefined };
  return { core, chiefTask: taskTool, exec };
}

/** Every timestamp the model can see must already be a string. */
function assertStringTimestamps(task, where) {
  for (const note of task.notes ?? []) {
    assert.equal(typeof note.at, 'string', `${where}: notes[].at must be a string, got ${typeof note.at}`);
  }
  for (const note of task.noteTexts ?? []) {
    assert.equal(typeof note.at, 'string', `${where}: noteTexts[].at must be a string, got ${typeof note.at}`);
  }
  assert.equal(typeof task.createdAt, 'string', `${where}: createdAt must be a string`);
  assert.equal(typeof task.updatedAt, 'string', `${where}: updatedAt must be a string`);
  if (task.last !== undefined) {
    assert.equal(typeof task.last.at, 'string', `${where}: last.at must be a string`);
  }
}

test('create → update(status) → update(assignee) → get all round-trip without an output error', async () => {
  const { chiefTask, exec } = makeHost();

  const created = await chiefTask.execute(
    { action: 'create', title: '台账往返', note: '第一条', acceptance: ['证据齐全'] },
    exec,
  );
  assertStringTimestamps(created.task, 'create');
  const taskId = created.task.taskId;

  const byStatus = await chiefTask.execute({ action: 'update', task_id: taskId, status: 'in_progress', note: '开会' }, exec);
  assertStringTimestamps(byStatus.task, 'update(status)');
  assert.equal(byStatus.task.status, 'in_progress');

  const byAssignee = await chiefTask.execute({ action: 'update', task_id: taskId, assignee: 's-dev' }, exec);
  assertStringTimestamps(byAssignee.task, 'update(assignee)');
  assert.equal(byAssignee.task.assignee, 's-dev');

  const read = await chiefTask.execute({ action: 'get', task_id: taskId }, exec);
  assertStringTimestamps(read.task, 'get');
  assert.equal(read.task.noteTexts.length, 2, 'both notes survive the round-trip');
  assert.ok(read.task.noteTexts.every((note) => typeof note.at === 'string'));
});
