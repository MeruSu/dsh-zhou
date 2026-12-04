import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createChiefCore } from '../lib/chief/core.js';
import { registerTools } from '../lib/chief/tools.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const ROOT = 's-root';
const DEV = 's-dev';

const RETIRED = ['chief_list', 'ask_chief', 'ask_maid'];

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
    config: { persistState: false, mainBrainId: ROOT },
    logger: ctx.logger,
    clock: () => state.clock,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, name, preset] of [[ROOT, 'root', 'chief'], [DEV, 'worker', 'dev']]) {
    // A delegated Session carries the author that opened it; the tree reads that, not the row.
    // The root has no author: a `createdBy` naming itself is corruption (2.3.0), not a root.
    core.roster.upsert({ sessionId: id, title: name, preset, state: 'active', createdBy: id === ROOT ? '' : ROOT });
  }
  registerTools(ctx, core);
  return { core, state, regs };
}

const activation = (preset) => ({ agent: { id: 'caller', session: { header: { agentPreset: preset } } } });

function visibleNames(regs, preset) {
  return regs
    .filter((entry) => (typeof entry.when === 'function' ? entry.when(activation(preset)) : true))
    .map((entry) => entry.name);
}

test('the three retired names are not registered at all', () => {
  const { regs } = makeHost();
  const names = regs.map((entry) => entry.name);
  for (const retired of RETIRED) {
    assert.equal(names.includes(retired), false, `${retired} must not be registered`);
  }
  assert.ok(names.includes('mps_list'));
  assert.ok(names.includes('mps_send'));
});

test('the retired names survive nowhere in the shipped source', () => {
  // Scope: everything a model or the Host reads — tool descriptions, prompts,
  // locale, patch manifests. CHANGELOG.md is deliberately excluded: it is the
  // migration record and must be able to say which names were removed.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.join(here, '..');
  const files = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        if (name !== 'test' && name !== 'node_modules' && name !== 'dist') walk(full);
      } else if (/\.(js|json|yml)$/u.test(name)) {
        files.push(full);
      }
    }
  };
  walk(root);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const retired of RETIRED) {
      assert.equal(text.includes(retired), false, `${path.relative(root, file)} still names ${retired}`);
    }
  }
});

test('mps_list and mps_send are visible to every preset', () => {
  const { regs } = makeHost();
  for (const preset of ['chief', 'maid', 'dev', 'clerk', 'scholar', 'temp', 'captain', 'standard']) {
    const names = visibleNames(regs, preset);
    assert.ok(names.includes('mps_list'), `${preset} sees mps_list`);
    assert.ok(names.includes('mps_send'), `${preset} sees mps_send`);
  }
});

test('mps_send reaches any resolvable Session and refuses only itself', async () => {
  const { core, regs, state } = makeHost();
  const send = regs.find((entry) => entry.name === 'mps_send').definition;

  const listed = await core.listSessions({});
  const devRow = listed.entries.find((row) => row.sessionId === DEV);

  const result = await send.execute(
    { message: 'status?', to: ROOT },
    { agent: { id: DEV, session: { header: { agentPreset: 'dev' } } } },
  );

  assert.equal(result.delivered, true);
  assert.equal(result.sessionId, ROOT);
  assert.equal(devRow.leader, ROOT);
  assert.equal(state.delivered.length, 1);

  // Addressed at itself: the tool reports, the delivery layer refuses with a stable
  // code instead of the old "upward only" prose (2026-11-30).
  await assert.rejects(
    () => send.execute({ message: 'hey', to: DEV }, { agent: { id: DEV, session: { header: { agentPreset: 'dev' } } } }),
    /self_send_disabled/u,
  );
});

test('a missing message fails once, in the core', async () => {
  const { regs } = makeHost();
  const send = regs.find((entry) => entry.name === 'mps_send').definition;
  // `{}` never reaches the core: the declared schema already requires `message`.
  await assert.rejects(
    () => send.execute({}, { agent: { id: DEV, session: { header: { agentPreset: 'dev' } } } }),
    /missing required property "message"/u,
  );
  // An empty body does reach the core, which owns the stable refusal.
  await assert.rejects(
    () => send.execute({ to: ROOT, message: '   ' }, { agent: { id: DEV, session: { header: { agentPreset: 'dev' } } } }),
    /needs a non-empty message/u,
  );
});

test('a chief reporting with no leader gets a refusal it can read', async () => {
  const { regs } = makeHost();
  const send = regs.find((entry) => entry.name === 'mps_send').definition;
  const result = await send.execute(
    { message: '自己给自己' },
    { agent: { id: ROOT, session: { header: { agentPreset: 'chief' } } } },
  );
  assert.equal(result.delivered, false);
  assert.equal(result.code, 'leaderless_self');
  assert.match(result.note, /没有上级可报/u);
  // The declared schema must accept the refusal shape, extra forbidden properties included.
  const shaped = Object.keys(result).sort();
  const declared = Object.keys(send.output.schema.properties).sort();
  for (const key of shaped) assert.ok(declared.includes(key), `undeclared output key: ${key}`);
});
