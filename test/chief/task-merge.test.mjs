import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME.
isolateDshHome();

/**
 * 3.14.0 merged `mps_find`/`mps_read` into `mps_task` and gave it seven
 * actions. Two properties are easy to get wrong and are pinned here: the old
 * action names must land the *same card* as their new spellings (not merely
 * "both run"), and `where` must never invent a leader.
 */

const ROWS = [
  { sessionId: 's-wisteria', title: '主脑', preset: 'wisteria', createdBy: '' },
  { sessionId: 's-prunus', title: '开发', preset: 'prunus', createdBy: 's-wisteria' },
  { sessionId: 's-orchid', title: '写作', preset: 'orchid', createdBy: 's-wisteria' },
  { sessionId: 's-sub', title: '子会话', preset: 'temp', createdBy: 's-prunus' },
];

function makeHost({ events } = {}) {
  const ctx = {
    sessionController: {
      async list() {
        return { items: ROWS.map((row) => ({ sessionId: row.sessionId, title: row.title, agentPreset: row.preset, state: 'active', cwd: 'C:\\w' })) };
      },
      async resolveAgent() { return { error: 'not-implemented' }; },
      ...(events === undefined ? {} : { async inspect() { return { events }; } }),
    },
    get() { return undefined; },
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
  for (const row of ROWS) {
    core.roster.upsert({ sessionId: row.sessionId, title: row.title, preset: row.preset, state: 'active', createdBy: row.createdBy, description: '' });
  }
  const regs = [];
  registerTools({
    tools: { register(definition) { regs.push(definition); return () => {}; } },
    get() { return undefined; },
    logger: ctx.logger,
  }, core);
  const tool = (name) => regs.find((definition) => definition.name === name);
  const exec = (id = 's-wisteria') => ({ agent: { id, session: { header: { agentPreset: 'wisteria' } } }, signal: undefined });
  return { core, tool, exec };
}

/** Timestamps are the permitted difference; a different card id cannot be. */
const comparable = (task) => JSON.stringify({
  status: task.status,
  owner: task.owner ?? '',
  assignee: task.assignee ?? '',
  acceptance: task.acceptance ?? [],
  evidence: task.evidence ?? [],
  noteTexts: (task.noteTexts ?? []).map((note) => note.text),
});

test('claim and report(status:"in_progress") produce the same card', async () => {
  const { tool, exec } = makeHost();
  const open = (title) => tool('mps_task').execute({ action: 'open', title, acceptance: ['一致'] }, exec());

  const a = await open('别名等价 A');
  const claimed = await tool('mps_task').execute({ action: 'claim', task_id: a.task.taskId }, exec());

  const b = await open('别名等价 B');
  const reported = await tool('mps_task').execute({ action: 'report', task_id: b.task.taskId, status: 'in_progress' }, exec());

  assert.equal(comparable(reported.task), comparable(claimed.task));
});

test('an unknown action names all seven', async () => {
  const { tool, exec } = makeHost();
  await assert.rejects(
    () => tool('mps_task').execute({ action: 'frobnicate' }, exec()),
    (error) => {
      assert.match(String(error.message ?? error), /list|report|open|demand|group|drop|context/u);
      return true;
    },
  );
});

test('where returns the four blocks and never invents a leader', async () => {
  const { tool, exec } = makeHost();
  const atRoot = await tool('mps_task').execute({ action: 'list', where: true }, exec('s-wisteria'));
  assert.equal(atRoot.where.me.sessionId, 's-wisteria');
  assert.equal(atRoot.where.leader, null, 'a root has no leader, and none is invented');
  assert.deepEqual(atRoot.where.descendants.map((row) => row.sessionId).sort(), ['s-orchid', 's-prunus', 's-sub']);
  assert.deepEqual(atRoot.where.siblings, []);

  const atLeaf = await tool('mps_task').execute({ action: 'list', where: true }, exec('s-sub'));
  assert.equal(atLeaf.where.leader.sessionId, 's-prunus');
  assert.deepEqual(atLeaf.where.siblings, [], 'nobody else sits under s-prunus');
  const atPeer = await tool('mps_task').execute({ action: 'list', where: true }, exec('s-prunus'));
  assert.deepEqual(atPeer.where.siblings.map((row) => row.sessionId), ['s-orchid'], 'peers share a leader');
  assert.deepEqual(atLeaf.where.descendants, []);
});

test('demand hands the decision to someone else and names them', async () => {
  const { tool, exec } = makeHost();
  const created = await tool('mps_task').execute({ action: 'open', title: '要人批', acceptance: ['证据齐全'], assignee: 's-prunus' }, exec('s-wisteria'));
  const id = created.task.taskId;
  await tool('mps_task').execute({ action: 'report', task_id: id, status: 'in_progress', evidence: ['跑了 3 条'] }, exec('s-prunus'));

  const handed = await tool('mps_task').execute({ action: 'demand', task_id: id }, exec('s-prunus'));
  assert.equal(handed.task.status, 'ready');
  assert.equal(handed.awaitingApprovalBy, 's-wisteria', 'the owner decides, not the worker');
});

test('an owner cannot demand approval for its own card', async () => {
  const { tool, exec } = makeHost();
  const created = await tool('mps_task').execute({ action: 'open', title: '自己批自己' }, exec('s-wisteria'));
  await tool('mps_task').execute({ action: 'report', task_id: created.task.taskId, evidence: ['x'] }, exec('s-wisteria'));
  await assert.rejects(
    () => tool('mps_task').execute({ action: 'demand', task_id: created.task.taskId }, exec('s-wisteria')),
    (error) => {
      assert.match(String(error.message ?? error), /E_SELF_APPROVAL|yours/u);
      return true;
    },
  );
});

test('demand without evidence is refused', async () => {
  const { tool, exec } = makeHost();
  const created = await tool('mps_task').execute({ action: 'open', title: '没证据', assignee: 's-prunus' }, exec('s-wisteria'));
  await assert.rejects(
    () => tool('mps_task').execute({ action: 'demand', task_id: created.task.taskId }, exec('s-prunus')),
    (error) => {
      assert.match(String(error.message ?? error), /evidence/u);
      return true;
    },
  );
});

test('group hangs the cards under the seats that own them', async () => {
  const { tool, exec } = makeHost();
  const created = await tool('mps_task').execute({ action: 'open', title: '分组', assignee: 's-prunus' }, exec('s-wisteria'));
  const grouped = await tool('mps_task').execute({ action: 'group' }, exec('s-wisteria'));
  const seat = grouped.groups.find((group) => group.sessionId === 's-prunus');
  assert.ok(seat, 'the assignee gets its own group');
  assert.ok(seat.tasks.some((task) => task.taskId === created.task.taskId));
});

test('context reads around a message, and full:true attaches the call to its answer', async () => {
  const events = [
    { type: 'user/message', time: 1000, data: { id: 'm-1', content: [{ type: 'text', text: '第一问' }] } },
    { type: 'tool/call', time: 1001, data: { name: 'mps_list', arguments: {} } },
    { type: 'assistant/message', time: 1002, data: { message: { content: [{ type: 'text', text: '第一答' }] } } },
    { type: 'user/message', time: 1003, data: { id: 'm-2', content: [{ type: 'text', text: '第二问' }] } },
  ];
  const { core } = makeHost({ events });
  const sender = { id: 's-wisteria' };

  const plain = await core.task({ action: 'context', messageId: 'm-2', full: false, sender });
  assert.equal(plain.messages.length, 3);
  assert.equal(plain.messages.at(-1).text, '第二问', 'full:false leaves the text alone');

  const full = await core.task({ action: 'context', messageId: 'm-2', full: true, sender });
  assert.match(full.messages[1].text, /^〔调用〕→ mps_list\(\{\}\)\n第一答$/u);
});

test('find answers from the ledger: interrupted is empty, mentions needs a card', async () => {
  const { tool, exec } = makeHost();
  const find = tool('mps_find');

  const empty = await find.execute({ mode: 'interrupted' }, exec());
  assert.equal(empty.mode, 'interrupted');
  assert.deepEqual(empty.tasks, []);

  await assert.rejects(
    () => find.execute({ mode: 'mentions' }, exec()),
    (error) => {
      assert.match(String(error.message ?? error), /task/iu);
      return true;
    },
  );
});

