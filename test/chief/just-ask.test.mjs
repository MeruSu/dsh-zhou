/**
 * 3.10.0 — `just_ask`: a question for a busy Session is answered by a read-only
 * stand-in instead of spawning a worker.
 *
 * The whole point is that the busy target is never touched: no cancel, no inbox
 * write, no delivery. So every test here asserts on the target's followup and
 * cancel counts as well as on the receipt.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createChiefCore } from '../../lib/chief/core.js';
import { DEFAULT_CONFIG, normalizeConfig } from '../../lib/chief/config.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };
const TARGET = 's-busy';

function makeWorld({ running = false, allowSpawn = true, appendThrows = false } = {}) {
  const state = { delivered: [], injected: [], creates: [], renames: [], cancels: [], events: [] };
  const target = {
    id: TARGET,
    status: running ? 'running' : 'idle',
    session: { id: TARGET },
    inbox: {
      nextTurn: [],
      nextStep: [],
      append() {},
      prepend() {},
      remove() { return false; },
      clear() {},
      splice() { return []; },
    },
    followup(message) { state.delivered.push(message); this.status = 'running'; },
    cancel(cause) { state.cancels.push(cause); this.status = 'idle'; },
    whenIdle() {
      return new Promise((resolve) => { setTimeout(() => { this.status = 'idle'; resolve(); }, 0); });
    },
  };
  let standIn;
  const ctx = {
    sessionController: {
      async list() {
        return { items: [{ sessionId: TARGET, title: 'busy one', cwd: 'C:/work', origin: 'user', running: target.status === 'running' }] };
      },
      async resolveAgent(id) {
        if (id === TARGET) return { agent: target };
        if (standIn !== undefined && id === standIn.id) return { agent: standIn };
        return null;
      },
      async create(request) {
        state.creates.push(request);
        const id = 's-standin-1';
        standIn = {
          id,
          status: 'idle',
          session: {
            id,
            append(type, data) {
              if (appendThrows) throw new Error('append refused by the Host');
              state.events.push({ type, data });
            },
          },
          followup(message) {
            state.events.push({ type: 'user/message', data: { id: message.id } });
            state.injected.push(message);
          },
        };
        return { sessionId: id };
      },
      async rename(request) { state.renames.push(request); return true; },
    },
    get(name) {
      if (name === 'sessions') {
        return { get: (id) => (id === TARGET ? target : standIn !== undefined && id === standIn.id ? standIn : undefined) };
      }
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false, allowSpawn, ...(arguments[0]?.config ?? {}) },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, state };
}

test('just_ask and wait_seconds together are refused, and the refusal names both', async () => {
  const { core, state } = makeWorld({ running: true });
  await assert.rejects(
    () => core.send({ to: TARGET, message: 'hi', sender: CALLER, justAsk: true, waitSeconds: 5 }),
    (error) => {
      assert.equal(error.code, 'E_SEND_ARGS');
      assert.match(error.message, /just_ask/u);
      assert.match(error.message, /wait_seconds/u);
      assert.match(error.message, /mutually exclusive/u);
      return true;
    },
  );
  assert.equal(state.creates.length, 0, 'nothing may be created for a refused call');
  assert.equal(state.delivered.length, 0, 'and nothing may be delivered');
  assert.equal(state.cancels.length, 0);
});

test('just_ask to an idle target is an ordinary delivery: no stand-in, no new Session', async () => {
  const { core, state } = makeWorld({ running: false });
  const receipt = await core.send({ to: TARGET, message: 'hi', sender: CALLER, justAsk: true });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.standIn, undefined, 'an idle target answers for itself');
  assert.equal(state.creates.length, 0, 'no Session may be opened');
  assert.equal(state.delivered.length, 1);
});

test('just_ask to a busy target opens a temp stand-in and never touches the target', async () => {
  const { core, state } = makeWorld({ running: true });
  const receipt = await core.send({ to: TARGET, message: '这个项目的入口在哪？', sender: CALLER, justAsk: true });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.delivered, false, 'the busy target received nothing');
  assert.deepEqual(receipt.standIn, { sessionId: 's-standin-1', target: TARGET });
  assert.deepEqual(state.creates, [{ cwd: 'C:/work', agentPreset: 'temp' }], '3.18.0: the stand-in is a plain temp Session');
  assert.equal(state.cancels.length, 0, 'the target must not be interrupted');
  assert.equal(state.delivered.length, 0, 'and must not receive the message');
  assert.equal(state.injected.length, 1, 'the stand-in gets it exactly once');
});

test('3.18.0: the stand-in is locked to read-only before its first message', async () => {
  const { core, state } = makeWorld({ running: true });
  const receipt = await core.send({ to: TARGET, message: '入口在哪', sender: CALLER, justAsk: true });
  const sandbox = state.events.filter((event) => event.type === 'sandbox/mode');
  assert.equal(sandbox.length, 1, 'exactly one sandbox/mode event');
  assert.deepEqual(sandbox[0].data, { mode: 'read-only' });
  const firstMessage = state.events.findIndex((event) => event.type === 'user/message');
  const lock = state.events.findIndex((event) => event.type === 'sandbox/mode');
  assert.ok(firstMessage > lock, 'the lock must land before the first user/message, or turn one is composed against the old mode');
  assert.equal(receipt.note.includes('read-only lock: skipped'), false, 'a lock that landed needs no excuse');
});

test('3.18.0: standInReadOnly false leaves the stand-in on the temp preset sandbox', async () => {
  const { core, state } = makeWorld({ running: true, config: { standInReadOnly: false } });
  const receipt = await core.send({ to: TARGET, message: '入口在哪', sender: CALLER, justAsk: true });
  assert.equal(receipt.ok, true);
  assert.deepEqual(state.events.filter((event) => event.type === 'sandbox/mode'), [], 'no mode event when the lock is off');
  assert.equal(state.injected.length, 1, 'the question is still asked');
  assert.equal(receipt.note.includes('read-only lock'), false);
});

test('3.18.1: a lock that cannot be written refuses the delivery', async () => {
  const { core, state } = makeWorld({ running: true, appendThrows: true });
  const receipt = await core.send({ to: TARGET, message: '入口在哪', sender: CALLER, justAsk: true });
  assert.equal(receipt.ok, false, 'an unlocked stand-in must not answer');
  assert.equal(receipt.code, 'E_STAND_IN_UNLOCKED');
  assert.equal(receipt.delivered, false);
  assert.equal(receipt.standIn.sessionId, 's-standin-1', 'the caller is told which Session was created');
  assert.match(receipt.reason, /append refused by the Host/u);
  assert.match(receipt.message, /not read-only/u);
  assert.equal(state.injected.length, 0, 'the question never reaches the stand-in');
  assert.equal(state.events.filter((event) => event.type === 'user/message').length, 0, 'and nothing lands on its ledger');
  assert.equal(state.delivered.length, 0, 'the busy target still gets nothing');
});

test('3.18.1: standInReadOnly false accepts a writable stand-in and delivers', async () => {
  const { core, state } = makeWorld({ running: true, appendThrows: true, config: { standInReadOnly: false } });
  const receipt = await core.send({ to: TARGET, message: '入口在哪', sender: CALLER, justAsk: true });
  assert.equal(receipt.ok, true, 'turning the lock off is the explicit way to accept a writable stand-in');
  assert.equal(receipt.code, undefined);
  assert.equal(state.events.filter((event) => event.type === 'sandbox/mode').length, 0, 'no mode event is attempted');
  assert.equal(state.injected.length, 1, 'and the question is asked');
});

test('the stand-in message carries the artifact, the original text, the read-only rule and the reply route', async () => {
  const { core, state } = makeWorld({ running: true });
  await core.send({ to: TARGET, message: '入口文件是哪个', sender: CALLER, justAsk: true });
  const body = state.injected[0].content.map((part) => part.text).join('\n');
  assert.match(body, /^【代答会话】/u);
  assert.match(body, /待回答的消息/u);
  assert.match(body, /入口文件是哪个/u);
  assert.match(body, /仅用于回答消息/u);
  assert.match(body, /mps_send\(\{ to: 's-caller', kind: 'conclusion', closing: true \}\)/u);
  assert.match(body, /ask_user_question/u);
});

test('a busy target with no wait_seconds uses the deployment window, which is 30s by default', () => {
  assert.equal(DEFAULT_CONFIG.sendWaitSeconds, 30, '3.10.0 raised the default from 0 to 30');
  assert.equal(normalizeConfig({}).sendWaitSeconds, 30, 'and a deployment that says nothing gets it');
  assert.equal(normalizeConfig({ sendWaitSeconds: 0 }).sendWaitSeconds, 0, 'while 0 is still the old behaviour');
});

test('temp can send, and it does not get the coordination tools', () => {
  const regs = [];
  const ctx = {
    tools: { register(definition, options) { regs.push({ name: definition.name, when: options?.when }); return () => {}; } },
    get() { return undefined; },
    logger: { info() {}, warn() {} },
  };
  registerTools(ctx, { config: { deliveryTimeoutMs: 1000 }, hasReplyWork() { return false; }, async send() { return {}; } });
  const activation = (preset) => ({ agent: { id: 'agent-1', session: { header: { agentPreset: preset } } } });
  for (const preset of ['temp']) {
    const visible = regs.filter((entry) => (typeof entry.when === 'function' ? entry.when(activation(preset)) : true)).map((entry) => entry.name);
    assert.ok(visible.includes('mps_send'), `${preset} must be able to send`);
    // mps_handover is deliberately ungated since 1.7.0, so it is not in this list.
    for (const gated of ['mps_new', 'mps_read', 'mps_remove', 'mps_set_preset', 'mps_rename', 'mps_task']) {
      assert.equal(visible.includes(gated), false, `${preset} must not get ${gated}`);
    }
  }
});

test('3.18.0: the temp-read preset is gone from the deployment file', () => {
  const yaml = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(yaml.includes('id: preset-temp-read'), false, 'the stand-in no longer needs a preset of its own');
  assert.equal(yaml.includes('id: temp-read'), false, 'and no preset declares that id');
});
