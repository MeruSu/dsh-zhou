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

function makeWorld({ running = false, allowSpawn = true } = {}) {
  const state = { delivered: [], injected: [], creates: [], renames: [], cancels: [] };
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
          session: { id },
          followup(message) { state.injected.push(message); },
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

test('just_ask to a busy target opens a temp-read stand-in and never touches the target', async () => {
  const { core, state } = makeWorld({ running: true });
  const receipt = await core.send({ to: TARGET, message: '这个项目的入口在哪？', sender: CALLER, justAsk: true });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.delivered, false, 'the busy target received nothing');
  assert.deepEqual(receipt.standIn, { sessionId: 's-standin-1', target: TARGET });
  assert.deepEqual(state.creates, [{ cwd: 'C:/work', agentPreset: 'temp-read' }], 'a blank temp-read Session in the target workspace');
  assert.equal(state.cancels.length, 0, 'the target must not be interrupted');
  assert.equal(state.delivered.length, 0, 'and must not receive the message');
  assert.equal(state.injected.length, 1, 'the stand-in gets it exactly once');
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

test('temp and temp-read can send, and they do not get the coordination tools', () => {
  const regs = [];
  const ctx = {
    tools: { register(definition, options) { regs.push({ name: definition.name, when: options?.when }); return () => {}; } },
    get() { return undefined; },
    logger: { info() {}, warn() {} },
  };
  registerTools(ctx, { config: { deliveryTimeoutMs: 1000 }, hasReplyWork() { return false; }, async send() { return {}; } });
  const activation = (preset) => ({ agent: { id: 'agent-1', session: { header: { agentPreset: preset } } } });
  for (const preset of ['temp', 'temp-read']) {
    const visible = regs.filter((entry) => (typeof entry.when === 'function' ? entry.when(activation(preset)) : true)).map((entry) => entry.name);
    assert.ok(visible.includes('mps_send'), `${preset} must be able to send`);
    // mps_handover is deliberately ungated since 1.7.0, so it is not in this list.
    for (const gated of ['mps_new', 'mps_read', 'mps_remove', 'mps_set_preset', 'mps_rename', 'mps_task']) {
      assert.equal(visible.includes(gated), false, `${preset} must not get ${gated}`);
    }
  }
});

test('the temp-read preset is read-only because the tools are not there', () => {
  const yaml = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const at = yaml.indexOf('id: preset-temp-read');
  assert.ok(at >= 0, 'the temp-read preset must exist');
  const block = yaml.slice(at, yaml.indexOf('- insert:', at));
  for (const needed of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search']) {
    assert.ok(block.includes(needed), `temp-read must mount ${needed}`);
  }
  for (const forbidden of ['@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-schedule']) {
    assert.equal(block.includes(forbidden), false, `temp-read must not mount ${forbidden}`);
  }
  assert.match(block, /read: true/u);
  assert.match(block, /write: false/u);
  assert.match(block, /edit: false/u);
});
