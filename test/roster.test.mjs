// Tests for the persistent agent roster (list_session rewrite).
//
// Covers the acceptance list: four lead-side entry points upsert, default-empty
// description, unique/substring addressing with candidate errors, archived
// exclusion, task assignee = id with a live name join, and a disk roundtrip.
// persist:false on every test except the explicit roundtrip, so no live DSH_HOME
// state is touched. No credentials, no network, no real profile edits.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RosterLedger } from '../lib/chief/roster.js';
import { createChiefCore } from '../lib/chief/core.js';
import { registerTools } from '../lib/chief/tools.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const LEAD = 'session-lead';
const START = Date.UTC(2026, 10, 27, 2, 0, 0);

/**
 * A fake Host with an enumerable Session list and no live prompt machinery.
 * `deliver` is stubbed by the tests that send; the core itself is real.
 */
function makeHost({ sessions = [], archived = [], persist = false } = {}) {
  let now = START;
  const createdSessions = [];
  const ctx = {
    sessionController: {
      async list() {
        return { items: [...sessions, ...createdSessions] };
      },
      async create({ sessionId }) {
        const created = { sessionId, projections: { values: { title: '' } }, running: false, updatedAt: now };
        createdSessions.push(created);
        return created;
      },
      async prompt() { return { ok: true }; },
      async resolveAgent() { return { error: 'not-implemented' }; },
    },
    get(name) {
      if (name === 'workspaceRegistry') return { archivedSessionIds: archived };
      if (name === 'sessionTitle') return titleService;
      return undefined;
    },
    tools: {
      register(definition, options) {
        registered.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    logger: { info() {}, warn() {} },
  };
  const registered = [];
  const seen = { title: '' };
  const titleService = {
    get: () => ({ title: seen.title }),
    rename: async (_live, next) => { seen.title = next; return { title: next, eventSeq: 1, source: { kind: 'user' } }; },
  };
  const live = new Map(sessions.map((row) => [row.sessionId, { id: row.sessionId }]));
  ctx.get = (name) => {
    if (name === 'workspaceRegistry') return { archivedSessionIds: archived };
    if (name === 'sessionTitle') return titleService;
    if (name === 'sessions') return { get: (id) => live.get(id), list: () => [...live.values()] };
    return undefined;
  };
  const core = createChiefCore({
    ctx,
    config: { audit: false, taskCards: false, taskTimeouts: false, taskReceipts: false, allowSpawn: true, sendWaitSeconds: 0 },
    logger: ctx.logger,
    persist,
    clock: () => now,
    idFactory: (() => { let n = 0; return () => `r${++n}`; })(),
  });
  const delivered = [];
  core.deliver = async (input) => {
    delivered.push(input);
    return { delivered: true, sessionId: input.target.sessionId, title: input.target.title ?? null, messageId: 'm1', threadId: 'th1' };
  };
  return { core, ctx, registered, delivered, seen, live, advance: (ms) => { now += ms; }, at: () => now };
}

/** Write the Host projection-cache row that carries a Session title. */
function writeProjcache(sessionId, title) {
  const home = process.env.DSH_HOME;
  if (typeof home !== 'string' || home === '') throw new Error('DSH_HOME must be isolated first');
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ record: { rows: { title: { val: title } } } }));
}

function sessionRow(sessionId, title, preset = 'dev', updatedAt = 5000) {
  return {
    sessionId,
    title,
    projections: { values: { title, agentPreset: { ver: 1, seq: 1, val: preset } } },
    cwd: 'C:/Meru/WorkSpace/Seek/Plugins',
    running: false,
    updatedAt,
  };
}

test('ledger: rows carry no name and no title — the Session title is the only name', () => {
  const ledger = new RosterLedger({ clock: () => START });
  const a = ledger.upsert({ sessionId: 's1', title: '插件 preset-2', preset: 'dev', addedBy: LEAD });
  assert.equal(a.description, '');
  assert.equal('name' in a, false, 'the roster stores no name of its own');
  assert.equal('title' in a, false, 'nor a title — the title lives in the Session');
  assert.equal(a.state, 'active');
  assert.equal(a.addedAt, START);

  // Two Sessions may share a title: titles are not unique, ids are.
  const b = ledger.upsert({ sessionId: 's2', title: '插件 preset-2', preset: 'dev' });
  assert.equal('name' in b, false);
  const c = ledger.upsert({ sessionId: 's3', title: '', preset: 'captain' });
  assert.equal('name' in c, false);

  ledger.archive('s2');
  assert.deepEqual(ledger.list().entries.map((row) => row.sessionId), ['s1', 's3']);
  assert.equal(ledger.list({ includeArchived: true }).total, 3);
  assert.equal(ledger.get('s1').sessionId, 's1');

  // A 1.3.x roster carries `name` and/or `title`; loading it counts and drops both.
  const legacy = new RosterLedger({ clock: () => START });
  legacy.restore({ entries: [
    { name: '旧名字', sessionId: 's1', preset: 'dev', state: 'active' },
    { title: '旧标题', sessionId: 's2', preset: 'dev', state: 'active' },
    { name: '都有', title: '都有', sessionId: 's3', preset: 'dev', state: 'active' },
  ] });
  assert.equal(legacy.get('s1').name, '旧名字');
  assert.deepEqual(legacy.retireIdentity(), { name: 2, title: 2 });
  for (const id of ['s1', 's2', 's3']) {
    assert.equal('name' in legacy.get(id), false);
    assert.equal('title' in legacy.get(id), false);
  }
  assert.deepEqual(legacy.retireIdentity(), { name: 0, title: 0 }, 'the migration runs once');
  assert.equal(legacy.toJSON().identityRetiredVersion, 1);
});

test('rosterTouch records preset/state/activity and never scrapes a description', async () => {
  const { core } = makeHost({ sessions: [sessionRow('dev-1', '开发甲'), sessionRow('dev-2', '开发乙', 'clerk')] });
  writeProjcache('dev-1', '开发甲');
  await core.rosterTouch({ sessionId: 'dev-1', invoked: true, addedBy: LEAD });
  const listed = core.rosterList();
  assert.equal(listed.total, 1);
  const row = listed.entries[0];
  assert.equal(row.name, '开发甲', 'the listing shows the Session title');
  assert.equal(row.sessionId, 'dev-1');
  assert.equal(row.preset, 'dev');
  assert.equal(row.domain, '');
  assert.equal(row.description, '');
  assert.equal(row.state, 'active');
  assert.equal(row.lastInvokedAt, new Date(START).toISOString());
  assert.equal(row.lastActivityAt, new Date(5000).toISOString());
  assert.equal(row.addedBy, LEAD);
});

test('send / task / rename each upsert the target automatically', async () => {
  const sessions = [
    sessionRow('dev-1', '开发甲'),
    sessionRow('dev-2', '开发乙'),
    sessionRow('dev-3', '开发丙'),
  ];
  const h = makeHost({ sessions });
  const { core, seen } = h;
  registerTools(core.ctx, core);
  const tool = (name) => h.registered.find((row) => row.name === name).definition;
  const exec = { agent: { id: LEAD } };

  const receipt = await tool('mps_send').execute({ to: 'dev-1', message: '开工' }, exec);
  assert.equal(receipt.delivered, true);
  assert.equal(h.delivered.at(-1).target.sessionId, 'dev-1');
  assert.ok(core.roster.has('dev-1'));

  await tool('mps_task').execute({ action: 'create', title: '写花名册', assignee: 'dev-2' }, exec);
  assert.equal(core.roster.get('dev-2').sessionId, 'dev-2');

  // The ask tier folded into mps_new; a task assigned to dev-3 covers the same
  // "the tool upserts the Session it names" contract.
  await tool('mps_task').execute({ action: 'create', title: '问一句', assignee: 'dev-3' }, exec);
  assert.equal(core.roster.get('dev-3').sessionId, 'dev-3');

  // 3.27.0: the rename lives on mps_set_info now (mps_rename is deleted).
  h.live.set('dev-1', { id: 'dev-1' });
  seen.title = '开发甲';
  const renamed = await tool('mps_set_info').execute(
    { sessionId: 'dev-1', name: '改名后的甲', dry_run: false },
    { agent: { id: LEAD, session: { header: { agentPreset: 'wisteria' } } } },
  );
  assert.equal(renamed.ok, true, renamed.note);
  writeProjcache('dev-1', '改名后的甲');
  assert.equal('title' in core.roster.get('dev-1'), false, 'the roster never stores the title');
  assert.equal(core.rosterList().entries.find((entry) => entry.sessionId === 'dev-1').name, '改名后的甲');

  assert.equal(core.rosterList().total, 3);
});

test('to accepts a unique title substring; ambiguous titles refuse to guess', async () => {
  const h = makeHost({ sessions: [sessionRow('dev-1', '插件 preset-2'), sessionRow('dev-2', '插件 preset-3')] });
  const { core } = h;
  await core.rosterTouch({ sessionId: 'dev-1', invoked: true, addedBy: LEAD });

  const targeted = await core.send({ to: 'preset-2', message: '短名可达', sender: { id: LEAD } });
  assert.equal(targeted.delivered, true);

  await core.rosterTouch({ sessionId: 'dev-2', invoked: true, addedBy: LEAD });
  await assert.rejects(
    () => core.send({ to: '插件', message: '歧义', sender: { id: LEAD } }),
    /matches 2 Sessions by title-contains/,
  );

  // A roster row the plug-in archived is not addressable even though its title is unique.
  core.roster.archive('dev-1');
  assert.equal(core.roster.get('dev-1').state, 'archived');
  assert.equal(h.delivered.length, 1);
  assert.equal(core.rosterList().shown, 1);
  assert.equal(core.rosterList().total, 2);
  assert.equal(core.rosterList({ includeArchived: true }).shown, 2);
});

test('task stores only the sessionId; display name joins the roster live after a rename', async () => {
  const h = makeHost({ sessions: [sessionRow('dev-1', '开发甲')] });
  const { core } = h;
  writeProjcache('dev-1', '开发甲');
  await core.rosterTouch({ sessionId: 'dev-1', invoked: true, addedBy: LEAD });
  const before = await core.task({ action: 'create', title: '改名不断链', assignee: 'dev-1', sender: { id: LEAD } });
  assert.equal(before.task.assignee, 'dev-1');
  assert.equal(before.task.assigneeName, '开发甲');
  assert.equal(core.taskLedger.get(before.task.taskId).assigneeName, undefined);

  // A rename is a title change (mps_rename touches the roster with the new title);
  // the task keeps the bare sessionId and joins whatever title the Session has now.
  writeProjcache('dev-1', '新名字');
  const after = await core.task({ action: 'get', taskId: before.task.taskId, sender: { id: LEAD } });
  assert.equal(after.task.assignee, 'dev-1');
  assert.equal(after.task.assigneeName, '新名字');
});

test('roster survives a restart: persistNow then a fresh core reads agent-roster.json', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-roster-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = temp;
  try {
    writeProjcache('dev-1', '开发甲');
    const first = makeHost({ sessions: [sessionRow('dev-1', '开发甲')], persist: true });
    await first.core.rosterTouch({ sessionId: 'dev-1', invoked: true, addedBy: LEAD });
    await first.core.persistNow();
    const file = path.join(temp, 'storages', 'agent-roster.json');
    assert.equal(fs.existsSync(file), true);

    const second = makeHost({ sessions: [sessionRow('dev-1', '开发甲')], persist: true });
    assert.equal(second.core.rosterList().total, 1);
    assert.equal(second.core.rosterList().entries[0].name, '开发甲');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('list_session mirrors every UI-visible Session, not just the roster', async () => {
  const h = makeHost({ sessions: [sessionRow('dev-1', '开发甲'), sessionRow('dev-2', '开发乙')] });
  await h.core.rosterTouch({ sessionId: 'dev-1', invoked: true, addedBy: LEAD });
  // 2.4.0: no preset sees the whole table, so the second row is made a child of
  // the first to put both inside one subtree.
  await h.core.rosterTouch({ sessionId: 'dev-2', invoked: true, addedBy: LEAD, createdBy: 'dev-1' });
  registerTools(h.core.ctx, h.core);
  const list = h.registered.find((row) => row.name === 'mps_list').definition;
  const result = await list.execute({}, { agent: { id: 'dev-1', session: { header: { agentPreset: 'dev' }, snapshotEvents: () => [] } } });
  assert.equal(result.total, 2);
  assert.equal(result.shown, 2);
  const names = result.entries.map((row) => row.name).sort();
  assert.ok(names.includes('开发甲'));
  assert.ok(names.includes('开发乙'));
  assert.equal(result.sessions, undefined);
  const rendered = list.output.render({}, result)[0].text;
  assert.match(rendered, /Sessions: 2 of 2 row\(s\) shown/);
  // The old alias is gone: exactly one registration answers the listing.
  assert.equal(h.registered.filter((row) => row.name === 'mps_list').length, 1);
});
