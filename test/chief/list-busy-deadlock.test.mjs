// 3.3.3: "is this Session busy?" must never be asked about the caller.
//
// Why this exists (2026-12-03): a user passed `query` to `mps_list` and the
// Agent stopped moving — not crashed, stopped. `list()` asks the Host about
// every row on the page, including the caller, and the caller's own answer
// ("has your turn ended?") cannot arrive until the turn doing the asking ends.
// That is not a slow call, it is a deadlock: the listing waits for the Session
// whose turn is waiting for the listing.
//
// The fake Host below makes that literal: `resolveAgent` for the caller returns
// a promise that never settles, exactly like a Host that answers only at the end
// of the turn. Two things must hold:
//   * the caller's own row is answered locally, so the listing never waits on
//     that promise — measured on the clock, not hoped for;
//   * every other question is raced against a deadline, so one unresponsive
//     answer cannot hold the whole listing hostage.
//
// The reverse proof is the last test: the SAME host, with the caller listed as
// an ordinary row, takes the whole deadline. So if the local answer were taken
// away, every call would land in that second shape — which is the hang.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = 's-lead';
const PEER = 's-peer';
const SILENT = 's-silent'; // the Host fails this one outright
const HANG = 's-hang'; // the Host never answers about this one

/** How long a listing may take when only answerable rows are asked. */
const FAST_MS = 1000;
/** The deadline the core races each Host answer against. */
const DEADLINE_MS = 1500;

/**
 * A Host whose `resolveAgent` never settles for the caller — and, when
 * `hangPeer` is set, for one ordinary row as well.
 * @param {{hangPeer?: boolean}} [options] - which rows the Host stays silent on.
 */
function makeHost({ hangPeer = false } = {}) {
  const ids = hangPeer ? [CALLER, PEER, SILENT, HANG] : [CALLER, PEER, SILENT];
  const items = ids.map((sessionId, index) => ({
    sessionId,
    running: false,
    agentAvailable: true,
    cwd: 'C:\\WorkSpace\\DeveloperPrunus',
    updatedAt: 1_700_000_000_000 - index * 1000,
    projections: { values: { agentPreset: 'prunus', title: sessionId } },
  }));
  const ctx = {
    sessionController: {
      async list() {
        return { items };
      },
      resolveAgent(sessionId) {
        // The deadlock, made literal: asking the caller can only be answered
        // when its turn ends, so the promise never settles.
        if (sessionId === CALLER) return new Promise(() => {});
        if (hangPeer && sessionId === HANG) return new Promise(() => {});
        if (sessionId === SILENT) return Promise.reject(new Error('host exploded'));
        return Promise.resolve({
          agent: { id: sessionId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
        });
      },
    },
    get(name) {
      // 0.5.0: only an ATTACHED Session is asked about; this double attaches
      // every listed row so the Host still gets the questions these tests are
      // about.
      if (name === 'sessions') return { get: (id) => (ids.includes(id) ? { id } : undefined), list: () => [] };
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  for (const id of ids) {
    core.roster.upsert({ sessionId: id, title: id, preset: 'prunus', state: 'active', createdBy: '', description: '' });
  }
  return core;
}

/** Run `work` and report how long it took, in milliseconds. */
const timed = async (work) => {
  const startedAt = Date.now();
  const value = await work;
  return { value, ms: Date.now() - startedAt };
};

test('the caller row is answered locally, so listing does not wait on itself', async () => {
  const core = makeHost();
  const { value, ms } = await timed(core.list({ selfId: CALLER, limit: 10 }));
  assert.equal(value.sessions.length, 3, 'every row is listed');
  const self = value.sessions.find((row) => row.sessionId === CALLER);
  assert.equal(self.busy, true, 'the caller is busy: it is inside this very call');
  assert.ok(
    ms < FAST_MS,
    `listing must not ask the Host about the caller (took ${ms}ms; the ${DEADLINE_MS}ms deadline means the local answer was skipped)`,
  );
});

test('a row the Host never answers falls back to its snapshot instead of holding the listing', async () => {
  const core = makeHost({ hangPeer: true });
  const { value, ms } = await timed(core.list({ selfId: CALLER, limit: 10 }));
  assert.equal(value.sessions.length, 4, 'a silent Host does not truncate the listing');
  const hang = value.sessions.find((row) => row.sessionId === HANG);
  // 0.5.0: the deadline winning no longer means "the snapshot says idle" — it
  // means nobody knows, and the row says so.
  assert.equal(hang.busy, false, 'an unanswered question is not a yes');
  assert.equal(hang.busyStale, true, 'the row must carry "the Host did not answer"');
  assert.ok(ms >= DEADLINE_MS - 100, `the deadline must actually have fired (took ${ms}ms)`);
  assert.ok(ms < DEADLINE_MS + 1500, `the deadline must fire once, not stall (took ${ms}ms)`);
});

test('a Host that throws still yields a listing, with that row marked unknown', async () => {
  const core = makeHost();
  const { value } = await timed(core.list({ selfId: CALLER, limit: 10 }));
  const silent = value.sessions.find((row) => row.sessionId === SILENT);
  // 0.5.0: a rejection is an answer too — "I could not tell you", never "idle".
  assert.equal(silent.busy, false, 'a rejected answer is not a crash');
  assert.equal(silent.busyStale, true, 'a rejected answer must be reported as unknown');
});

test('listSessions answers the viewer locally too', async () => {
  const core = makeHost();
  const { value, ms } = await timed(core.listSessions({ viewer: { sessionId: CALLER } }));
  assert.ok(Array.isArray(value.entries), 'the hierarchy listing is produced');
  assert.ok(
    ms < FAST_MS,
    `the hierarchy listing must not wait on the viewer either (took ${ms}ms)`,
  );
});

test('reach: without the local answer the same host costs the whole deadline', async () => {
  // No selfId: the caller is an ordinary row, so the Host is asked about it and
  // only the deadline saves the call. This is the shape that hung `mps_list`.
  const core = makeHost();
  const { value, ms } = await timed(core.list({ limit: 10 }));
  assert.equal(value.sessions.length, 3);
  assert.ok(ms >= DEADLINE_MS - 100, `without the shortcut the caller must cost the deadline (took ${ms}ms)`);
});

test('late answers never surface as unhandled rejections', async () => {
  const seen = [];
  const onUnhandled = (error) => seen.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    const core = makeHost({ hangPeer: true });
    await core.list({ selfId: CALLER, limit: 10 });
    await new Promise((resolve) => setTimeout(resolve, DEADLINE_MS + 300));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(seen, [], 'a promise that loses the race is still observed');
});
