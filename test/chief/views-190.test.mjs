// 1.9.0: the small quality-of-life changes to the read-only views.
//
// Three behaviours a coordinator actually hits in a long day:
//   - `mps_list` with `full: true` prints one multi-line block per Session, so a
//     long cwd or description wraps instead of being clipped mid-string.
//   - `mps_read` says in words how much it cut, and `max_chars: 0` means "no
//     limit", so a short reply is never mistaken for the whole answer.
//   - `mps_task list` with `mine: true` lists only what this Session owns or is
//     assigned to.
//
// Each test fails if its feature is reverted — that is the point of writing them.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CHIEF = 's-chief';
const DEV = 's-dev';
const OTHER = 's-other';

function makeHost() {
  const rows = [
    { sessionId: CHIEF, title: 'Chief of everything', cwd: 'C:\\very\\deep\\path\\that\\would\\be\\clipped\\in\\one\\line\\chief', projections: { values: { agentPreset: 'chief' } } },
    { sessionId: DEV, title: DEV, cwd: 'C:\\dev', projections: { values: { agentPreset: 'dev' } } },
    { sessionId: OTHER, title: OTHER, cwd: 'C:\\other', projections: { values: { agentPreset: 'dev' } } },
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
        return { items: rows };
      },
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, inbox: { nextTurn: [], nextStep: [] } } };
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
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, preset, createdBy] of [[CHIEF, 'chief', ''], [DEV, 'dev', CHIEF], [OTHER, 'dev', CHIEF]]) {
    core.roster.upsert({ sessionId: id, title: id, preset, state: 'active', createdBy, description: '' });
  }
  registerTools(ctx, core);
  const tool = (name) => regs.find((entry) => entry.name === name)?.definition;
  return { core, tool };
}

const execFor = (id, preset) => ({
  agent: {
    id,
    session: { header: { agentPreset: preset, cwd: 'C:\\chief' }, snapshotEvents: () => [] },
  },
});

test('mps_list full prints one block per Session, cwd on its own line', async () => {
  const { tool } = makeHost();
  const definition = tool('mps_list');
  assert.ok(definition.parameters.properties.full, 'the full option must exist');
  const value = await definition.execute({ full: true }, execFor(CHIEF, 'chief'));
  const text = definition.output.render({ full: true }, value)[0].text;
  const longCwd = 'C:\\very\\deep\\path\\that\\would\\be\\clipped\\in\\one\\line\\chief';
  // The cwd is a whole line of its own, not embedded in a longer row string.
  assert.ok(text.includes(`    cwd: ${longCwd}`), 'the long cwd must be printed whole on its own line');
  assert.match(text, /\n▸ /, 'each Session starts its own block');
});

test('mps_list without full keeps the one-line layout', async () => {
  const { tool } = makeHost();
  const definition = tool('mps_list');
  const value = await definition.execute({}, execFor(CHIEF, 'chief'));
  const text = definition.output.render({}, value)[0].text;
  assert.doesNotMatch(text, /\n▸ /, 'no block layout unless asked');
  assert.match(text, /- .* @ C:\\dev/, 'the compact row still carries " @ cwd"');
});

test('mps_read says how much it cut, and points at max_chars=0', async () => {
  const { tool } = makeHost();
  const definition = tool('mps_read');
  const text = definition.output.render({}, {
    sessionId: 's-x',
    running: false,
    returned: 3,
    totalEvents: 40,
    truncated: true,
    chars: 8000,
    budget: 8000,
    messages: [{ role: 'user', at: new Date(1700000000000).toISOString(), viaBus: false, text: 'hi' }],
  })[0].text;
  assert.match(text, /Truncated to about 8000/, 'the cut is stated with numbers');
  assert.match(text, /max_chars=0/, 'the caller is told how to get the full text');
});

test('mps_read passes max_chars through, so 0 reaches the core as "no limit"', async () => {
  const { core, tool } = makeHost();
  // Spy on the real `core.read` the tool calls: we are testing the wiring, not
  // re-implementing it. The core's own budget math is covered where it lives.
  const seen = [];
  const original = core.read.bind(core);
  core.read = async (input) => {
    seen.push(input.maxChars);
    return original({ ...input, session: CHIEF });
  };
  const definition = tool('mps_read');
  await definition.execute({ session: CHIEF, max_chars: 0 }, execFor(CHIEF, 'chief'));
  await definition.execute({ session: CHIEF }, execFor(CHIEF, 'chief'));
  assert.equal(seen[0], 0, 'max_chars=0 must reach the core as 0, not 8000 or a clamp');
  assert.equal(seen[1], undefined, 'an absent max_chars stays absent so the core applies its default');
});

test('mps_task list mine only returns what this Session owns or is assigned to', async () => {
  const { core, tool } = makeHost();
  const definition = tool('mps_task');
  assert.ok(definition.parameters.properties.mine, 'the mine option must exist');
  const owned = await core.task({ action: 'create', title: 'mine to do', sender: { id: CHIEF } });
  const theirs = await core.task({ action: 'create', title: 'someone else', sender: { id: OTHER } });
  assert.notEqual(owned.task.taskId, theirs.task.taskId);
  const listed = await definition.execute({ action: 'list', mine: true, status: 'all' }, execFor(CHIEF, 'chief'));
  const ids = listed.tasks.map((task) => task.taskId);
  assert.ok(ids.includes(owned.task.taskId), 'my own requirement is listed');
  assert.ok(!ids.includes(theirs.task.taskId), 'another Session\'s requirement is not');
});
