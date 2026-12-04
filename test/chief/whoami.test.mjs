// 1.6.1: `mps_whoami` is read-only — read your own roster row, never write it.
//
// Writes moved to `mps_set_info` so the roster has exactly one writer. These
// tests call the registered definition, not a private helper, because a
// helper-level test is exactly what let the 1.2.0 `MACHINE_FIELD_KEYS` bug ship.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const CHIEF = 's-chief';
const DEV = 's-dev';
const SUB = 's-sub';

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
    row(DEV, 'dev'),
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
    [CHIEF, 'chief', 'chief', '', 'the coordinator'],
    [DEV, 'dev-a', 'dev', CHIEF, ''],
    [SUB, 'sub', 'dev', DEV, ''],
  ]) {
    core.roster.upsert({ sessionId: id, title: name, preset, state: 'active', createdBy, description });
  }
  registerTools(ctx, core);
  const tool = (name) => regs.find((entry) => entry.name === name)?.definition;
  return { core, regs, tool };
}

const execFor = (id, preset) => ({
  agent: {
    id,
    session: { header: { agentPreset: preset, cwd: 'C:\\' }, snapshotEvents: () => [] },
  },
});

const REQUIRED = ['ok', 'sessionId', 'name', 'preset', 'leader', 'level', 'description', 'origin', 'parent', 'subs', 'editable', 'note'];

test('no arguments reads the caller\'s own row back with every declared key', async () => {
  const { tool } = makeHost();
  const whoami = tool('mps_whoami');
  assert.ok(whoami, 'mps_whoami must be registered');
  const value = await whoami.execute({}, execFor(CHIEF, 'chief'));
  assert.equal(value.ok, true);
  for (const key of REQUIRED) assert.equal(key in value, true, `missing ${key}`);
  assert.equal(value.sessionId, CHIEF);
  assert.equal(value.name, CHIEF, 'name is the Session title');
  assert.equal(value.preset, 'chief');
  assert.equal(value.level, 0, 'the main brain reads 0 by identity');
  assert.equal(value.leader, '');
  assert.equal(value.description, 'the coordinator');
  assert.deepEqual(value.editable, ['description', 'leader']);
  // …and the reply is a schema-shaped object, not a stray extra key.
  const schemaKeys = Object.keys(whoami.output.schema.properties);
  for (const key of Object.keys(value)) assert.ok(schemaKeys.includes(key), `undeclared key ${key}`);
});

test('it declares no parameter at all — there is nothing to write with', async () => {
  const { tool } = makeHost();
  const whoami = tool('mps_whoami');
  assert.deepEqual(Object.keys(whoami.parameters.properties), []);
  assert.deepEqual(whoami.parameters.required ?? [], []);
  assert.equal(whoami.parameters.additionalProperties, false);
  const value = await whoami.execute({}, execFor(DEV, 'dev'));
  assert.match(value.note, /mps_set_info/u, 'the reply must point at the only writer');
});

test('the rendered reply is one field per line, sessionId first', async () => {
  const { tool } = makeHost();
  const whoami = tool('mps_whoami');
  const args = {};
  const value = await whoami.execute(args, execFor(CHIEF, 'chief'));
  const text = whoami.output.render(args, value).map((block) => block.text).join('\n');
  const lines = text.split('\n');
  assert.equal(lines[0], `sessionId:   ${CHIEF}`, 'line 1 is the caller’s own sessionId');
  for (const key of ['name', 'preset', 'leader', 'level', 'description', 'origin', 'parent', 'subs', 'editable']) {
    assert.ok(lines.some((line) => line.startsWith(`${key}:`)), `missing rendered line ${key}`);
  }
  assert.match(text, /^level:\s+0$/mu);
});

test('every preset can read its own row', async () => {
  const { regs } = makeHost();
  const entry = regs.find((e) => e.name === 'mps_whoami');
  for (const preset of ['chief', 'maid', 'captain', 'dev', 'clerk', 'temp', 'standard', 'cordis', 'modeling', 'scholar']) {
    assert.equal(entry.when({ agent: { id: DEV, session: { header: { agentPreset: preset } } } }), true, preset);
  }
});

test('reading does not touch the roster', async () => {
  const { core, tool } = makeHost();
  const before = JSON.stringify([...core.roster.entries.entries()]);
  await tool('mps_whoami').execute({}, execFor(DEV, 'dev'));
  assert.equal(JSON.stringify([...core.roster.entries.entries()]), before);
});

test('a caller with no sessionId is refused with a readable code', async () => {
  const { tool } = makeHost();
  const value = await tool('mps_whoami').execute({}, { agent: { id: '', session: { header: {} } } });
  assert.equal(value.ok, false);
  assert.equal(value.code, 'E_WHOAMI_NO_SESSION');
});

test('a caller with no roster row is told which row is missing', async () => {
  const { tool } = makeHost();
  const value = await tool('mps_whoami').execute({}, execFor('s-nobody', 'dev'));
  assert.equal(value.ok, false);
  // Either the lookup itself fails or the row is absent — both must name the caller.
  assert.ok(['E_WHOAMI_LOOKUP', 'E_WHOAMI_ROW_MISSING'].includes(value.code), value.code);
  assert.match(value.note, /s-nobody|花名册/u);
});

test('reading one row costs one listing and zero running questions, even at 163 rows (3.20.2)', async () => {
  // Before 3.20.2 this call went through `listSessions`, which asked the Host
  // "is it running" for every row before slicing the page: 326 questions plus a
  // second listing when the reference was not a full id. A read-only tool must
  // not pay that.
  const state = { lists: 0, resolves: 0 };
  const items = [];
  for (let index = 0; index < 163; index += 1) {
    items.push({ sessionId: `s-${index}`, title: `t${index}`, cwd: 'C:\\w', projections: { values: { agentPreset: 'dev' } } });
  }
  items.push({ sessionId: CHIEF, title: 'chief', cwd: 'C:\\c', projections: { values: { agentPreset: 'chief' } } });
  const regs = [];
  const ctx = {
    tools: { register(definition) { regs.push({ name: definition.name, definition }); return () => {}; } },
    sessionController: {
      async list() { state.lists += 1; return { items }; },
      async resolveAgent(id) { state.resolves += 1; return { agent: { id } }; },
    },
    get(name) {
      if (name === 'sessions') return { get: () => ({ id: 'attached' }) };
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({ ctx, config: { persistState: false, mainBrainId: CHIEF }, logger: ctx.logger, clock: () => 1_700_000_000_000, persist: false });
  core.attach(ctx);
  core.roster.upsert({ sessionId: CHIEF, title: 'chief', preset: 'chief', state: 'active', createdBy: '', description: '' });
  registerTools(ctx, core);

  const value = await regs.find((entry) => entry.name === 'mps_whoami').definition.execute({}, execFor(CHIEF, 'chief'));
  assert.equal(value.ok, true);
  assert.equal(value.sessionId, CHIEF);
  assert.equal(state.lists, 1, 'one listing, no second resolveTarget pass');
  assert.equal(state.resolves, 0, 'a read must not ask whether anyone is running');
});

