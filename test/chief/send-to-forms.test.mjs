/**
 * `mps_send`'s `to` has three forms (2.2.0): `"leader"`, `"latest"`, or an
 * explicit id/name. This file pins the two reserved words and their precedence:
 *
 *   1. `to:"leader"` with a leader delivers to that leader;
 *   2. `to:"leader"` without a leader follows the main-brain chain — the
 *      `mainbrain.json` pointer and nothing else. 3.34.7 removed the six 六官
 *      presets and emptied `mainBrainPresets`, so a live `wisteria` row is no
 *      longer a fallback: with no pointer the answer is `leaderless_no_leader`;
 *   3. `to:"latest"` after an inbound message goes back to its sender;
 *   4. `to:"latest"` after your own send goes to that receiver;
 *   5. `to:"latest"` with no recorded message falls back to the leader rule;
 *   6. a Session titled `leader` does not steal the keyword (sessionId still works);
 *   7. an omitted `to` behaves exactly like `to:"leader"`.
 *
 * The `latest` cases also assert the evidence the receipt reports (which ledger
 * message the answer came from), so a wrong pick is traceable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { rmSync } from 'node:fs';

import { createChiefCore } from '../../lib/chief/core.js';
import { mainBrainPath } from '../../lib/chief/main-brain.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

isolateDshHome();

function row(sessionId, preset, title = sessionId) {
  return {
    sessionId,
    cwd: 'C:/w',
    title,
    running: false,
    projections: { values: { agentPreset: { ver: 1, seq: 1, val: preset }, title } },
  };
}

function harness(items, { mainBrainId } = {}) {
  const delivered = [];
  const regs = [];
  const ctx = {
    sessionController: {
      async list() {
        return { items };
      },
      async resolveAgent(sessionId) {
        return {
          agent: {
            id: sessionId,
            followup(message) {
              delivered.push({ sessionId, message });
            },
            steer() {},
            inject() {},
            get isRunning() {
              return false;
            },
          },
        };
      },
    },
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    get: () => undefined,
    on() {},
    logger: { warn() {}, info() {} },
  };
  const config = { persistState: false };
  if (mainBrainId !== undefined) config.mainBrainId = mainBrainId;
  // 3.3.3: an existing mainbrain.json outranks the config value, and the isolated
  // home is shared by every case in this file — drop the pointer so the case decides.
  rmSync(mainBrainPath(process.env.DSH_HOME), { force: true });
  const core = createChiefCore({ ctx, config, logger: ctx.logger, persist: false });
  registerTools(ctx, core);
  const found = regs.find((entry) => entry.name === 'mps_send');
  assert.ok(found, 'mps_send must be registered');
  return { core, delivered, send: found.definition };
}

const execAs = (sessionId, preset) => ({
  agent: { id: sessionId, session: { header: { agentPreset: preset } } },
  signal: undefined,
});

test('1. to:"leader" delivers to the caller’s leader', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  const value = await send.execute({ to: 'leader', message: '汇报' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, true);
  assert.equal(value.sessionId, 's-chief');
  assert.equal(value.resolved?.source, 'leader');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-chief']);
});

test('2. to:"leader" without a leader follows the pointer, and only the pointer', async () => {
  const pointer = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')], { mainBrainId: 's-chief' });
  const viaPointer = await pointer.send.execute({ to: 'leader', message: '汇报指针' }, execAs('s-dev', 'prunus'));
  assert.equal(viaPointer.sessionId, 's-chief');
  assert.equal(viaPointer.resolved?.source, 'mainbrain');

  // 3.34.7: the preset list is empty by default, so an on-duty `wisteria` row no
  // longer stands in for a main brain. Empty pointer → refusal, not a retarget.
  const roster = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')], { mainBrainId: 's-ignored' });
  await roster.core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await roster.core.rosterTouch({ sessionId: 's-dev', invoked: true });
  roster.core.config.mainBrainId = '';
  const viaRoster = await roster.send.execute({ to: 'leader', message: '汇报 chief 行' }, execAs('s-dev', 'prunus'));
  assert.equal(viaRoster.delivered, false, 'a live wisteria row is no longer a main brain');
  assert.equal(viaRoster.code, 'leaderless_no_leader');
  assert.deepEqual(roster.delivered, [], 'nothing was delivered to the wisteria row');
});

test('3. to:"latest" after an inbound message goes back to its sender', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus'), row('s-peer', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', invoked: true });
  await core.rosterTouch({ sessionId: 's-peer', invoked: true });
  const inbound = await core.send({ to: 's-dev', message: '问一句', sender: { id: 's-peer', title: '', cwd: '' } });
  const value = await send.execute({ to: 'latest', message: '答一句' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, true);
  assert.equal(value.sessionId, 's-peer');
  assert.equal(value.resolved?.source, 'latest');
  assert.equal(value.resolved?.direction, 'inbound');
  assert.equal(value.resolved?.messageId, inbound.messageId, 'the receipt names the ledger message it used');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-dev', 's-peer']);
});

test('4. to:"latest" after the caller’s own send goes to that receiver', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus'), row('s-peer', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-peer', createdBy: 's-chief', invoked: true });
  const outbound = await send.execute({ to: 's-peer', message: '先说一句' }, execAs('s-dev', 'prunus'));
  const value = await send.execute({ to: 'latest', message: '再说一句' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, true);
  assert.equal(value.sessionId, 's-peer', 'the last peer was the receiver of my own send');
  assert.equal(value.resolved?.direction, 'outbound');
  assert.equal(value.resolved?.messageId, outbound.messageId);
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-peer', 's-peer']);
});

test('5. to:"latest" with nothing in the ledger falls back to the leader rule', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  const value = await send.execute({ to: 'latest', message: '没有历史' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, true);
  assert.equal(value.sessionId, 's-chief');
  assert.equal(value.resolved?.source, 'leader');
  assert.equal(value.resolved?.via, 'latest→leader', 'the receipt says it fell back');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-chief']);
});

test('6. a Session titled "leader" does not steal the reserved word', async () => {
  const { core, delivered, send } = harness([
    row('s-chief', 'wisteria'),
    row('s-dev', 'prunus'),
    row('s-named', 'dev', 'leader'),
  ]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-named', invoked: true });
  const value = await send.execute({ to: 'leader', message: '关键字优先' }, execAs('s-dev', 'prunus'));
  assert.equal(value.sessionId, 's-chief', 'the keyword wins over the title match');
  // The Session is still reachable by its id, which is the escape hatch the tool description promises.
  const byId = await send.execute({ to: 's-named', message: '按 id 找' }, execAs('s-dev', 'prunus'));
  assert.equal(byId.sessionId, 's-named');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-chief', 's-named']);
});

test('7. an omitted to behaves exactly like to:"leader"', async () => {
  const { core, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  const omitted = await send.execute({ message: '省略 to' }, execAs('s-dev', 'prunus'));
  const explicit = await send.execute({ to: 'leader', message: '显式 leader' }, execAs('s-dev', 'prunus'));
  assert.equal(omitted.sessionId, explicit.sessionId);
  assert.deepEqual(omitted.resolved, explicit.resolved);
});
