// 1.2.7: the gate matrix, in one place.
//
// Before 1.2.7 the gates were spread over five helpers and three tests, so a
// change to one tool's audience was invisible until a real Host showed the
// consequence. This file states the whole surface: twelve tools for everyone, eight
// more for the coordination presets, and `mps_expand` only for a branch.
//
// 1.7.0: `mps_handover` lost its gate on purpose. Handing a project over is not
// a coordination privilege — a worker that has to stop and pass the work on must
// be able to do it itself, so it moved into the always-on set.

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

const EVERYONE = ['mps_handover', 'mps_info', 'mps_keep', 'mps_list', 'mps_mail', 'mps_memo', 'mps_now', 'mps_send', 'mps_speak', 'mps_temp', 'mps_wait', 'mps_whoami'];
const COORDINATION = [
  ...EVERYONE,
  'mps_find',
  'mps_new',
  'mps_read',
  'mps_remove',
  'mps_rename',
  'mps_set_info',
  'mps_set_preset',
  'mps_task',
].sort();

test('the six 六官 share the coordination surface: 20 tools, no expand', () => {
  const regs = register();
  assert.deepEqual(visible(regs, 'wisteria'), COORDINATION);
  assert.deepEqual(visible(regs, 'prunus'), COORDINATION);
  assert.equal(COORDINATION.length, 20);
});

test('every worker preset sees exactly the twelve always-on tools', () => {
  const regs = register();
  for (const preset of ['standard', 'cordis', 'temp', 'scholar', 'modeling', 'unknown']) {
    assert.deepEqual(visible(regs, preset), EVERYONE, `${preset} must see only ${EVERYONE.join(', ')}`);
  }
});

test('an unreadable preset is treated as a worker, never as a coordinator', () => {
  const regs = register();
  assert.deepEqual(visible(regs, ''), EVERYONE);
  const noHeader = { agent: { id: 'agent-1', session: { header: {} } } };
  const none = regs.filter((entry) => (typeof entry.when === 'function' ? entry.when(noHeader) : true)).map((e) => e.name).sort();
  assert.deepEqual(none, EVERYONE, 'no preset must never unlock the coordination surface');
});

test('mps_send is unconditional, even without any identity at all', () => {
  const regs = register();
  const send = regs.find((entry) => entry.name === 'mps_send');
  assert.ok(send, 'mps_send must be registered');
  assert.equal(typeof send.when, 'function', 'the gate must be written down, not left absent');
  assert.equal(send.when({}), true);
  assert.equal(send.when(undefined), true);
});

test('mps_expand is the one branch-only tool', () => {
  const regs = register({ isBranchSession: (id) => id === 'branch-1' });
  const expand = regs.find((entry) => entry.name === 'mps_expand');
  assert.ok(expand, 'mps_expand must be registered');
  assert.equal(expand.when({ agent: { id: 'branch-1' } }), true);
  assert.equal(expand.when(activation('wisteria')), false);
  assert.equal(expand.when(activation('prunus')), false);
  assert.equal(expand.when(activation('temp')), false);
  assert.equal(expand.when({}), false);
});

test('every gated tool states its audience; handover, keep, temp, wait and speak are deliberately ungated', () => {
  const regs = register({ isBranchSession: () => false });
  assert.equal(regs.length, 21);
  for (const entry of regs) {
    if (entry.name === 'mps_handover' || entry.name === 'mps_keep' || entry.name === 'mps_temp' || entry.name === 'mps_wait' || entry.name === 'mps_speak') {
      // 1.7.0: handover is open to every preset. 3.1.0: so is keep — any Session
      // may need to say "do not clean me up". 3.9.1: so is wait — any Session may
      // need to watch another one instead of re-reading it turn after turn.
// 3.21.0: so is speak — a Session that has something to say does not need
// a privilege to say it.
      assert.equal(entry.when, undefined, `${entry.name} is ungated and visible to every preset`);
      continue;
    }
    assert.equal(typeof entry.when, 'function', `${entry.name} must state its audience`);
  }
  const reachable = new Set(regs.filter((entry) => (typeof entry.when === 'function' ? entry.when(activation('wisteria')) : true)).map((entry) => entry.name));
  assert.deepEqual([...reachable].sort(), COORDINATION, 'a 六官 head must reach every coordination tool');
  for (const preset of ['temp', 'standard']) {
    assert.ok(visible(regs, preset).includes('mps_handover'), `${preset} must be able to hand over`);
  }
});
