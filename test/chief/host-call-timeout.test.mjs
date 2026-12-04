/**
 * 3.6.2 — a Host question without an answer must not hang the caller, and a
 * listing must not aim its whole page at the Host at once.
 *
 * Why this file exists: a third-party report said `mps_send` never returned. The
 * interrupt path already bounded its wait for the target to go idle, but three
 * awaits on the delivery path had no deadline at all — `resolveAgent` before the
 * message is touched, `resolveAgent` again when resuming a cold target, and
 * `store.flush` after it. A Host that stops answering at any of those makes a
 * tool call that never comes back, which is indistinguishable from one that is
 * still working. And the listing asked about every row of the page at once: 40
 * rows means 40 concurrent `resolveAgent` calls aimed at the Host that is
 * usually the reason someone is listing in the first place.
 *
 * Every test here drives the real `send()` / `list()` path against a Host double
 * that answers late, answers wrong, or never answers at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };
const DEADLINE = 600;

/** A promise that never settles — what a wedged Host looks like from here. */
function never() {
  return new Promise(() => {});
}

function makeAgent() {
  return {
    id: 's-target',
    status: 'idle',
    session: { id: 's-target' },
    inbox: {
      nextTurn: [],
      nextStep: [],
      append(target, message) { (target === 'next-step' ? this.nextStep : this.nextTurn).push(message); },
      prepend(target, message) { (target === 'next-step' ? this.nextStep : this.nextTurn).unshift(message); },
      remove() { return false; },
      clear() { this.nextTurn = []; this.nextStep = []; },
      splice() { return []; },
    },
    followup(message) { this.delivered = [...(this.delivered ?? []), message]; },
    cancel() { this.status = 'idle'; },
    async whenIdle() { this.status = 'idle'; },
  };
}

/**
 * Host double whose `resolveAgent` and `flush` are supplied by the test, so each
 * one can wedge, fail, or answer.
 */
function makeHost(options = {}) {
  const agent = makeAgent();
  const warnings = [];
  const ctx = {
    sessionController: {
      async list() {
        return { items: options.rows ?? [{ sessionId: 's-target', cwd: 'C:/work', origin: 'user' }] };
      },
      resolveAgent(id) {
        return options.resolveAgent === undefined ? Promise.resolve({ agent }) : options.resolveAgent(id, agent);
      },
    },
    get(name) {
      if (name === 'sessions') {
        return {
          // 0.5.0: a row with nothing attached is answered "not running"
          // without a Host hop, so a test that wants the Host asked has to
          // present its rows as attached.
          get: (id) => (id === 's-target' ? agent.session : (options.attached === true ? { id } : undefined)),
          flush: options.flush ?? (() => Promise.resolve()),
        };
      }
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
    on() {},
    logger: { warn: (...args) => warnings.push(args.join(' ')), info() {} },
  };
  const config = {
    persistState: false,
    audit: false,
    hostCallTimeoutMs: DEADLINE,
    sendInterrupt: false,
    sendWaitSeconds: 0,
    ...options.config,
  };
  const core = createChiefCore({
    ctx,
    config,
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, agent, warnings };
}

test('a resolveAgent that never answers refuses the send instead of hanging it', async () => {
  const { core, agent } = makeHost({ resolveAgent: () => never() });
  const started = Date.now();
  await assert.rejects(
    () => core.send({ to: 's-target', message: 'hello', sender: CALLER }),
    (error) => {
      assert.equal(error.code, 'E_TARGET_UNREACHABLE', 'the caller must learn what happened, not wait');
      assert.match(
        error.message,
        /the target was not modified; retrying is safe but costs one more hop/u,
        'the refusal has to say the target is untouched and what a retry costs (3.6.3)',
      );
      assert.doesNotMatch(error.message, /nothing was sent/u, 'the hop was recorded, so "nothing was sent" overclaims');
      return true;
    },
  );
  assert.ok(Date.now() - started < DEADLINE * 6, 'the deadline, not the Host, ended this call');
  assert.equal(agent.delivered, undefined, 'nothing may be delivered after the Host went quiet');
});

test('a resolveAgent that fails is still reported as its own failure', async () => {
  const boom = Object.assign(new Error('controller exploded'), { code: 'E_CONTROLLER' });
  const { core } = makeHost({ resolveAgent: () => Promise.reject(boom) });
  await assert.rejects(
    () => core.send({ to: 's-target', message: 'hello', sender: CALLER }),
    (error) => {
      assert.equal(error.code, 'delivery_failed', 'a Host failure keeps its own path');
      assert.match(error.message, /controller exploded/u, 'the original reason must survive');
      assert.notEqual(error.code, 'E_TARGET_UNREACHABLE', 'a real failure must not be relabelled as a timeout');
      return true;
    },
  );
});

test('a flush that never answers only warns: the message has already landed', async () => {
  const { core, agent, warnings } = makeHost({ flush: () => never() });
  const receipt = await core.send({ to: 's-target', message: 'hello', sender: CALLER });
  assert.equal(receipt.delivered, true, 'a delivery already admitted stays delivered');
  assert.equal(agent.delivered?.length, 1, 'the target really did get the message');
  assert.ok(
    warnings.some((line) => line.includes('flush failed') && line.includes('no answer within')),
    `expected a timed-out flush warning, got: ${JSON.stringify(warnings)}`,
  );
});

test('a listing asks the Host about at most four rows at a time', async () => {
  let inFlight = 0;
  let peak = 0;
  const rows = Array.from({ length: 12 }, (_, index) => ({
    sessionId: `s-${index}`,
    cwd: 'C:/work',
    origin: 'user',
    updatedAt: 1_700_000_000_000 - index,
  }));
  const { core } = makeHost({
    rows,
    attached: true,
    resolveAgent: async (id) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      inFlight -= 1;
      return { agent: { id, status: 'idle', session: { id } } };
    },
  });
  const page = await core.list({ limit: 12, selfId: 's-caller' });
  assert.equal(page.returned, 12, 'a bounded listing still returns every row');
  assert.ok(peak <= 4, `the Host must not be asked about more than 4 rows at once, saw ${peak}`);
  assert.ok(peak >= 2, `the bound must still allow concurrency, saw ${peak}`);
});
