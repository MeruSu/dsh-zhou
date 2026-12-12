// 1.4.1: a Session has exactly one name — its title — and one authority for it.
//
// The roster carries no identity fields at all (`name` retired in 1.4.0, `title`
// in 1.4.1, both dropped by one migration). Every name a tool prints or accepts
// is read live: the Host's Session row for the listing, and the projection cache
// (`storages/session_projcache/sessions/<id>.json` -> record.rows.title.val) for
// everything built outside the listing path.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { RosterLedger } from '../../lib/chief/roster.js';
import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

// Never let a test write the real DSH_HOME.
const restoreHome = isolateDshHome();

const LEAD = 'session-lead';
const START = Date.UTC(2026, 10, 30, 3, 0, 0);

/** Write the projection-cache row that carries a Session's title. */
function writeProjcache(sessionId, title) {
  const home = process.env.DSH_HOME;
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ record: { rows: { title: { val: title } } } }));
}

/** Drop the projection cache for one Session, simulating a Host that never wrote it. */
function dropProjcache(sessionId) {
  const home = process.env.DSH_HOME;
  fs.rmSync(path.join(home, 'storages', 'session_projcache', 'sessions', sessionId + '.json'), { force: true });
}

const row = (sessionId, title, preset = 'dev') => ({
  sessionId,
  title,
  projections: { values: { title, agentPreset: preset } },
  cwd: 'C:/Meru/WorkSpace/Seek/Plugins',
  running: false,
  updatedAt: START,
});

function makeHost({ sessions = [], persist = false, log = [] } = {}) {
  const rows = sessions;
  const ctx = {
    sessionController: {
      async list() {
        return { items: rows };
      },
      async create({ sessionId }) {
        return { sessionId, projections: { values: { title: '' } }, running: false, updatedAt: START };
      },
      async prompt() {
        return { ok: true };
      },
      async resolveAgent() {
        return { error: 'not-implemented' };
      },
    },
    tools: {
      register(definition, options) {
        registered.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    logger: { info: (line) => log.push(line), warn: () => {} },
  };
  const registered = [];
  ctx.get = (name) => {
    if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
    if (name === 'sessionTitle') return { get: () => ({ title: '' }), rename: async (_live, next) => ({ title: next }) };
    if (name === 'sessions') return { get: (id) => rows.find((entry) => entry.sessionId === id), list: () => rows };
    return undefined;
  };
  const core = createChiefCore({
    ctx,
    config: { audit: false, taskCards: false, taskTimeouts: false, taskReceipts: false, allowSpawn: false, sendWaitSeconds: 0 },
    logger: ctx.logger,
    persist,
    clock: () => START,
  });
  core.attach(ctx);
  registerTools(ctx, core);
  const delivered = [];
  core.deliver = async (input) => {
    delivered.push(input);
    return { delivered: true, sessionId: input.target.sessionId, messageId: 'm1', threadId: 't1' };
  };
  return { core, ctx, registered, delivered, rows, tool: (name) => registered.find((entry) => entry.name === name)?.definition };
}

const execFor = (id, preset = 'dev') => ({ agent: { id, session: { header: { agentPreset: preset, cwd: 'C:/x' } } } });

test('the one migration drops both identity fields and says what it removed', () => {
  const ledger = new RosterLedger({ clock: () => START });
  ledger.restore({
    entries: [
      { name: '旧名字', sessionId: 's1', preset: 'dev', state: 'active' },
      { title: '旧标题', sessionId: 's2', preset: 'maid', state: 'active' },
      { name: '都有', title: '都有', sessionId: 's3', preset: 'dev', state: 'active' },
    ],
  });
  assert.deepEqual(ledger.retireIdentity(), { name: 2, title: 2 });
  for (const id of ['s1', 's2', 's3']) {
    assert.equal('name' in ledger.get(id), false, 'name is gone');
    assert.equal('title' in ledger.get(id), false, 'title is gone too — the Session owns it');
  }
  assert.deepEqual(ledger.retireIdentity(), { name: 0, title: 0 }, 'the migration is idempotent');
  assert.equal(ledger.toJSON().identityRetiredVersion, 1);
});

test('a loaded 1.3.x roster keeps no identity in memory or on disk', async () => {
  const home = process.env.DSH_HOME;
  const file = path.join(home, 'storages', 'agent-roster.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    entries: [
      { name: '🐟 插件1', title: '🐟 插件 Preset', sessionId: 'session-core-774baf52ebf810c9a56c', preset: 'captain', state: 'active' },
      { name: '🐟 插件2', sessionId: 'session-core-35b13e40455e399d7598', preset: 'captain', state: 'active' },
    ],
  }));

  const log = [];
  const { core } = makeHost({ persist: true, log });
  writeProjcache('session-core-774baf52ebf810c9a56c', '🐟 插件 Preset');

  const listed = core.rosterList();
  assert.equal(listed.total, 2);
  assert.equal(listed.entries[0].name, '🐟 插件 Preset', 'the title comes from the projection cache');
  assert.equal(listed.entries[1].name, '', 'a Session with no cached title reports no name — never a guess');
  assert.ok(log.some((line) => /identity retired — removed name 2, title 1/u.test(line)), log.join(' | '));

  await core.persistNow();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const entry of saved.entries) {
    assert.equal('name' in entry, false, 'no name on disk');
    assert.equal('title' in entry, false, 'no title on disk');
  }
  assert.equal(saved.identityRetiredVersion, 1);
});

test('a rename reaches mps_list, mps_memo and mps_send without any rosterTouch', async () => {
  const { core, rows, tool, delivered } = makeHost({ sessions: [row('dev-1', '开发甲'), row('dev-2', '开发乙')] });
  writeProjcache('dev-1', '开发甲');
  writeProjcache('dev-2', '开发乙');
  await core.rosterTouch({ sessionId: 'dev-1', invoked: true, addedBy: LEAD });
  await core.rosterTouch({ sessionId: 'dev-2', invoked: true, addedBy: LEAD });

  // 3.27.0: `mps_rename` is gone; the same rename is the `name` field of mps_set_info.
  const setInfo = tool('mps_set_info');
  assert.ok(setInfo, 'mps_set_info must be registered');
  // The gate under test is the name, not visibility: 2.4.0 gives the chief no
  // see-everything tier, so the listing is read from the row's own Session.
  const exec = execFor(LEAD, 'chief');
  const renamed = await setInfo.execute({ sessionId: 'dev-1', name: '改名后的甲', dry_run: false }, execFor(LEAD, 'prunus'));
  assert.equal(renamed.ok, true, renamed.note);

  // The Host writes the new title in both places it owns; the roster is untouched.
  rows[0].projections.values.title = '改名后的甲';
  rows[0].title = '改名后的甲';
  writeProjcache('dev-1', '改名后的甲');

  const list = await tool('mps_list').execute({}, execFor('dev-1'));
  const nameOfDev1 = list.entries.find((entry) => entry.sessionId === 'dev-1').name;
  assert.equal(nameOfDev1, '改名后的甲', 'mps_list shows the new title');

  const memo = await tool('mps_memo').execute({}, execFor('dev-1'));
  assert.match(memo.header, /name:\s+改名后的甲/u, 'the mps_memo header shows the new title');

  const sent = await tool('mps_send').execute({ to: '改名后的甲', message: '在吗' }, exec);
  assert.equal(sent.delivered, true);
  assert.equal(delivered.at(-1).target.sessionId, 'dev-1', 'the new title addresses the Session');

  // The task view is built outside the listing path: its assignee name comes
  // from #knownTitle(), which reads the projection cache and nothing else.
  const task = await tool('mps_task').execute({ action: 'create', title: '改名不断链', assignee: 'dev-1' }, exec);
  const taskId = task.task.taskId;
  const readBack = await tool('mps_task').execute({ action: 'get', task_id: taskId }, exec);
  assert.equal(readBack.task.assigneeName, '改名后的甲', 'the task view joins the live title');

  assert.equal('name' in core.roster.get('dev-1'), false, 'the roster still holds no name');
  assert.equal('title' in core.roster.get('dev-1'), false, 'and no title');
});

test('a missing projection cache shows (未命名 xxxxxxxx) instead of failing', async () => {
  const { core, tool } = makeHost({ sessions: [row('dev-9', ''), row('dev-1', '开发甲')] });
  writeProjcache('dev-1', '开发甲');
  dropProjcache('dev-9');
  await core.rosterTouch({ sessionId: 'dev-9', invoked: true, addedBy: LEAD });

  const list = await tool('mps_list').execute({}, execFor('dev-9'));
  const unnamed = list.entries.find((entry) => entry.sessionId === 'dev-9');
  assert.equal(unnamed.name, '(未命名 dev-9)', 'the fallback names the Session without inventing one');

  const roster = core.rosterList();
  const rosterRow = roster.entries.find((entry) => entry.sessionId === 'dev-9');
  assert.equal(rosterRow.name, '', 'the roster reports no name rather than a guess');
});

test.after(() => {
  if (typeof restoreHome === 'function') restoreHome();
});
