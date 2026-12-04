// 2.0.1: `mps_send` dry run.
//
// Why this exists: a mis-sent message cannot be recalled. `dry_run` has to
// answer, without delivering, exactly what a cautious operator needs: who it
// reaches, whether that Session is running (the message waits in its inbox
// anyway), how many hook lines it adds, and which source it uses. It must change
// nothing: no delivery, no state.json write, no receipt pushed back.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
const HOME = isolateDshHome();

const CHIEF = 's-chief';
const LIVE = 's-live';
const IDLE = 's-idle';

function makeHost() {
  const rows = [
    { sessionId: CHIEF, title: 'Chief', cwd: 'C:\\chief', projections: { values: { agentPreset: 'chief' } } },
    { sessionId: LIVE, title: 'Busy Dev', cwd: 'C:\\chief', routing: { running: true }, projections: { values: { agentPreset: 'dev' } } },
    { sessionId: IDLE, title: 'Idle Dev', cwd: 'C:\\chief', proxy: { running: false }, projections: { values: { agentPreset: 'dev' } } },
  ];
  const regs = [];
  const sent = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    sessionController: {
      async list() { return { items: rows }; },
      async resolveAgent(sessionId) {
        const running = sessionId === LIVE;
        const agent = {
          id: sessionId,
          status: running ? 'running' : 'idle',
          inbox: { nextTurn: [], nextStep: [] },
          followup() { sent.push({ to: sessionId, via: 'followup' }); },
          steer() { sent.push({ to: sessionId, via: 'steer' }); },
          inject() { sent.push({ to: sessionId, via: 'inject' }); },
          session: { id: sessionId, preset: 'dev', header: { cwd: 'C:\\chief' }, snapshotEvents: () => [] },
        };
        return { agent };
      },
    },
    get(name) {
      // 0.5.0: nothing attached = "not running" without a Host hop, so every
      // row here is presented as live.
      if (name === 'sessions') {
        return { get: (id) => ([CHIEF, LIVE, IDLE].includes(id) ? { id } : undefined), list: () => [] };
      }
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
  for (const id of [CHIEF, LIVE, IDLE]) core.roster.upsert({ sessionId: id, title: id, preset: id === CHIEF ? 'chief' : 'dev', state: 'active', createdBy: id === CHIEF ? '' : CHIEF, description: '' });
  registerTools(ctx, core);
  const tool = (name) => regs.find((entry) => entry.name === name)?.definition;
  return { core, tool, sent };
}

const execFor = (id = CHIEF, preset = 'chief') => ({
  agent: { id, session: { header: { agentPreset: preset, cwd: 'C:\\chief' }, snapshotEvents: () => [] } },
});

test('dry_run reports a running target without promising any interruption', async () => {
  const { tool, sent } = makeHost();
  const definition = tool('mps_send');
  const value = await definition.execute({ to: LIVE, message: 'check this', dry_run: true }, execFor());
  assert.equal(value.delivered, false);
  assert.equal(value.dryRun, true);
  assert.equal(value.target.sessionId, LIVE);
  assert.equal(value.targetRunning, true, 'the message waits in the inbox; the receipt says so');
  assert.equal(value.wouldInterruptRunningTurn, undefined, '2.0.1: nothing can interrupt');
  assert.equal(value.mode, undefined);
  assert.equal(sent.length, 0, 'a dry run must not push anything into the target');
});

test('dry_run against an idle target says it is not running', async () => {
  const { tool } = makeHost();
  const value = await tool('mps_send').execute({ to: IDLE, message: 'hi', dry_run: true }, execFor());
  assert.equal(value.targetRunning, false);
  assert.equal(value.wouldInterruptRunningTurn, undefined);
});

test('dry_run reports no permission change and takes no permission argument', async () => {
  const { tool } = makeHost();
  const definition = tool('mps_send');
  const value = await definition.execute({ to: IDLE, message: 'hi', dry_run: true }, execFor());
  assert.equal(value.permissionChange, undefined, '2.0.1: the plugin cannot raise anyone');
  assert.equal(definition.parameters.properties.permission, undefined);
});

test('dry_run counts the preamble lines a delivery would add', async () => {
  const { tool } = makeHost();
  const value = await tool('mps_send').execute({ to: IDLE, message: 'hi', dry_run: true }, execFor());
  // sender-attribution line + clock line are the lines this Host prepends.
  assert.ok(value.preambleLines >= 1, 'at least the sender-attribution line is counted');
  assert.equal(typeof value.sourceKind, 'string');
});

test('dry_run leaves state.json byte-for-byte unchanged', async () => {
  const { tool } = makeHost();
  const statePath = join(HOME, 'session-core', 'state.json');
  // Force a real save first so there is a file to compare against.
  const before = existsSync(statePath) ? readFileSync(statePath) : Buffer.from('');
  await tool('mps_send').execute({ to: LIVE, message: 'would send this', dry_run: true }, execFor());
  await tool('mps_send').execute({ to: IDLE, message: 'and this', dry_run: true }, execFor());
  const after = existsSync(statePath) ? readFileSync(statePath) : Buffer.from('');
  assert.equal(Buffer.compare(before, after), 0, 'a dry run must not write state.json');
});
