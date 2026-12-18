// 1.6.1: `mps_set_info` — the ONE writer of a roster row (leader + description).
//
// Why this exists: `agent-roster.json` is only the Host's snapshot of an
// in-memory table. A hand edit survives until the next save and is then
// overwritten wholesale (measured 2026-11-30: four descriptions typed into the
// file were gone two minutes later). So every write goes through the plugin,
// and `mps_whoami` became read-only so there is exactly one write path.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CHIEF = 's-chief';
const MAID = 's-maid';
const DEV = 's-dev';
const SUB = 's-sub';
const CLERK = 's-clerk';

function makeHost() {
  const state = { rows: [], archived: [] };
  const row = (id, preset, extra = {}) => ({
    sessionId: id,
    title: id,
    cwd: 'C:\\' + id,
    projections: { values: { agentPreset: preset, title: id } },
    ...extra,
  });
  state.rows = [
    row(CHIEF, 'chief'),
    row(MAID, 'maid'),
    row(DEV, 'dev'),
    row(CLERK, 'clerk'),
    row(SUB, 'dev', { cwd: '', header: { delegationDepth: 1, parentSession: DEV } }),
  ];
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    sessionController: {
      async list() {
        return { items: state.rows };
      },
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, inbox: { nextTurn: [], nextStep: [] } } };
      },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      if (name === 'workspaceRegistry') return { archivedSessionIds: state.archived };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, name, preset, createdBy, description] of [
    [CHIEF, 'chief', 'wisteria', '', 'the coordinator'],
    [MAID, 'maid', 'orchid', CHIEF, 'the secretary'],
    [DEV, 'dev-a', 'prunus', CHIEF, ''],
    [CLERK, 'clerk-a', 'begonia', CHIEF, ''],
    [SUB, 'sub', 'prunus', DEV, ''],
  ]) {
    core.roster.upsert({ sessionId: id, title: name, preset, state: 'active', createdBy, description });
  }
  registerTools(ctx, core);
  const tool = (name) => regs.find((entry) => entry.name === name)?.definition;
  const ctxFor = (name) => regs.find((entry) => entry.name === name);
  return { core, regs, tool, ctxFor };
}

const execFor = (id, preset) => ({
  agent: {
    id,
    session: { header: { agentPreset: preset, cwd: 'C:\\' }, snapshotEvents: () => [] },
  },
});

test('3.34.1: every preset gets mps_set_info, and the preset list no longer gates it', async () => {
  const { ctxFor } = makeHost();
  const entry = ctxFor('mps_set_info');
  assert.ok(entry, 'mps_set_info must be registered');
  for (const preset of ['wisteria', 'mutabilis', 'orchid', 'hydrangea', 'begonia', 'prunus', 'chief', 'dev', 'clerk', 'temp', 'standard', undefined]) {
    assert.equal(entry.when({ agent: { id: DEV, session: { header: { agentPreset: preset } } } }), true, String(preset));
  }
});

test('3.34.7: every seat can really execute it — the 六官-only caller gate is gone', async () => {
  // The gate this case used to pin listed the six 六官 and refused every other
  // seat at execute time. 3.34.7 removed those presets and emptied the list, and
  // an empty list means "not gated by preset", so the rehearsal passes anywhere.
  for (const preset of ['standard', 'temp', 'dev', 'clerk', 'wisteria', 'prunus', undefined]) {
    const { core, tool } = makeHost();
    const value = await tool('mps_set_info').execute(
      { sessionId: DEV, leader: CHIEF, dry_run: true },
      execFor(DEV, preset),
    );
    assert.notEqual(value.code, 'E_SETINFO_CALLER_NOT_ALLOWED', `${String(preset)} must pass the caller check`);
    assert.equal(value.dryRun, true, String(preset));
    assert.equal(core.roster.entries.get(DEV).createdBy, CHIEF, `${String(preset)}: a dry run writes nothing`);
  }
  // A real write goes through as well, not just the rehearsal: a `temp` seat used
  // to be refused outright, and a refusal would leave the description empty.
  const { core, tool } = makeHost();
  const written = await tool('mps_set_info').execute(
    { sessionId: DEV, description: 'temp 席也能改', dry_run: false },
    execFor(CLERK, 'temp'),
  );
  assert.equal(written.ok, true, `${written.code}: ${written.note}`);
  assert.deepEqual(written.changed, ['description']);
  assert.equal(core.roster.entries.get(DEV).description, 'temp 席也能改');
});

test('the old name is gone — there is no mps_set_leader any more', async () => {
  const { tool } = makeHost();
  assert.equal(tool('mps_set_leader'), undefined);
  assert.ok(tool('mps_set_info'));
});

test('a description written for ANOTHER Session lands there and not on the caller', async () => {
  const { core, tool } = makeHost();
  const value = await tool('mps_set_info').execute(
    { sessionId: DEV, description: '负责 meru-preset 插件的维护', dry_run: false },
    execFor(CHIEF, 'wisteria'),
  );
  assert.equal(value.ok, true, value.note);
  assert.equal(value.sessionId, DEV);
  assert.deepEqual(value.changed, ['description']);
  // 3.6.3: the receipt carries the disk answer. This host runs with
  // `persist: false`, so the honest answer is `false` — the `true` path (a real
  // write that reads back) is covered in persist-boolean.test.mjs.
  assert.equal(value.persisted, false, 'persisted is a real boolean, not a guess');
  assert.equal(core.roster.entries.get(DEV).description, '负责 meru-preset 插件的维护');
  assert.equal(core.roster.entries.get(CHIEF).description, 'the coordinator', 'the caller row must not move');
  // and the row reads back through the same path mps_list / mps_whoami use
  const list = await tool('mps_list').execute({}, execFor(CHIEF, 'wisteria'));
  const dev = list.entries.find((entry) => entry.sessionId === DEV);
  assert.equal(dev.description, '负责 meru-preset 插件的维护');
});

test('leader only, description only and both in one call all work', async () => {
  const { core, tool } = makeHost();
  const leaderOnly = await tool('mps_set_info').execute({ sessionId: DEV, leader: MAID, dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(leaderOnly.ok, true, leaderOnly.note);
  assert.deepEqual(leaderOnly.changed, ['leader']);
  assert.equal(leaderOnly.leader, MAID, leaderOnly.note);
  assert.equal(core.roster.entries.get(DEV).createdBy, MAID);

  const both = await tool('mps_set_info').execute(
    { sessionId: DEV, leader: CHIEF, description: 'dev 席', dry_run: false },
    execFor(CHIEF, 'wisteria'),
  );
  assert.equal(both.ok, true, both.note);
  assert.deepEqual(both.changed.sort(), ['description', 'leader']);
  assert.equal(core.roster.entries.get(DEV).createdBy, CHIEF);
  assert.equal(core.roster.entries.get(DEV).description, 'dev 席');
});

test('no field at all is refused as empty', async () => {
  const { tool } = makeHost();
  const value = await tool('mps_set_info').execute({ sessionId: DEV, dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(value.ok, false);
  assert.equal(value.code, 'E_SETINFO_EMPTY');
});

test('an empty string clears the description', async () => {
  const { core, tool } = makeHost();
  const value = await tool('mps_set_info').execute({ sessionId: MAID, description: '', dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(value.ok, true, value.note);
  assert.equal(value.description, '');
  assert.equal(core.roster.entries.get(MAID).description, '');
  assert.deepEqual(value.changed, ['description']);
});

test('an over-long description is refused and nothing is written', async () => {
  const { core, tool } = makeHost();
  const value = await tool('mps_set_info').execute(
    { sessionId: DEV, description: 'x'.repeat(201), dry_run: false },
    execFor(CHIEF, 'wisteria'),
  );
  assert.equal(value.ok, false);
  assert.equal(value.code, 'E_SETINFO_DESCRIPTION');
  assert.equal(core.roster.entries.get(DEV).description, '');
});

test('3.34.7: a temp session sees the tool and can execute it — both halves of the gate agree', async () => {
  // Before 3.34.7 this case pinned the opposite: advertised, then refused at
  // execute time. With the preset list empty there is no seat to refuse, so the
  // thing worth pinning is that the two halves still agree — no preset list can
  // advertise a tool and then reject the same caller.
  const { core, tool, ctxFor } = makeHost();
  assert.equal(ctxFor('mps_set_info').when({ agent: { id: CLERK, session: { header: { agentPreset: 'temp' } } } }), true);
  const value = await tool('mps_set_info').execute({ sessionId: DEV, description: 'allowed', dry_run: false }, execFor(CLERK, 'temp'));
  assert.equal(value.ok, true, `${value.code}: ${value.note}`);
  assert.equal(core.roster.entries.get(DEV).description, 'allowed');
});

test('leader edits reuse core.setLeader: self-lead, loop and unknown target are refused', async () => {
  const { core, tool } = makeHost();
  const self = await tool('mps_set_info').execute({ sessionId: DEV, leader: DEV, dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(self.ok, false);
  assert.equal(self.code, 'E_SETINFO_REFUSED');
  assert.match(self.note, /cannot lead itself/u);

  // `sub` reports to `dev`; making `dev` report to `sub` closes the loop.
  const loop = await tool('mps_set_info').execute({ sessionId: DEV, leader: SUB, dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(loop.ok, false);
  assert.match(loop.note, /close a loop/u);

  const unknown = await tool('mps_set_info').execute({ sessionId: DEV, leader: 'nobody-at-all', dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(unknown.ok, false);
  assert.match(unknown.note, /找|no|candidate|not found/iu);

  assert.equal(core.roster.entries.get(DEV).createdBy, CHIEF, 'no refusal may write');
});

test('dry run rehearses the real refusals and writes nothing', async () => {
  const { core, tool } = makeHost();
  const selfDry = await tool('mps_set_info').execute({ sessionId: DEV, leader: DEV, dry_run: true }, execFor(CHIEF, 'wisteria'));
  assert.equal(selfDry.ok, false, 'a dry run must still refuse self-lead');
  assert.equal(selfDry.dryRun, true);

  const ok = await tool('mps_set_info').execute({ sessionId: DEV, leader: MAID, description: 'x', dry_run: true }, execFor(CHIEF, 'wisteria'));
  assert.equal(ok.ok, true, ok.note);
  assert.deepEqual(ok.changed, []);
  assert.match(ok.note, /dry run|未写入/u);
  assert.equal(core.roster.entries.get(DEV).createdBy, CHIEF);
  assert.equal(core.roster.entries.get(DEV).description, '');
});

// 1.8.0: the reply must describe the row that is actually on disk. A write
// into `agent-roster.json` can be lost to the Host's next wholesale save, so a
// leader write re-reads the row and refuses to claim a change that did not land.
test('a leader write that does not survive the read-back is reported, not claimed', async () => {
  const { core, tool } = makeHost();
  const real = core.listSessions.bind(core);
  let calls = 0;
  core.listSessions = async (options) => {
    const result = await real(options);
    calls += 1;
    if (calls === 1) return result; // resolving the target before the write
    return {
      ...result,
      entries: result.entries.map((entry) => (
        entry.sessionId === DEV ? { ...entry, leader: '' } : entry
      )),
    };
  };
  const value = await tool('mps_set_info').execute({ sessionId: DEV, leader: MAID, dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(value.ok, false, 'a lost write must not be reported as done');
  assert.equal(value.code, 'E_SETINFO_NOT_SAVED');
  assert.match(value.note, /回读|落盘/u);
});

test('an unknown Session is reported with candidates, not guessed', async () => {
  const { tool } = makeHost();
  const value = await tool('mps_set_info').execute({ sessionId: 'no-such-session', description: 'x', dry_run: false }, execFor(CHIEF, 'wisteria'));
  assert.equal(value.ok, false);
  assert.ok(['E_SETINFO_UNKNOWN_SESSION', 'E_SETINFO_ARGS'].includes(value.code), value.code);
});


// ---------------------------------------------------------------------------
// 3.27.0: `mps_rename` is deleted; renaming is the `name` field of this tool.
// These three cases are the old rename contract, moved rather than dropped:
// a live rename through the Host title service, a cold Session refused without
// being woken, and a missing service answered instead of thrown.
// ---------------------------------------------------------------------------

/** A host whose `sessions` and `sessionTitle` services can be stubbed per test. */
function makeTitleHost({ live = [], titles }) {
  const state = { rows: [], archived: [] };
  const row = (id, preset) => ({
    sessionId: id,
    title: id,
    cwd: 'C:\\' + id,
    projections: { values: { agentPreset: preset, title: id } },
  });
  state.rows = [row(CHIEF, 'chief'), row(DEV, 'dev')];
  const regs = [];
  const liveIds = new Set(live);
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    sessionController: {
      async list() { return { items: state.rows }; },
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, inbox: { nextTurn: [], nextStep: [] } } };
      },
    },
    get(name) {
      if (name === 'sessions') {
        return { get: (id) => (liveIds.has(id) ? { id, session: { header: {} } } : undefined), list: () => [] };
      }
      if (name === 'workspaceRegistry') return { archivedSessionIds: state.archived };
      if (name === 'sessionTitle') return titles;
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, name, preset, createdBy] of [
    [CHIEF, 'chief', 'wisteria', ''],
    [DEV, 'dev-a', 'prunus', CHIEF],
  ]) {
    core.roster.upsert({ sessionId: id, title: name, preset, state: 'active', createdBy, description: '' });
  }
  registerTools(ctx, core);
  const tool = (name) => regs.find((entry) => entry.name === name)?.definition;
  return { core, tool };
}

test('3.27.0: `name` renames a live Session through the title service and reads it back', async () => {
  const seen = { title: 'dev-a' };
  const { core, tool } = makeTitleHost({
    live: [DEV],
    titles: {
      get: () => ({ title: seen.title }),
      rename: async (_session, next) => {
        seen.title = next;
        return { title: next, eventSeq: 7, source: { kind: 'user' } };
      },
    },
  });
  const value = await tool('mps_set_info').execute(
    { sessionId: DEV, name: '改名后的甲', dry_run: false },
    execFor(CHIEF, 'wisteria'),
  );
  assert.equal(value.ok, true, value.note);
  assert.equal(value.previousTitle, 's-dev', 'the receipt echoes the title it replaced');
  assert.equal(value.title, '改名后的甲');
  assert.ok(value.changed.includes('name'), value.changed.join(','));
  assert.equal(seen.title, '改名后的甲', 'the rename went through the service, not the ledger');
  assert.equal(value.changed.includes('name'), true);
});

test('3.27.0: a cold Session is refused by name, never woken', async () => {
  const { core, tool } = makeTitleHost({
    live: [],
    titles: { get: () => ({ title: 'dev-a' }), rename: async () => { throw new Error('must not be called'); } },
  });
  const value = await tool('mps_set_info').execute(
    { sessionId: DEV, name: '改名后的甲', dry_run: false },
    execFor(CHIEF, 'wisteria'),
  );
  assert.equal(value.ok, false);
  assert.equal(value.code, 'E_SETINFO_NOT_LIVE');
  assert.equal(core.roster.entries.get(DEV).title, undefined, 'the roster never stores a title, so nothing was written');
});

test('3.27.0: a missing title service is a refusal, not a crash', async () => {
  const { tool } = makeTitleHost({ live: [DEV], titles: undefined });
  const value = await tool('mps_set_info').execute(
    { sessionId: DEV, name: '改名后的甲', dry_run: false },
    execFor(CHIEF, 'wisteria'),
  );
  assert.equal(value.ok, false);
  assert.equal(value.code, 'E_SETINFO_REFUSED');
  assert.match(value.note, /改名失败/u);
});
