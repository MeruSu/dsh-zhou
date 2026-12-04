/**
 * Regression test: the subagent notice must be injected **once** per Session.
 *
 * Field evidence (2026-11-29, session `c468ec48`): one subagent creation wrote
 * the role/history pair four times (seq 4/5, 6/7, 8/9, 10/11) — the history card
 * is the parent's whole hand-off (~500 KB), so the child paid for it four times.
 * The kernel reaches `agents.create` more than once per child while an
 * activation settles, so the injection has to be idempotent per Session.
 *
 * Run directly (`node test\chief\subagent-notice-once.test.mjs`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installSubagentNotice } from '../../lib/chief/handoff.js';

/** A fake agents service whose create() records injects per Session. */
function fakeServices() {
  const injects = [];
  const agents = {
    async create(options) {
      const sessionId = options?.sessionId ?? 'session-child-1';
      const agent = {
        inject: (message) => injects.push({ sessionId, kind: message.source.kind }),
        session: { header: { id: sessionId } },
      };
      return { agent, sessionId };
    },
  };
  const subagents = {
    startActivation: (spec) => Promise.resolve(spec),
  };
  return { agents, subagents, injects };
}

/** A ctx stub good enough for installSubagentNotice. */
function fakeCtx(services) {
  return {
    get: (name) => (name === 'agents' ? services.agents : name === 'subagents' ? services.subagents : undefined),
    on: () => () => {},
    effect: (fn) => {
      fn();
    },
    logger: { info: () => {}, warn: () => {} },
  };
}

test('the same Session is annotated once, however often create() runs', async () => {
  const services = fakeServices();
  const ctx = fakeCtx(services);
  const core = { home: undefined, sessionStore: { get: () => undefined }, sessionsApi: undefined };
  installSubagentNotice(ctx, core);
  // Re-installing must not stack a second wrapper.
  installSubagentNotice(ctx, core);

  const meta = { origin: 'subagent', isSeeded: false };
  await services.agents.create({ sessionId: 'session-repeat', meta });
  await services.agents.create({ sessionId: 'session-repeat', meta });
  await services.agents.create({ sessionId: 'session-repeat', meta });

  const roleCards = services.injects.filter((row) => row.kind === 'subagent-role' && row.sessionId === 'session-repeat');
  assert.equal(roleCards.length, 1, 'four creates of one Session must produce exactly one role card');

  // A different child still gets its own card.
  await services.agents.create({ sessionId: 'session-other', meta });
  const other = services.injects.filter((row) => row.kind === 'subagent-role' && row.sessionId === 'session-other');
  assert.equal(other.length, 1);
});

test('non-subagents and seeded forks are left alone', async () => {
  const services = fakeServices();
  const ctx = fakeCtx(services);
  installSubagentNotice(ctx, { home: undefined, sessionStore: { get: () => undefined } });
  await services.agents.create({ sessionId: 'session-plain', meta: { origin: 'session' } });
  await services.agents.create({ sessionId: 'session-seeded', meta: { origin: 'subagent', isSeeded: true } });
  assert.deepEqual(services.injects, []);
});
