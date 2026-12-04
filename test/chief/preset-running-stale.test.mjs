// 2.8.0: "is this Session running?" must come from the live Agent, not the row.
//
// Why this exists (measured 2026-12-02): three Sessions had finished their turn
// — their ledgers ended in `turn/end` — but `mps_set_preset` kept refusing with
// E_PRESET_RUNNING for ten minutes, because the guard read `entry.busy`, which
// is a roster snapshot refreshed on activity. The same snapshot backs
// E_RM_RUNNING and E_RM_PARENT_RUNNING, so a finished subagent could not be
// removed either. The user-visible symptom was "you cannot switch that preset,
// it is busy" for a Session that was plainly idle.
//
// The fix: `core.isRunning()` asks the live Agent (the same authority
// `agentIsRunning` already used for delivery) and falls back to the row only
// when the Host cannot resolve the Agent at all.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const MAID = 's-maid';
const CALLER = 's-caller';

/**
 * A Host whose rows carry a stale `running: true` while the live Agent says
 * whatever `agentStatus` says. `agentStatus: 'missing'` makes resolveAgent
 * report an error, which is the "Host cannot answer" case.
 */
function makeHost({ agentStatus = 'idle', rowRunning = true } = {}) {
  const items = [
    {
      sessionId: MAID,
      title: 'Poly',
      cwd: 'C:\\WorkSpace\\ScoutHydrangea',
      running: rowRunning,
      agentAvailable: true,
      projections: { values: { agentPreset: 'maid', title: 'Poly' } },
    },
    {
      sessionId: CALLER,
      title: 'lead',
      cwd: 'C:\\WorkSpace\\DeveloperPrunus',
      running: false,
      agentAvailable: true,
      projections: { values: { agentPreset: 'prunus', title: 'lead' } },
    },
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
        return { items };
      },
      async resolveAgent(sessionId) {
        if (agentStatus === 'missing') return { error: 'no such agent' };
        if (sessionId !== MAID) return { agent: { id: sessionId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } };
        return { agent: { id: sessionId, status: agentStatus, inbox: { nextTurn: [], nextStep: [] } } };
      },
    },
    get(name) {
      // 0.5.0: an unattached row is answered "not running" without asking the
      // Host, so both Sessions are presented as live here.
      if (name === 'sessions') {
        return { get: (id) => (id === MAID || id === CALLER ? { id } : undefined), list: () => [] };
      }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  core.roster.upsert({ sessionId: MAID, title: 'Poly', preset: 'maid', state: 'active', createdBy: '', description: '' });
  core.roster.upsert({ sessionId: CALLER, title: 'lead', preset: 'prunus', state: 'active', createdBy: '', description: '' });
  registerTools(ctx, core);
  return { core, regs, tool: (name) => regs.find((entry) => entry.name === name)?.definition };
}

const execFor = (id, preset) => ({
  agent: { id, session: { header: { agentPreset: preset, cwd: 'C:\\WorkSpace\\DeveloperPrunus' }, snapshotEvents: () => [] } },
});

const switchTo = async (host, preset = 'hydrangea') => host.tool('mps_set_preset').execute(
  { session: MAID, preset, dry_run: true },
  execFor(CALLER, 'prunus'),
);

test('a stale running row does not block the switch when the Agent is idle', async () => {
  const host = makeHost({ agentStatus: 'idle', rowRunning: true });
  const value = await switchTo(host);
  assert.notEqual(value.code, 'E_PRESET_RUNNING', 'a finished Session must not read as busy');
  assert.equal(value.dryRun, true);
});

test('a genuinely running Agent still refuses', async () => {
  const host = makeHost({ agentStatus: 'running', rowRunning: false });
  const value = await switchTo(host);
  assert.equal(value.code, 'E_PRESET_RUNNING', 'a real turn must still be guarded');
});

test('when the Host cannot answer, the switch is refused: unknown is not idle', async () => {
  // 0.5.0: the old rule was "no answer, let the row decide". The row is a
  // snapshot — the very thing this file exists to distrust — so a question the
  // Host did not answer now refuses, whatever the row says.
  const busy = makeHost({ agentStatus: 'missing', rowRunning: true });
  assert.equal((await switchTo(busy)).code, 'E_PRESET_RUNNING', 'no answer = refuse');

  const idle = makeHost({ agentStatus: 'missing', rowRunning: false });
  assert.equal((await switchTo(idle)).code, 'E_PRESET_RUNNING', 'an idle row must not be enough to write');
});

test('core.isRunning answers for itself and survives an unknown id', async () => {
  const host = makeHost({ agentStatus: 'idle', rowRunning: true });
  assert.equal(await host.core.isRunning(MAID), false);
  assert.equal(await host.core.isRunning('s-nobody'), false);
  assert.equal(await host.core.isRunning(''), false);
});
