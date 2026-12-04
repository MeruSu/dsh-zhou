import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const CHIEF = 's-chief';
const MAID = 's-maid';
const DEV_A = 's-dev-a';
const DEV_B = 's-dev-b';
const SUB = 's-sub';
const OUTSIDE = 's-outside';
const OUTSIDE_CHILD = 's-outside-child';
const OUTSIDE_GRAND = 's-outside-grand';

/**
 * A, the visibility contract (2.4.0, kept as the `hierarchy` mode in 2.9.0):
 *
 * - `level = rootLevel + how many Sessions sit above you` (rootLevel defaults to 3);
 * - everybody sees their own subtree plus every row ABOVE them in the tree
 *   (`level < mine`), and nothing else — no preset is exempt any more, so a
 *   chief does not see a second tree;
 * - a caller whose own row cannot be read fails CLOSED (nothing listed);
 * - subagents are left out by default and listed only when
 *   `includeSubagents: true` is passed;
 * - `subs` counts the whole roster regardless of what the caller can see.
 *
 * Since 2.9.0 this is OPT-IN: the default is `listVisibility: 'all'`, where every
 * caller sees every row and the tree is display information only. The last test
 * in this file pins that default, so the trade stays visible in the code.
 */
function makeHost(overrides = {}) {
  const state = { rows: [], archived: [] };
  const row = (id, preset, extra = {}) => ({
    sessionId: id,
    title: id,
    cwd: 'C:\\' + id,
    projections: { values: { agentPreset: preset, title: id } },
    ...extra,
  });
  state.rows = [
    row(CHIEF, 'chief'),
    row(MAID, 'maid'),
    row(DEV_A, 'dev'),
    row(DEV_B, 'dev'),
    // A subagent inherits its parent's workspace, so it may come without a cwd.
    row(SUB, 'dev', { cwd: '', header: { delegationDepth: 1, parentSession: DEV_A } }),
    // A second tree, opened by hand: its rows are not the chief's business.
    row(OUTSIDE, 'dev'),
    row(OUTSIDE_CHILD, 'dev'),
    row(OUTSIDE_GRAND, 'dev'),
  ];
  const ctx = {
    sessionController: {
      async list() {
        return { items: state.rows };
      },
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, inbox: { nextTurn: [], nextStep: [] } } };
      },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      if (name === 'workspaceRegistry') return { archivedSessionIds: state.archived };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    // These tests pin the `hierarchy` mode. Since 2.9.0 the default is `all`
    // (everybody sees everybody); the narrow rule is still here as an option, so
    // it keeps its own tests instead of disappearing with the default.
    config: { persistState: false, mainBrainId: CHIEF, listVisibility: 'hierarchy', ...overrides },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, name, preset, createdBy] of [
    [CHIEF, 'chief', 'chief', ''],
    [MAID, 'maid', 'maid', CHIEF],
    [DEV_A, 'dev-a', 'dev', MAID],
    [DEV_B, 'dev-b', 'dev', MAID],
    [SUB, 'sub', 'dev', DEV_A],
    [OUTSIDE, 'outside', 'dev', ''],
    [OUTSIDE_CHILD, 'outside-child', 'dev', OUTSIDE],
    [OUTSIDE_GRAND, 'outside-grand', 'dev', OUTSIDE_CHILD],
  ]) {
    core.roster.upsert({ sessionId: id, name, preset, state: 'active', createdBy });
  }
  return { core };
}

const ids = (list) => list.entries.map((entry) => entry.sessionId).sort();
const viewer = (sessionId) => ({ sessionId });

test('the chief sees its own subtree and the other root — but not the other tree’s interior', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ limit: 100, includeSubagents: true, viewer: viewer(CHIEF) });
  // 2.4.0: roots see each other, so OUTSIDE (the second tree's root) is here;
  // its children are not, because a root's band above it is empty.
  assert.deepEqual(ids(listed), [CHIEF, MAID, DEV_A, DEV_B, OUTSIDE, SUB].sort());
  assert.equal(listed.total, 6);

  const sub = listed.entries.find((entry) => entry.sessionId === SUB);
  assert.equal(sub.origin, 'subagent');
  assert.equal(sub.parent, DEV_A);
  assert.equal(sub.leader, DEV_A);
  assert.equal(listed.entries.find((entry) => entry.sessionId === DEV_A).subs.total, 1);
  // Whole-roster count: the maid has two direct reports (dev-a, dev-b).
  assert.equal(listed.entries.find((entry) => entry.sessionId === MAID).subs.total, 2);
});

test('a maid below the chief sees her subtree plus every row above her', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ limit: 100, includeSubagents: true, viewer: viewer(MAID) });
  // Above a level-1 row: only the main brain (0), plus every tree root. The other
  // tree's children are not above her, so they stay out.
  assert.deepEqual(ids(listed), [CHIEF, MAID, DEV_A, DEV_B, OUTSIDE, SUB].sort());
  assert.equal(listed.total, 6);
});

test('a dev sees its own subtree plus everything above it — never a sibling tree branch below', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ limit: 100, includeSubagents: true, viewer: viewer(DEV_A) });
  // 3.2.3: the main brain reads 0 and its own subtree continues from 0, so the maid
  // is 1 and a dev is 2. "Above" a dev is therefore only the chief and the maid; the
  // other tree contributes its root alone. SUB comes in as its own subtree.
  assert.deepEqual(
    ids(listed),
    [CHIEF, DEV_A, MAID, OUTSIDE, SUB].sort(),
  );
  assert.match(listed.note, /Visible to you: 5 of 8 row\(s\)/u);
});

test('subs stays a whole-roster fact even when the caller cannot see the rows', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ limit: 100, viewer: viewer(DEV_A) });
  const maid = listed.entries.find((entry) => entry.sessionId === MAID);
  // dev-a sees the maid but the maid's count is the real one.
  assert.equal(maid.subs.total, 2);
});

test('a caller whose own row cannot be read fails closed to an empty list', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ limit: 100, viewer: viewer('s-unknown') });
  assert.deepEqual(ids(listed), []);
  assert.match(listed.note, /fail-closed/u);
});

test('2026-12-02: subagent rows are left out by default and listed only on request', async () => {
  const { core } = makeHost();
  // Default: a subagent is not a conversation the user can open, so it is noise.
  const byDefault = await core.listSessions({ limit: 100, viewer: viewer(CHIEF) });
  assert.deepEqual(ids(byDefault), [CHIEF, MAID, DEV_A, DEV_B, OUTSIDE].sort());
  assert.equal(byDefault.total, 5);

  // Asked for: they come back, under the conversation that spawned them.
  const asked = await core.listSessions({ limit: 100, includeSubagents: true, viewer: viewer(CHIEF) });
  assert.deepEqual(ids(asked), [CHIEF, MAID, DEV_A, DEV_B, OUTSIDE, SUB].sort());
  assert.equal(asked.total, 6);

  const refused = await core.listSessions({ limit: 100, includeSubagents: false, viewer: viewer(CHIEF) });
  assert.deepEqual(ids(refused), [CHIEF, MAID, DEV_A, DEV_B, OUTSIDE].sort());
});

test('a hand-opened root keeps parent empty and leader "" — no invented superior', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ limit: 100, viewer: viewer(OUTSIDE) });
  const outside = listed.entries.find((entry) => entry.sessionId === OUTSIDE);
  assert.equal(outside.parent, '');
  assert.equal(outside.leader, '');
  // 2.4.0: every row has a place in one tree, so `leaderless` is always false.
  assert.equal(outside.leaderless, false);
  // A root is rootLevel (default 3), never 1 and never 0.
  assert.equal(outside.level, 3);
});

test('the tool passes the caller identity through to the listing', async () => {
  const { core } = makeHost();
  const registered = [];
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
    get: () => undefined,
  };
  registerTools(ctx, core);
  const tool = registered.find((definition) => definition.name === 'mps_list');
  const devExec = {
    agent: { id: DEV_A, session: { header: { agentPreset: 'dev' }, snapshotEvents: () => [] } },
  };

  // No argument means no subagent rows: the tool must not fall back to the old
  // "include unless told otherwise" shape.
  const devDefault = await tool.execute({ limit: 100 }, devExec);
  assert.deepEqual(
    devDefault.entries.map((entry) => entry.sessionId).sort(),
    [CHIEF, DEV_A, MAID, OUTSIDE].sort(),
  );

  const devValue = await tool.execute({ limit: 100, include_subagents: true }, devExec);
  assert.deepEqual(
    devValue.entries.map((entry) => entry.sessionId).sort(),
    [CHIEF, DEV_A, MAID, OUTSIDE, SUB].sort(),
  );

  const chiefExec = {
    agent: { id: CHIEF, session: { header: { agentPreset: 'chief' }, snapshotEvents: () => [] } },
  };
  const chiefValue = await tool.execute({ limit: 100, include_subagents: true }, chiefExec);
  // 2.4.0: the chief also sees the second tree's root.
  assert.equal(chiefValue.total, 6);
});

// 1.3.5: the listing no longer carries `level`, so the note must not explain it.
// A note describing a field that is not in the payload only misleads the reader.
test('the listing note no longer explains level', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ limit: 100, viewer: viewer(CHIEF) });
  assert.doesNotMatch(listed.note, /Levels count generations/u);
  assert.match(listed.note, /newest activity first/u);
  // The core row still carries `level` for `mps_whoami` / `mps_set_info`; the
  // listing tool strips it in its projection (test/list-leader-root).
});

/**
 * 2.9.0 — the DEFAULT is `all`, and the last test says so in the one shape that
 * matters: a caller that cannot see a sibling tree branch cannot work with it.
 */
test('the default listing shows every Session, including the other tree', async () => {
  const { core } = makeHost({ listVisibility: 'all' });
  const listed = await core.listSessions({ limit: 100, viewer: viewer(DEV_A) });
  assert.deepEqual(
    listed.entries.map((entry) => entry.sessionId).sort(),
    [CHIEF, DEV_A, DEV_B, MAID, OUTSIDE, OUTSIDE_CHILD, OUTSIDE_GRAND].sort(),
  );
  // The hierarchy is still there — it just stopped deciding who may look.
  const dev = listed.entries.find((entry) => entry.sessionId === DEV_A);
  assert.equal(dev.level, 2, 'the level is still computed, it just no longer hides rows');
  assert.equal(dev.leader, MAID, 'the tree is unchanged — only its power to hide rows is gone');
});
