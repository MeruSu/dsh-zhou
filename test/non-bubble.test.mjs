import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../lib/chief/core.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

/**
 * Host stub focused on the delivery path: `agent/pre-step` listeners are kept
 * in an array (attach registers the task-card one), and the target Agent records
 * every message its inbox receives.
 */
function makeHost(config = {}) {
  const state = { messages: [], prompt: [], handlers: new Map(), live: new Map() };
  const agent = {
    id: 's-target',
    session: { id: 's-target' },
    followup(message) { state.messages.push({ mode: 'followup', message }); },
  };
  const ctx = {
    sessionController: {
      async list() {
        return { items: [{ sessionId: 's-target', cwd: 'C:/work', origin: 'user' }] };
      },
      async resolveAgent(id) { return id === 's-target' ? { agent } : null; },
      async prompt(input) { state.prompt.push(input); return { accepted: true }; },
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => state.live.get(id) };
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
    on(type, handler) {
      if (!state.handlers.has(type)) state.handlers.set(type, []);
      state.handlers.get(type).push(handler);
    },
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false, ...config },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, state };
}

function bodyOf(message) {
  return message?.content?.map((part) => part?.text ?? '').join('') ?? '';
}

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };

test('mps_send: the delivered message carries its own body; no empty wake is produced', async () => {
  const { core, state } = makeHost();
  state.live.set('s-target', { id: 's-target' });
  const text = '[session-core v1] from=s-caller\n--- message ---\nhello';
  const receipt = await core.send({ to: 's-target', message: text, sender: CALLER });
  assert.equal(receipt.delivered, true);
  assert.equal(state.messages.length, 1, 'one delivery, one message — not wake plus card');
  const message = state.messages[0].message;
  assert.equal(state.messages[0].mode, 'followup');
  assert.equal(message.source.kind, 'agent-message');
  assert.equal(message.source.form, 'relay');
  assert.notEqual(bodyOf(message), '', 'a delivered message must never have an empty body');
  const first = bodyOf(message).split('\n')[0];
  // 3.13.0: the delivery layer renders the envelope, so the sender is named in
  // the envelope header rather than on a separate attribution line.
  assert.match(first, /^【来自 caller \(s-caller\)/u, 'the sender is named on the first body line');
  assert.match(bodyOf(message), /--- message ---\nhello/);
  assert.equal(message.source.delivery, undefined, 'the removed context-delivery marker must not be written');
});

test('3.13.0: a rendered envelope is delivered without a second attribution line', async () => {
  const { core, state } = makeHost();
  state.live.set('s-target', { id: 's-target' });
  const text = [
    '【来自 caller (s-caller) · 对话线 th-1 · 消息 m-1 · 2026-12-04 09:00】',
    '--- message ---',
    'hello',
    '↩ 当你需要回复的时候，用 mps_send 回复，带上 thread 与 re',
  ].join('\n');
  const receipt = await core.send({ to: 's-target', message: text, sender: CALLER });
  assert.equal(receipt.delivered, true);
  const body = bodyOf(state.messages[0].message);
  assert.match(body, /^【来自 caller \(s-caller\)/u, 'the envelope header leads the body');
  // The old `【来自 <title> · <id>】` attribution line is what must not appear on
  // top of a message that already names its sender.
  assert.equal(body.includes('【来自 caller · s-caller】'), false, 'no stacked attribution line');
  assert.equal(body.split('\n')[0].includes('【来自 caller (s-caller)'), true);
});

test('ask_* admits through the agent inbox with source.kind agent-message and non-empty body', async () => {
  const { core, state } = makeHost();
  const receipt = await core.admitQuestion({ sessionId: 's-target', text: 'please summarise', senderId: CALLER.id, mode: 'queue' });
  assert.equal(receipt.sessionId, 's-target');
  assert.equal(receipt.admitted.injected, 'followup');
  assert.equal(state.messages.length, 1);
  assert.deepEqual(state.prompt, [], 'a direct prompt would create a human bubble');
  const message = state.messages[0].message;
  assert.equal(message.source.kind, 'agent-message');
  // 1.7.0: the delivery layer names the sender on the first body line, from
  // `input.sender` — never parsed out of the prose by the tool.
  const lines = bodyOf(message).split('\n');
  assert.match(lines[0], /^【来自 s-caller(?: · thread [^】]+)?】$/u);
  assert.equal(lines.slice(1).join('\n'), 'please summarise');
});

test('2.0.1: a stray mode argument changes nothing — every admitted message is a followup', async () => {
  const { core, state } = makeHost();
  await core.admitQuestion({ sessionId: 's-target', text: 'quiet note', mode: 'inbox' });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].mode, 'followup', 'there is no inbox/steer path left to pick');
  assert.equal(bodyOf(state.messages[0].message), 'quiet note');
});

test('pre-step no longer rewrites or appends delivery messages', async () => {
  const { core, state } = makeHost();
  await core.admitQuestion({ sessionId: 's-target', text: 'leave me alone', mode: 'queue' });
  const message = state.messages[0].message;
  const decided = { kind: 'enter', messages: [message] };
  let result = decided;
  for (const handler of state.handlers.get('agent/pre-step') ?? []) {
    result = await handler({ step: 1, agent: { id: 's-target' } }, async () => result);
  }
  assert.deepEqual(result.messages, [message], 'the pre-step must not duplicate or empty delivery messages');
});

test('a deployment config that still names nonBubbleDelivery is ignored without error', () => {
  const { core } = makeHost({ nonBubbleDelivery: true });
  assert.equal(core.config.nonBubbleDelivery, undefined);
});
