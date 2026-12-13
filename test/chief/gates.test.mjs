// 3.34.1: the gate matrix is gone on purpose.
//
// Until 3.34.0 the mps_* family was split in three audiences: eleven tools for
// every preset, eight more for the six 六官 presets, and `mps_expand` only for a
// branch. That meant a Session on a built-in preset (standard / ptc / minimal)
// got `unknown tool mps_memo` — the tool was never registered for it at all.
//
// Now every preset registers the same twenty tools. Who may act on whom is
// decided inside each tool's execute (E_NOT_CHIEF, E_SETINFO_NOT_CHIEF, …), not
// by hiding the tool. This file pins that down: one surface, one audience.

import test from 'node:test';
import assert from 'node:assert/strict';

import { registerTools } from '../../lib/chief/tools.js';

function register(overrides = {}) {
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, when: options?.when, definition });
        return () => {};
      },
    },
    get() { return undefined; },
    logger: { info() {}, warn() {} },
  };
  const bus = {
    config: { deliveryTimeoutMs: 1000 },
    hasReplyWork() { return false; },
    sessionStore: { get() { return undefined; }, list() { return []; } },
    async send(input) { return { delivered: true, sessionId: input.to, mode: input.mode ?? 'interrupt', targetRunning: true, interrupted: true }; },
    async sendLeader(input) { return { delivered: true, sessionId: input.to, level: 2, leader: 's-root' }; },
    async list() { return {}; },
    async read() { return {}; },
    async find() { return {}; },
    async spawn() { return {}; },
    async task(input) { return { tasks: [], total: 0, note: 'ok', task: input.action === 'get' ? undefined : {} }; },
    ...overrides,
  };
  registerTools(ctx, bus);
  return regs;
}

const activation = (preset) => ({ agent: { id: 'agent-1', session: { header: { agentPreset: preset } } } });

const visible = (regs, preset) => regs
  .filter((entry) => (typeof entry.when === 'function' ? entry.when(activation(preset)) : true))
  .map((entry) => entry.name)
  .sort();

const ALL = [
  'mps_emoji',
  'mps_expand',
  'mps_find',
  'mps_handover',
  'mps_info',
  'mps_keep',
  'mps_list',
  'mps_mail',
  'mps_memo',
  'mps_new',
  'mps_now',
  'mps_read',
  'mps_remove',
  'mps_send',
  'mps_set_info',
  'mps_set_preset',
  'mps_speak',
  'mps_task',
  'mps_temp',
  'mps_wait',
].sort();

test('every preset sees the same twenty tools — no preset gate', () => {
  const regs = register();
  for (const preset of ['wisteria', 'prunus', 'temp', 'standard', 'cordis', 'scholar', 'modeling', 'unknown']) {
    assert.deepEqual(visible(regs, preset), ALL, `${preset} must see every mps_* tool`);
  }
  assert.equal(ALL.length, 20);
});

test('a Session with no readable preset still gets the whole surface', () => {
  const regs = register();
  assert.deepEqual(visible(regs, ''), ALL);
  const noHeader = { agent: { id: 'agent-1', session: { header: {} } } };
  assert.deepEqual(visible(regs, undefined) ?? [], ALL);
  const ungated = regs
    .filter((entry) => (typeof entry.when === 'function' ? entry.when(noHeader) : true))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(ungated, ALL, 'no preset must never mean no tools');
});

test('every tool is registered exactly once and none is left unregistered', () => {
  const regs = register();
  assert.equal(regs.length, 20);
  assert.deepEqual(regs.map((entry) => entry.name).sort(), ALL);
});
