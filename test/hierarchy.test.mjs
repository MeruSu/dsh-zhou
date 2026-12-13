import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { createChiefCore } from '../lib/chief/core.js';
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/chief/config.js';
import { clampRootLevel, makeHierarchy } from '../lib/chief/tree.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const ROOT = 's-root';
const MAID = 's-maid';
const MAID2 = 's-maid2';
const DEV = 's-dev';
const DEV2 = 's-dev2';
const GHOST = 's-ghost';

/**
 * A Host stub for the hierarchy paths.
 *
 * `list()` returns the rows every resolution walks; `resolveAgent()` hands back
 * an Agent whose three delivery methods record what they were given, so a test
 * can prove both the addressing decision and the delivery that followed.
 */
function makeHost(overrides = {}) {
  const state = { clock: 1_700_000_000_000, handlers: new Map(), delivered: [], rows: [], archived: [], warnings: [] };
  const agentFor = (id) => ({
    id,
    inbox: { nextTurn: [], nextStep: [] },
    session: { id, snapshotEvents: () => [] },
    followup(message) {
      state.delivered.push({ id, mode: 'followup', message });
    },
    steer(message) {
      state.delivered.push({ id, mode: 'steer', message });
    },
    inject(message) {
      state.delivered.push({ id, mode: 'inject', message });
    },
  });
  state.rows = [
    { sessionId: ROOT, title: 'root', projections: { values: { agentPreset: 'chief', title: 'root' } }, cwd: 'C:\\root' },
    { sessionId: MAID, title: 'assistant', projections: { values: { agentPreset: 'maid', title: 'assistant' } }, cwd: 'C:\\maid' },
    { sessionId: MAID2, title: 'assistant-2', projections: { values: { agentPreset: 'maid', title: 'assistant-2' } }, cwd: 'C:\\maid2' },
    { sessionId: DEV, title: 'worker', projections: { values: { agentPreset: 'dev', title: 'worker' } }, cwd: 'C:\\dev' },
    { sessionId: DEV2, title: 'worker-2', projections: { values: { agentPreset: 'dev', title: 'worker-2' } }, cwd: 'C:\\dev2' },
    // A record whose transcript never started: the UI cannot open it, so the
    // listing must not offer it either.
    { sessionId: GHOST, title: 'ghost', blank: true, projections: { values: { agentPreset: 'dev', title: 'ghost' } }, cwd: 'C:\\ghost' },
  ];
  const ctx = {
    sessionController: {
      async list() {
        return { items: state.rows };
      },
      async resolveAgent(sessionId) {
        return { agent: agentFor(sessionId) };
      },
      async prompt(input) {
        state.delivered.push({ id: input.sessionId, mode: 'prompt', input });
      },
      async create({ sessionId }) {
        return { sessionId };
      },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      if (name === 'workspaceRegistry') return { archivedSessionIds: state.archived };
      return undefined;
    },
    on(event, handler) {
      const list = state.handlers.get(event) ?? [];
      list.push(handler);
      state.handlers.set(event, list);
    },
    logger: { warn(message) { state.warnings.push(message); }, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: ROOT, ...overrides },
    logger: ctx.logger,
    clock: () => state.clock,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, name, preset] of [
    [ROOT, 'root', 'chief'],
    [MAID, 'assistant', 'maid'],
    [MAID2, 'assistant-2', 'maid'],
    [DEV, 'worker', 'dev'],
    [DEV2, 'worker-2', 'dev'],
  ]) {
    // A delegated Session carries the author that opened it; the tree reads that, not the row.
    core.roster.upsert({ sessionId: id, title: name, preset, state: 'active', createdBy: preset === 'dev' ? MAID : ROOT });
  }
  return { core, state };
}

/** Deliver one report, returning the receipt. */
function report(core, { from, level, to, message = 'status?' }) {
  return core.sendLeader({ message, to, sender: { id: from }, callerLevel: level });
}

test('rootLevel defaults to 3 and a level is rootLevel plus the ancestor depth', () => {
  assert.equal(DEFAULT_CONFIG.rootLevel, 3);
  // 3.34.7: the six 六官 presets left the bundle, so no shipped preset is a
  // main-brain seat any more — the pointer decides, and the list is empty.
  assert.deepEqual([...DEFAULT_CONFIG.mainBrainPresets], []);
  // 2.9.0: the listing shows everybody unless told otherwise; only the exact word
  // \\hierarchy\\ narrows it, so a typo fails open instead of hiding Sessions.
  assert.equal(DEFAULT_CONFIG.listVisibility, 'all');
  assert.equal(normalizeConfig({}).listVisibility, 'all');
  assert.equal(normalizeConfig({ listVisibility: 'hierarchy' }).listVisibility, 'hierarchy');
  assert.equal(normalizeConfig({ listVisibility: 'hierarchic' }).listVisibility, 'all');
  // Only the number moves: 1–9 accepted, anything else is a typo to correct.
  // 0 is refused on purpose (3.1.0): only the main brain reads 0, and it reads
  // it from its identity, never from a configured number.
  assert.equal(clampRootLevel(1), 1);
  assert.equal(clampRootLevel(9), 9);
  assert.equal(clampRootLevel(0), 3);
  assert.equal(clampRootLevel(-1), 3);
  assert.equal(clampRootLevel(10), 3);
  assert.equal(clampRootLevel('4'), 3);
  assert.equal(normalizeConfig({ rootLevel: 0 }).rootLevel, 3);
  assert.equal(normalizeConfig({ rootLevel: 5 }).rootLevel, 5);
  assert.deepEqual(normalizeConfig({ mainBrainPresets: [' a ', 'a', '', 3, 'b'] }).mainBrainPresets, ['a', 'b']);
  // 3.34.7: an empty list is a real answer ("no preset is a main brain"), not a
  // hole to be filled with a shipped default.
  assert.deepEqual(normalizeConfig({ mainBrainPresets: [] }).mainBrainPresets, []);
});

test('height is the walk from the tree root, not a preset property', () => {
  const ids = ['r', 'a', 'b', 'c'];
  const tree = makeHierarchy({
    rootLevel: 3,
    ids,
    authorOf: (id) => ({ r: '', a: 'r', b: 'a', c: 'b' })[id] ?? '',
    isKnown: (id) => ids.includes(id),
  });
  assert.equal(tree.levelOf('r'), 3);
  assert.equal(tree.levelOf('a'), 4);
  assert.equal(tree.levelOf('c'), 6);
  assert.equal(tree.ancestorDepthOf('c'), 3);
  assert.equal(tree.heightOf('r'), 3);
  assert.equal(tree.rootOf('c'), 'r');
  const place = tree.visibilityFor('b');
  assert.deepEqual(Object.keys(place).sort(), ['ancestorDepth', 'height', 'level', 'rootId', 'treeId', 'visibleIds']);
  assert.equal(place.rootId, place.treeId);
  // b sees its own subtree and everyone above it, nothing beside it.
  assert.deepEqual([...place.visibleIds].sort(), ['a', 'b', 'c', 'r']);
});

test('list_session carries level, leader, busy and subordinates for every row', async () => {
  const { core } = makeHost();
  const value = await core.listSessions({});
  assert.equal(value.shown, 5);
  // A row's `name` is its title (the roster name field is retired, 1.4.0).
  const byTitle = new Map(value.entries.map((row) => [row.name, row]));
  const root = byTitle.get('root');
  const maid = byTitle.get('assistant');
  const dev = byTitle.get('worker');
  // ROOT is the configured main brain in this fixture, so it reads 0 by identity
  // and its own subtree continues from 0 (3.2.3): maid 1, dev 2.
  assert.equal(root.level, 0);
  assert.equal(root.leader, '');
  assert.equal(maid.level, 1);
  assert.equal(maid.leader, ROOT);
  assert.equal(dev.level, 2);
  assert.equal(dev.leader, MAID);
  assert.equal(dev.busy, false);
  assert.equal(dev.targetable, true);
  assert.equal(dev.cwd, 'C:\\dev');
  for (const field of ['name', 'sessionId', 'preset', 'level', 'leader', 'domain', 'description', 'state', 'busy', 'targetable', 'cwd', 'lastInvokedAt', 'lastActivityAt', 'addedAt', 'subordinates']) {
    assert.ok(field in dev, `row has ${field}`);
  }
  // `subordinates` carries the derived direct reports' titles, never a stored name.
  assert.ok(root.subordinates.includes('assistant'));
  assert.ok(maid.subordinates.includes('worker'));
});

test('addressing: sessionId, unique name substring, ambiguous name, and the implied leader', async () => {
  const { core, state } = makeHost();
  const byId = await report(core, { from: DEV, level: 5, to: MAID });
  assert.equal(byId.sessionId, MAID);
  // "assist" is a substring of both assistants' titles: the call must refuse and list them.
  await assert.rejects(() => report(core, { from: DEV2, level: 5, to: 'assist' }), /matches 2 Sessions by title-contains/u);
  const byTitle = await report(core, { from: DEV2, level: 5, to: 'root' });
  assert.equal(byTitle.sessionId, ROOT);
  const implied = await report(core, { from: DEV, level: 5 });
  assert.equal(implied.sessionId, MAID);
  assert.equal(state.delivered.at(-1).id, MAID);
});

test('hierarchy rules: upward reports resolve the leader chain and level never limits reach', async () => {
  const { core } = makeHost();
  assert.equal((await report(core, { from: DEV, level: 2, to: MAID })).level, 1);
  assert.equal((await report(core, { from: MAID, level: 4, to: ROOT })).level, 0);
  // 2026-11-30: a report may address any Session it can resolve — peers, subordinates
  // and the chief included. Level no longer decides delivery, only who the default is.
  assert.equal((await report(core, { from: DEV, level: 5, to: DEV2 })).sessionId, DEV2);
  assert.equal((await report(core, { from: MAID, level: 4, to: MAID2 })).sessionId, MAID2);
  assert.equal((await report(core, { from: ROOT, level: 0, to: MAID })).sessionId, MAID);
});

test('2.9.0: every caller sees every Session, whatever the tree says', async () => {
  const { core, state } = makeHost();
  // A second tree: the point of this test is that it is NOT hidden any more.
  state.rows.push(
    { sessionId: 's-other', title: 'other', projections: { values: { agentPreset: 'dev', title: 'other' } }, cwd: 'C:\\other' },
  );
  const ids = (list) => list.entries.map((row) => row.sessionId).sort();
  const everyone = [DEV, DEV2, MAID, MAID2, ROOT, 's-other'].sort();
  // The reason the narrow rule was wrong: the Sessions people need are siblings
  // on another tree, and there was no way to ask for them.
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: ROOT }, limit: 100 })), everyone);
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: MAID }, limit: 100 })), everyone);
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: DEV }, limit: 100 })), everyone);
  // Even a caller whose own row is not in the table sees the table: failing open
  // is the decision, because failing closed is what made people route around it.
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: 's-stranger' }, limit: 100 })), everyone);
});

test('listVisibility:hierarchy still restores the narrow rule when asked for', async () => {
  const { core, state } = makeHost({ listVisibility: 'hierarchy' });
  state.rows.push(
    { sessionId: 's-other', title: 'other', projections: { values: { agentPreset: 'dev', title: 'other' } }, cwd: 'C:\\other' },
  );
  const ids = (list) => list.entries.map((row) => row.sessionId).sort();
  // chief's view: its own subtree plus the OTHER tree's root — roots see each
  // other, but not the other tree's interior.
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: ROOT }, limit: 100 })), [DEV, DEV2, MAID, MAID2, ROOT, 's-other'].sort());
  // maid's view: its subtree (dev, dev2), plus every Session ABOVE it — root at
  // level 3, and the other tree's root. Its sibling maid2 is NOT visible.
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: MAID }, limit: 100 })), [DEV, DEV2, MAID, ROOT, 's-other'].sort());
  // a leaf: itself plus the whole chain above, including its tree's root.
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: DEV }, limit: 100 })), [DEV, MAID, MAID2, ROOT, 's-other'].sort());
  // a caller whose own row is not in the table sees nothing at all (fail-closed).
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: 's-stranger' }, limit: 100 })), []);
});

test('two roots see each other, and neither sees the other tree’s interior', () => {
  const ids = ['a', 'a-kid', 'a-grandkid', 'b', 'b-kid'];
  const tree = makeHierarchy({
    rootLevel: 3,
    ids,
    authorOf: (id) => ({ a: '', 'a-kid': 'a', 'a-grandkid': 'a-kid', b: '', 'b-kid': 'b' })[id] ?? '',
    isKnown: (id) => ids.includes(id),
  });
  const seen = (id) => [...tree.visibilityFor(id).visibleIds].sort();
  // Both directions, deliberately: a one-way assertion would pass on a bug that
  // only widens the top of one tree.
  assert.ok(seen('a').includes('b'), 'root a sees root b');
  assert.ok(seen('b').includes('a'), 'root b sees root a');
  assert.deepEqual(seen('a'), ['a', 'a-grandkid', 'a-kid', 'b']);
  assert.deepEqual(seen('b'), ['a', 'b', 'b-kid']);
  // The interior of the other tree stays out of reach, and that is the point:
  // seeing every root is not seeing everything.
  assert.ok(!seen('a').includes('b-kid'));
  assert.ok(!seen('b').includes('a-kid'));
  // A leaf still sees its own chain, the sibling subtree's leaf (a higher level
  // is a shallower ancestor, whatever tree it lives in) and every root.
  assert.deepEqual(seen('a-grandkid'), ['a', 'a-grandkid', 'a-kid', 'b', 'b-kid']);
});

test('the new visibility is never less than half the old one, except at a lone root', () => {
  // The 2.4.0 acceptance line, in the shape it was written in: measure what the
  // 2.3.0 formula (subtree + strictly higher levels) would have shown, and make
  // sure the new formula did not collapse anyone's view. A lone root is the one
  // deliberate loser: it used to see only its own tree, now it also sees the
  // other roots, so its count is 1 + (number of trees), never fewer.
  const ids = ['root1', 'mid1', 'leaf1', 'leaf1b', 'root2', 'mid2', 'leaf2', 'solo'];
  const tree = makeHierarchy({
    rootLevel: 3,
    ids,
    authorOf: (id) => ({
      root1: '', mid1: 'root1', leaf1: 'mid1', 'leaf1b': 'mid1',
      root2: '', mid2: 'root2', leaf2: 'mid2', solo: '',
    })[id] ?? '',
    isKnown: (id) => ids.includes(id),
  });
  const rootCount = ids.filter((id) => tree.leaderOf(id) === '').length;
  const oldCount = (id) => {
    const mine = tree.levelOf(id);
    const subtree = tree.subtreeOf(id);
    const above = ids.filter((other) => !subtree.includes(other) && tree.levelOf(other) < mine);
    return subtree.length + above.length;
  };
  for (const id of ids) {
    const now = tree.visibilityFor(id).visibleIds.length;
    const before = oldCount(id);
    if (before === 1) {
      // A lone root (its own tree, nobody above it) is the only place the new
      // formula is allowed to disagree in the other direction: it now sees the
      // other trees' roots too, so its count is the number of trees.
      assert.equal(now, rootCount, `${id} is a lone root and sees all ${rootCount} roots`);
      continue;
    }
    assert.ok(now >= before / 2, `${id} keeps at least half its old view (${now} vs ${before})`);
  }
  // Nobody lost anything at all in this shape — the half rule is the floor, not
  // the target.
  for (const id of ids) assert.ok(tree.visibilityFor(id).visibleIds.includes(id));
});

test('a temp Session reports to its creator, and to nobody when the user made it', async () => {
  const { core, state } = makeHost();
  state.rows.push(
    { sessionId: 's-temp-a', title: 'temp-a', projections: { values: { agentPreset: 'temp', title: 'temp-a' } }, cwd: 'C:\\temp' },
    { sessionId: 's-temp-b', title: 'temp-b', projections: { values: { agentPreset: 'temp', title: 'temp-b' } }, cwd: 'C:\\temp' },
  );
  core.roster.upsert({ sessionId: 's-temp-a', name: 'temp-a', preset: 'temp', createdBy: MAID });
  core.roster.upsert({ sessionId: 's-temp-b', name: 'temp-b', preset: 'temp' });
  const listed = await core.listSessions({});
  const a = listed.entries.find((row) => row.sessionId === 's-temp-a');
  const b = listed.entries.find((row) => row.sessionId === 's-temp-b');
  assert.equal(a.level, 2);
  assert.equal(a.leader, MAID);
  // The user opened temp-b by hand, so nobody recorded a creator for it: it is
  // a root of its own tree. The empty address is "no edge", never "level 0".
  assert.equal(b.leader, '');
  assert.equal(b.level, 3, 'a root outside the main brain starts at rootLevel');
});

test('a second tree’s root sits at rootLevel, and its child one step below', async () => {
  const { core, state } = makeHost();
  state.rows.push(
    { sessionId: 's-orphan', title: 'orphan', projections: { values: { agentPreset: 'dev', title: 'orphan' } }, cwd: 'C:\\orphan' },
    { sessionId: 's-orphan-child', title: 'orphan-child', projections: { values: { agentPreset: 'dev', title: 'orphan-child' } }, cwd: 'C:\\orphan' },
  );
  core.roster.upsert({ sessionId: 's-orphan', title: 'orphan', preset: 'dev', state: 'active', createdBy: '' });
  core.roster.upsert({ sessionId: 's-orphan-child', title: 'orphan-child', preset: 'dev', state: 'active', createdBy: 's-orphan' });
  const listed = await core.listSessions({});
  const orphan = listed.entries.find((row) => row.sessionId === 's-orphan');
  const child = listed.entries.find((row) => row.sessionId === 's-orphan-child');
  assert.equal(orphan.leader, '', 'no invented superior');
  assert.equal(orphan.level, 3, 'the tree’s own root starts at rootLevel');
  // 2.4.0: every row has a place, so `leaderless` is never true.
  assert.equal(orphan.leaderless, false);
  assert.equal(child.leader, 's-orphan');
  assert.equal(child.level, 4, 'one step below its own root');
});

test('rootLevel only moves the numbers — the shape stays the new one', async () => {
  const { core } = makeHost({ rootLevel: 1 });
  const listed = await core.listSessions({});
  const root = listed.entries.find((row) => row.sessionId === ROOT);
  const maid = listed.entries.find((row) => row.sessionId === MAID);
  const dev = listed.entries.find((row) => row.sessionId === DEV);
  assert.equal(root.level, 0);
  assert.equal(maid.level, 1);
  assert.equal(dev.level, 2);
  // 2.9.0: the numbers moved, and no view was narrowed along with them — a lower
  // rootLevel must never read as a smaller listing.
  const ids = (list) => list.entries.map((row) => row.sessionId).sort();
  assert.deepEqual(ids(await core.listSessions({ viewer: { sessionId: MAID }, limit: 100 })), [DEV, DEV2, MAID, MAID2, ROOT].sort());
});

test('list_session mirrors only UI-visible Sessions and pages the rest', async () => {
  const { core, state } = makeHost();
  state.rows.push(
    { sessionId: 's-sub', title: 'subagent', projections: { values: { agentPreset: 'dev', title: 'subagent' } }, cwd: 'C:\\dev', header: { delegationDepth: 1, parentSession: DEV } },
    { sessionId: 's-probe', title: 'probe', projections: { values: { agentPreset: 'dev' } }, cwd: '' },
    { sessionId: 's-old', title: 'archived', projections: { values: { agentPreset: 'dev', title: 'archived' } }, cwd: 'C:\\old' },
  );
  state.archived.push('s-old');
  const ids = (list) => list.entries.map((row) => row.sessionId);
  // A subagent is real work but not a conversation the user can open, so the
  // listing leaves it out unless asked; with includeSubagents it is listed under
  // the conversation that spawned it. A probe with no working directory and an
  // archived row are never listed.
  const all = await core.listSessions({ limit: 100, includeSubagents: true });
  assert.deepEqual([...ids(all)].sort(), [DEV, DEV2, MAID, MAID2, ROOT, 's-sub'].sort());
  assert.equal(all.total, 6);
  const sub = all.entries.find((row) => row.sessionId === 's-sub');
  assert.equal(sub.origin, 'subagent');
  assert.equal(sub.parent, DEV);
  assert.equal(all.entries.find((row) => row.sessionId === DEV).subs.total >= 1, true);

  const topOnly = await core.listSessions({ includeSubagents: false, limit: 100 });
  assert.deepEqual([...ids(topOnly)].sort(), [DEV, DEV2, MAID, MAID2, ROOT].sort());
  assert.equal(topOnly.total, 5);

  // Default (no includeSubagents at all) is the same top-level-only view.
  const byDefault = await core.listSessions({ limit: 100 });
  assert.deepEqual(ids(byDefault).sort(), ids(topOnly).sort());
  assert.equal(byDefault.total, 5);

  const paged = await core.listSessions({ limit: 2, includeSubagents: true });
  assert.equal(paged.total, 6);
  assert.equal(paged.shown, 2);

  const maids = await core.listSessions({ preset: 'maid' });
  assert.deepEqual(ids(maids).sort(), [MAID, MAID2].sort());

  const roots = await core.listSessions({ level: 0 });
  assert.deepEqual(ids(roots), [ROOT]);

  const inMaid2 = await core.listSessions({ workspace: 'maid2' });
  assert.deepEqual(ids(inMaid2), [MAID2]);

  const withArchived = await core.listSessions({ includeArchived: true, limit: 100 });
  assert.ok(ids(withArchived).includes('s-old'));
});

test('an ask records the asking Session as the creator of its side Session', async () => {
  const { core } = makeHost();
  const receipt = await core.ask({ to: MAID, prompt: 'what now?', sender: { id: DEV } });
  const entry = core.roster.entries.get(receipt.sessionId);
  assert.ok(entry, 'the side Session is on the roster');
  assert.equal(entry.createdBy, DEV);
});

test('a record with no transcript is never listed as a Session', async () => {
  const { core } = makeHost();
  const listed = await core.listSessions({ includeArchived: true, limit: 100 });
  assert.equal(listed.entries.some((row) => row.sessionId === GHOST), false);
  assert.ok(listed.entries.some((row) => row.sessionId === DEV), 'real Sessions stay listed');
});

test('a hand-made Session is a root of its own tree, even after someone writes to it', async () => {
  const { core, state } = makeHost();
  // The user opened this one by hand in the UI: no author anywhere. `mps_send`
  // then touches a roster row for it (`addedBy` only) — a row alone must not be
  // read as "someone created this", or the first reply would invent a parent.
  state.rows.push({
    sessionId: 's-handmade',
    title: '手开的一个会话',
    projections: { values: { agentPreset: 'temp', title: '手开的一个会话' } },
    cwd: 'C:\\handmade',
  });
  await report(core, { from: ROOT, level: 0, to: 's-handmade' });
  const entry = core.roster.entries.get('s-handmade');
  assert.ok(entry, 'the delivery did leave a row');
  assert.equal(entry.createdBy, '');

  const listed = await core.listSessions({});
  const handmade = listed.entries.find((row) => row.sessionId === 's-handmade');
  // A reply leaves a roster row, but nobody recorded a creator for it: the
  // address is empty. An empty address is "no edge", so it is a tree root.
  assert.equal(handmade.leader, '');
  assert.equal(handmade.level, 3);
  assert.equal(handmade.leaderless, false);
});

test('a createdBy cycle is cut, warned about once, and never hangs the walk', async () => {
  const { core, state } = makeHost();
  state.rows.push(
    { sessionId: 's-a', title: 'a', projections: { values: { agentPreset: 'dev', title: 'a' } }, cwd: 'C:\\a' },
    { sessionId: 's-b', title: 'b', projections: { values: { agentPreset: 'dev', title: 'b' } }, cwd: 'C:\\b' },
  );
  core.roster.upsert({ sessionId: 's-a', title: 'a', preset: 'dev', state: 'active', createdBy: 's-b' });
  core.roster.upsert({ sessionId: 's-b', title: 'b', preset: 'dev', state: 'active', createdBy: 's-a' });
  const listed = await core.listSessions({ limit: 100 });
  const a = listed.entries.find((row) => row.sessionId === 's-a');
  const b = listed.entries.find((row) => row.sessionId === 's-b');
  assert.ok(a && b, 'both rows are still listed');
  // The walk stops at the edge it has already seen and cuts it there: the node
  // where the loop closes becomes a root, the other sits one step below.
  assert.deepEqual([a.leader, b.leader].sort(), ['', 's-b']);
  assert.equal(a.level, b.level + 1);
  assert.equal(state.warnings.filter((line) => /cycle/u.test(line)).length, 1, 'one warning, not one per walk');
});

test('the main brain comes from the configured preset list when no pointer exists', async () => {
  const { state } = makeHost();
  const ctx = {
    sessionController: { async list() { return { items: state.rows }; } },
    get() { return undefined; },
    on() {},
  };
  // A home with no mainbrain.json: an earlier makeHost() wrote the pointer for
  // `s-root` into the shared temp home, and that file would decide here.
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(previousHome, 'no-pointer');
  try {
  // No pointer: the owner has explicitly listed `wisteria` as a candidate seat,
  // so the preset list decides. The shipped list is empty since 3.34.7 — this
  // case is now the "an owner opted in" path, not the out-of-the-box one.
  const plain = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainPresets: ['wisteria'] },
    logger: { warn() {}, info() {} },
    persist: false,
  });
  plain.attach(ctx);
  plain.roster.upsert({ sessionId: 's-wist', title: 'wist', preset: 'wisteria', state: 'active' });
  plain.roster.upsert({ sessionId: 's-chief2', title: 'c2', preset: 'chief', state: 'active' });
  // wisteria comes first in the configured list, so it wins over the chief row. A
  // Session with no recorded author has no leader, so the report falls through to it.
  assert.equal((await plain.resolveDefaultRecipient('s-nobody')).sessionId, 's-wist');

  // Nothing on duty: the refusal names the candidate presets the caller configured.
  // A third home keeps the pointer `plain` just wrote out of this core's way.
  process.env.DSH_HOME = join(previousHome, 'no-pointer-empty');
  const empty = createChiefCore({
    ctx: { sessionController: { async list() { return { items: [] }; } }, get() { return undefined; }, on() {} },
    config: { persistState: false, mainBrainPresets: ['wisteria'] },
    logger: { warn() {}, info() {} },
    persist: false,
  });
  empty.attach({ sessionController: { async list() { return { items: [] }; } }, get() { return undefined; }, on() {} });
  const miss = await empty.resolveDefaultRecipient('s-nobody');
  assert.equal(miss.ok, false);
  assert.equal(miss.code, 'leaderless_no_leader');
  assert.match(miss.note, /wisteria/u);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test('3.1.0: the main brain reads 0 by identity, and rootLevel never produces a second 0', () => {
  const ids = ['brain', 'brain-kid', 'solo-root', 'solo-kid'];
  const edges = { brain: '', 'brain-kid': 'brain', 'solo-root': '', 'solo-kid': 'solo-root' };
  const build = (rootLevel) => makeHierarchy({
    rootLevel,
    mainBrainId: 'brain',
    ids,
    authorOf: (id) => edges[id] ?? '',
    isKnown: (id) => ids.includes(id),
  });
  // Default scale: the main brain 0, its own subtree counted from there, and every
  // other tree root at rootLevel.
  const plain = build(undefined);
  assert.equal(plain.rootLevel, 3);
assert.deepEqual(ids.map((id) => plain.levelOf(id)), [0, 1, 3, 4]);
  // The 0 is the identity's, not the configuration's: a wildly configured scale
  // moves every other number and leaves the main brain at 0.
  const wide = build(5);
  assert.equal(wide.levelOf('brain'), 0, 'the main brain is 0 whatever rootLevel says');
assert.equal(wide.levelOf('brain-kid'), 1, 'the main brain subtree counts from 0, whatever rootLevel says');
  assert.equal(wide.levelOf('solo-root'), 5, 'another tree root reads rootLevel');
  assert.equal(wide.levelOf('solo-kid'), 6);
  // 0 cannot be configured at all, so nothing else can ever land on the main
  // brain's number: the clamp treats it as a typo and falls back.
  assert.equal(clampRootLevel(0), 3);
  assert.equal(build(0).rootLevel, 3);
  assert.equal(build(0).levelOf('solo-root'), 3, 'a configured 0 cannot put a second Session at 0');
});

test('3.1.0: a tree root matching leaderPattern reads 1, and its subtree counts from there', () => {
  const ids = ['brain', 'brain-kid', 'lead-root', 'lead-kid', 'lead-grandkid', 'plain-root'];
  const edges = {
    brain: '', 'brain-kid': 'brain',
    'lead-root': '', 'lead-kid': 'lead-root', 'lead-grandkid': 'lead-kid',
    'plain-root': '',
  };
  const tree = makeHierarchy({
    rootLevel: 3,
    mainBrainId: 'brain',
    isLeadRoot: (id) => id === 'lead-root',
    ids,
    authorOf: (id) => edges[id] ?? '',
    isKnown: (id) => ids.includes(id),
  });
  assert.equal(tree.levelOf('lead-root'), 1, 'a lead tree root reads 1');
  assert.equal(tree.levelOf('lead-kid'), 2, 'its own children read 1 + depth');
  assert.equal(tree.levelOf('lead-grandkid'), 3);
  // The lead rule is a property of the root, not of every row: a Session inside
  // some other tree is never promoted to 1 by its own name.
  assert.equal(tree.levelOf('plain-root'), 3);
assert.equal(tree.levelOf('brain-kid'), 1, 'the main brain’s own subtree counts from 0');
});
