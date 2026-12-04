/**
 * 0.5.0 — the busy question in `mps_list` is asked once per row, in bounded
 * batches, and "the Host did not answer" stays "unknown" all the way out.
 *
 * Measured on the real 163-Session roster before this change: one
 * `listSessions({limit: 50})` cost 648 Host hops with a peak of 162 in flight —
 * two passes over every row, each pass asking `resolveAgent()` and then the
 * activity waterfall, all of them at once. Three things have to hold now:
 *
 *   1. one pass: every row is asked once, never twice (no subs second pass);
 *   2. bounded: peak in-flight questions never exceeds `LIST_QUESTION_CONCURRENCY`;
 *   3. a Session with nothing attached is answered without asking at all —
 *      `resolveAgent()` RESUMES a cold Session, which is where the seconds went;
 *   4. a question that times out is `null`, is NOT re-asked through the
 *      waterfall, and reaches the payload as `busyStale`, not as "idle".
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CONCURRENCY = 4;

/**
 * Build a roster of `count` rows and a Host double that counts every question.
 *
 * @param {object} [options] - test knobs.
 * @param {number} [options.count] - how many Sessions the Host lists.
 * @param {(id: string) => boolean} [options.attached] - which ones are live.
 * @param {(id: string) => 'idle'|'running'|'hang'} [options.answer] - what resolveAgent says.
 * @param {(id: string) => 'none'|'busy'|'hang'} [options.activity] - what the waterfall says.
 */
function makeHost({ count = 163, attached = () => true, answer = () => 'idle', activity = () => 'none', author = () => '' } = {}) {
  const state = {
    resolveCalls: 0,
    resolveInFlight: 0,
    resolvePeak: 0,
    waterfallCalls: 0,
    waterfallInFlight: 0,
    waterfallPeak: 0,
    waterfallById: new Map(),
  };
  const items = [];
  for (let index = 0; index < count; index += 1) {
    const sessionId = `s-${index}`;
    const parent = author(sessionId);
    items.push({
      sessionId,
      cwd: 'C:/work',
      origin: 'user',
      title: `t${index}`,
      running: false,
      ...parent === '' ? {} : { parentSessionId: parent, parentSession: parent },
    });
  }
  const ctx = {
    sessionController: {
      async list() { return { items }; },
      async resolveAgent(id) {
        state.resolveCalls += 1;
        state.resolveInFlight += 1;
        state.resolvePeak = Math.max(state.resolvePeak, state.resolveInFlight);
        const verdict = answer(id);
        try {
          if (verdict === 'hang') {
            // Never settles: the core's 1.5 s deadline has to win.
            await new Promise(() => {});
          }
          await new Promise((resolve) => { setTimeout(resolve, 0); });
          return { agent: { id, status: verdict === 'running' ? 'running' : 'idle' } };
        } finally {
          state.resolveInFlight -= 1;
        }
      },
    },
    async waterfall(type, input) {
      assert.equal(type, 'workspace/session-activity');
      state.waterfallCalls += 1;
      state.waterfallInFlight += 1;
      state.waterfallPeak = Math.max(state.waterfallPeak, state.waterfallInFlight);
      state.waterfallById.set(input.sessionId, (state.waterfallById.get(input.sessionId) ?? 0) + 1);
      try {
        const verdict = activity(input.sessionId);
        if (verdict === 'hang') await new Promise(() => {});
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        return verdict === 'busy' ? [{ kind: 'turn' }] : [];
      } finally {
        state.waterfallInFlight -= 1;
      }
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => (attached(id) ? { id } : undefined) };
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, state };
}

test('163 rows cost one question each, never two', async () => {
  const { core, state } = makeHost({ count: 163, activity: () => 'busy' });
  const listing = await core.listSessions({ limit: 50 });
  assert.equal(state.resolveCalls, 163, 'resolveAgent must be asked once per row');
  assert.equal(state.waterfallCalls, 163, 'the waterfall must be asked once per row');
  // The old code asked all 163 twice (648 = 163×2 + 161×2 on the real roster);
  // the new ceiling is 2 questions per row, and that is only reached when every
  // Agent answered "not running".
  assert.ok(state.resolveCalls + state.waterfallCalls <= 2 * 163);
  assert.equal(listing.activityScope, 'all');
  assert.equal(listing.busyUnknown, 0);
  assert.equal(listing.entries[0].busy, true);
  assert.equal(listing.entries[0].busyStale, false);
});

test('peak in flight never exceeds the concurrency limit', async () => {
  const { core, state } = makeHost({ count: 163, activity: () => 'none' });
  await core.listSessions({ limit: 50 });
  assert.ok(state.resolvePeak <= CONCURRENCY, `resolveAgent peak ${state.resolvePeak} exceeded ${CONCURRENCY}`);
  assert.ok(state.waterfallPeak <= CONCURRENCY, `waterfall peak ${state.waterfallPeak} exceeded ${CONCURRENCY}`);
});

test('a Session with nothing attached is never asked', async () => {
  const { core, state } = makeHost({
    count: 10,
    attached: (id) => id === 's-3',
    activity: () => 'none',
  });
  const listing = await core.listSessions({ limit: 50 });
  assert.equal(state.resolveCalls, 1, 'only the attached Session may be resolved');
  assert.equal(listing.entries.find((row) => row.sessionId === 's-3').busy, false);
  // Nothing attached cannot be running, and it is not "unknown" either.
  assert.equal(listing.busyUnknown, 0);
});

test('a timed-out question is unknown, not idle, and is not re-asked', async () => {
  const { core, state } = makeHost({
    count: 2,
    attached: () => true,
    answer: (id) => (id === 's-1' ? 'hang' : 'idle'),
    activity: () => 'none',
  });
  const listing = await core.listSessions({ limit: 50 });
  const stale = listing.entries.find((row) => row.sessionId === 's-1');
  assert.equal(stale.busy, false);
  assert.equal(stale.busyStale, true, 'the row must say its busy answer is not a fact');
  assert.equal(state.waterfallById.get('s-1') ?? 0, 0, 'an unanswered question must not be asked a second way');
  assert.equal(state.waterfallById.get('s-0'), 1);
  assert.equal(listing.busyUnknown, 1);
});

test('unknown counts as unknown in the subs bucket', async () => {
  const { core } = makeHost({
    count: 3,
    attached: () => true,
    answer: (id) => (id === 's-1' ? 'hang' : 'idle'),
    activity: () => 'none',
    // s-1 and s-2 hang off s-0; s-1 never answers.
    author: (id) => (id === 's-1' || id === 's-2' ? 's-0' : ''),
  });
  const listing = await core.listSessions({ limit: 50, includeSubagents: true });
  const parent = listing.entries.find((row) => row.sessionId === 's-0');
  assert.equal(parent.subs.total, 2);
  assert.equal(parent.subs.busy, 0);
  assert.equal(parent.subs.unknown, 1);
});

test('isRunning answers null on a timeout and false without a Host hop', async () => {
  const { core, state } = makeHost({ count: 2, attached: (id) => id === 's-0', answer: () => 'hang' });
  assert.equal(await core.isRunning('s-9'), false, 'unattached: answered without asking');
  assert.equal(state.resolveCalls, 0);
  assert.equal(await core.isRunning('s-0'), null, 'timeout: unknown, never "idle"');
});
