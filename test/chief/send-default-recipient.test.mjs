/**
 * `mps_send` without `to` is the default report path (2.2.0 merged `mps_report`).
 *
 * Cases:
 *   1. a Session with a leader sends upward, and the leader really receives it;
 *   2. a leaderless Session falls back to the `mainBrainId` pointer;
 *   3. with no pointer it is refused: 3.34.7 emptied `mainBrainPresets` along
 *      with the six 六官, so an on-duty `wisteria` row is no longer a fallback;
 *   4. that refusal names the reachable Sessions it saw, and delivers nothing;
 *   5. resolving to the caller itself is `leaderless_self` (no self-send);
 *   6. an explicit `to` wins over the default and goes straight there;
 *   7. "self" is not a recipient value: it is refused outright;
 *   8. a `latest` that lands on the caller is refused, never quietly stepped
 *      over to the next-newest peer;
 *
 * These go through the registered tool (not `core.sendLeader`) on purpose: the
 * chain only counts if the tool reaches it. Every case asserts that delivery
 * actually happened — `delivered` is only filled by the target Agent's
 * `followup()`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { rmSync } from 'node:fs';

import { createChiefCore } from '../../lib/chief/core.js';
import { mainBrainPath } from '../../lib/chief/main-brain.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

// Never let a test read or write the real DSH_HOME.
isolateDshHome();

/** One live Session row in the shape `core.rows()` reads. */
function row(sessionId, preset) {
  return {
    sessionId,
    cwd: 'C:/w',
    title: sessionId,
    running: false,
    projections: { values: { agentPreset: { ver: 1, seq: 1, val: preset } } },
  };
}

/** Build a core over a fixed Session listing, with the presets tools registered. */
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
  const send = () => {
    const found = regs.find((entry) => entry.name === 'mps_send');
    assert.ok(found, 'mps_send must be registered');
    return found.definition;
  };
  return { core, delivered, send };
}

/** The execution context of one Session. */
const execAs = (sessionId, preset) => ({
  agent: { id: sessionId, session: { header: { agentPreset: preset } } },
  signal: undefined,
});

test('1. an omitted to sends to the caller’s leader and really delivers', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  const value = await send().execute({ message: '汇报 1' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, true);
  assert.equal(value.sessionId, 's-chief');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-chief']);
  assert.equal(value.resolved?.source, 'leader');
  const text = send().output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /resolved via leader/u, 'the receipt says which rule chose the recipient');
});

test('2. a leaderless caller falls back to the main-brain pointer', async () => {
  const { delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')], { mainBrainId: 's-chief' });
  const value = await send().execute({ message: '汇报 2' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, true);
  assert.equal(value.sessionId, 's-chief');
  assert.equal(value.resolved?.source, 'mainbrain');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-chief']);
});

test('3. an empty pointer no longer falls back to a wisteria row', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')], { mainBrainId: 's-ignored' });
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', invoked: true });
  // `normalizeConfig` heals an empty pointer, so clear it after construction to
  // model the state the fallback actually reads.
  core.config.mainBrainId = '';
  const value = await send().execute({ message: '汇报 3' }, execAs('s-dev', 'prunus'));
  // 3.34.7: with the preset list empty the wisteria row is not a candidate, and a
  // refusal is the honest answer — never a silent retarget to a preset seat.
  assert.equal(value.delivered, false);
  assert.equal(value.code, 'leaderless_no_leader');
  assert.deepEqual(delivered, [], 'nothing was delivered to the wisteria row');
});

test('4. a Session with no leader and no main brain gets a refusal naming candidates', async () => {
  const { core, delivered, send } = harness([row('s-dev', 'prunus'), row('s-pe', 'prunus')]);
  core.config.mainBrainId = '';
  await core.rosterTouch({ sessionId: 's-pe', invoked: true });
  const value = await send().execute({ message: '汇报 4' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, false);
  assert.equal(value.code, 'leaderless_no_leader');
  assert.match(value.note, /mps_send/u, 'the note says how to pick a target');
  assert.match(value.note, /s-pe/u, 'the note names the reachable Sessions it saw');
  assert.deepEqual(delivered, [], 'a refusal must not deliver anything');
});

test('5. resolving to the caller itself is a refusal, never a self-send', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria')], { mainBrainId: 's-chief' });
  core.config.mainBrainId = 's-chief';
  const value = await send().execute({ message: '汇报 5' }, execAs('s-chief', 'wisteria'));
  assert.equal(value.delivered, false);
  assert.equal(value.code, 'leaderless_self');
  assert.deepEqual(delivered, []);
});

test('6. an explicit to wins over the default', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus'), row('s-peer', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-peer', createdBy: 's-chief', invoked: true });
  const value = await send().execute({ to: 's-peer', message: '直达' }, execAs('s-dev', 'prunus'));
  assert.equal(value.delivered, true);
  assert.equal(value.sessionId, 's-peer');
  assert.equal(value.resolved, undefined, 'an explicit target is not reported as a resolution');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-peer']);
});

test('7. "self" is not a recipient value', async () => {
  const { delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')]);
  await assert.rejects(
    () => send().execute({ to: 'self', message: '发给自己' }, execAs('s-dev', 'prunus')),
    (err) => err?.code === 'self_send_disabled',
    '"self" names the one target a delivery may not reach',
  );
  assert.deepEqual(delivered, [], 'a refusal must not call any target agent');
});

test('8. a latest that lands on the caller is refused, not stepped over', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });

  // The ledger accepts a from === to record (participants are a Set, there is
  // no reflexivity check). 2.3.0: that record is still "the last thing I said",
  // so `latest` names the caller and the send is refused — it is never quietly
  // redirected to the next-newest peer behind the caller's back.
  core.ledger.record({
    threadId: 'th-self',
    hop: 1,
    messageId: 'm-self',
    fromId: 's-dev',
    toId: 's-dev',
    at: 1_760_000_000_000,
    maxHops: 4,
  });

  assert.equal(core.ledger.lastPeer('s-dev').sessionId, 's-dev', 'the newest record names the caller');
  await assert.rejects(
    () => send().execute({ to: 'latest', message: '接着上次' }, execAs('s-dev', 'prunus')),
    (err) => err?.code === 'self_send_disabled',
    'a latest that lands on the caller is a refusal, not a guess',
  );
  assert.deepEqual(delivered, [], 'a refusal must not call any target agent');
});

test('9. an explicit to naming the caller is refused, with no delivery and no ledger entry', async () => {
  const { core, delivered, send } = harness([row('s-dev', 'prunus'), row('s-peer', 'prunus')]);
  await core.rosterTouch({ sessionId: 's-dev', invoked: true });
  await core.rosterTouch({ sessionId: 's-peer', invoked: true });
  // A witness record: if the refused send wrote anything, it would be newer and
  // lastPeer would stop naming the peer.
  core.ledger.record({
    threadId: 'th-witness',
    hop: 1,
    messageId: 'm-witness',
    fromId: 's-peer',
    toId: 's-dev',
    at: 1_760_000_000_000,
    maxHops: 4,
  });

  await assert.rejects(
    () => send().execute({ to: 's-dev', message: '发给自己' }, execAs('s-dev', 'prunus')),
    (err) => err?.code === 'self_send_disabled',
    'an explicit self target must be rejected, not resolved',
  );
  assert.deepEqual(delivered, [], 'a refusal must not call the target agent');
  assert.equal(core.ledger.lastPeer('s-dev')?.messageId, 'm-witness', 'a refusal writes nothing to the ledger');
});

test('10. 3.9.3: `force` is gone, and a self target is refused without it', async () => {
  const { delivered, send } = harness([row('s-dev', 'prunus')]);
  // The parameter that used to raise the hop budget (and, once, to slip past the
  // self-send guard) is no longer declared at all.
  await send().execute({ to: 's-dev', message: '发给自己', force: true }, execAs('s-dev', 'prunus')).then(
    () => assert.fail('a retired parameter must not sneak a self-send through'),
    (err) => assert.match(String(err?.message ?? err), /"force" is not a declared property/u),
  );
  await assert.rejects(
    () => send().execute({ to: 's-dev', message: '发给自己' }, execAs('s-dev', 'prunus')),
    (err) => err?.code === 'self_send_disabled',
    'without the parameter the guard still refuses a self target',
  );
  assert.deepEqual(delivered, [], 'the target agent must not be called');
});

test('11. a leader that resolves to the caller is refused, with no fallback to the main brain', async () => {
  const { core, delivered, send } = harness([row('s-chief', 'wisteria'), row('s-dev', 'prunus')], { mainBrainId: 's-chief' });
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  // A self-referential row: the recorded author is the Session itself.
  core.roster.upsert({ sessionId: 's-dev', createdBy: 's-dev', state: 'active' });

  await assert.rejects(
    () => send().execute({ message: '汇报' }, execAs('s-dev', 'prunus')),
    (err) => err?.code === 'self_send_disabled',
    'leader resolving to the caller is refused; the main brain is not a fallback for it',
  );
  assert.deepEqual(delivered, [], 'nothing was delivered — not to the caller, not to the chief');
});
