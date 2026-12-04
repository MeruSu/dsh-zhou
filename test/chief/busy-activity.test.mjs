// 1.8.0: `busy` comes from the Host, not from a row snapshot.
//
// Why this exists: `agent-roster.json` is refreshed when the Host saves it, so a
// Session that started a turn a second ago still reads `running: false` there.
// `mps_list` then says "idle" about a Session that is working right now, and a
// coordinator decides to send to it — which interrupts it. The Host already
// answers the same question for its own archive admission: the
// `workspace/session-activity` waterfall returns the live activities of one
// Session. These tests pin that the listing asks it, reuses the answer for
// `subs.busy`, and falls back to the row when the Host cannot answer.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CHIEF = 's-chief';
const LIVE = 's-live';
const IDLE = 's-idle';

function makeHost({ waterfall } = {}) {
  const rows = [
    { sessionId: CHIEF, title: CHIEF, cwd: 'C:\\chief', projections: { values: { agentPreset: 'chief' } } },
    { sessionId: LIVE, title: LIVE, cwd: 'C:\\live', projections: { values: { agentPreset: 'dev' } } },
    { sessionId: IDLE, title: IDLE, cwd: 'C:\\idle', projections: { values: { agentPreset: 'dev' } } },
  ];
  const regs = [];
  const asked = [];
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
  if (waterfall !== undefined) {
    ctx.waterfall = async (name, payload, next) => {
      asked.push([name, payload]);
      return waterfall(name, payload, next);
    };
  }
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, preset, createdBy] of [[CHIEF, 'chief', ''], [LIVE, 'dev', CHIEF], [IDLE, 'dev', CHIEF]]) {
    core.roster.upsert({ sessionId: id, title: id, preset, state: 'active', createdBy, description: '' });
  }
  registerTools(ctx, core);
  const tool = (name) => regs.find((entry) => entry.name === name)?.definition;
  return { core, tool, asked };
}

const execFor = (id, preset) => ({
  agent: {
    id,
    session: { header: { agentPreset: preset, cwd: 'C:\\chief' }, snapshotEvents: () => [] },
  },
});

const entryOf = (value, sessionId) => value.entries.find((entry) => entry.sessionId === sessionId);

test('a Session the Host reports as active is listed as running, even with a stale row', async () => {
  const { tool, asked } = makeHost({
    waterfall: async (_name, payload, next) => (payload.sessionId === LIVE ? [{ kind: 'turn' }] : next()),
  });
  const value = await tool('mps_list').execute({}, execFor(CHIEF, 'chief'));
  assert.equal(entryOf(value, LIVE)?.busy, true, 'the live Session must read as busy');
  assert.equal(entryOf(value, IDLE)?.busy, false, 'a quiet Session must still read as idle');
  assert.ok(
    asked.some(([name, payload]) => name === 'workspace/session-activity' && payload.sessionId === LIVE),
    'the listing must ask the Host about the Session',
  );
});

test("a leader's subs.busy counts the Sessions the Host reports active", async () => {
  const { tool } = makeHost({
    waterfall: async (_name, payload, next) => (payload.sessionId === LIVE ? [{ kind: 'turn' }, { kind: 'job', items: [] }] : next()),
  });
  const value = await tool('mps_list').execute({}, execFor(CHIEF, 'chief'));
  const chief = entryOf(value, CHIEF);
  assert.equal(chief?.subs.total, 2, 'two Sessions sit directly under the chief');
  assert.equal(chief?.subs.busy, 1, 'the counting is the Host answer, not the row snapshot');
});

test('without the waterfall the row snapshot still answers', async () => {
  const { tool } = makeHost();
  const value = await tool('mps_list').execute({}, execFor(CHIEF, 'chief'));
  assert.equal(entryOf(value, LIVE)?.busy, false, 'no Host answer, no busy claim');
});

test('a waterfall that throws is treated as "no answer", never as a failure', async () => {
  const { tool } = makeHost({
    waterfall: () => {
      throw new Error('host refused');
    },
  });
  const value = await tool('mps_list').execute({}, execFor(CHIEF, 'chief'));
  assert.equal(entryOf(value, LIVE)?.busy, false);
  assert.equal(entryOf(value, IDLE)?.busy, false);
});
