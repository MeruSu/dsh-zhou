/**
 * `<DSH_HOME>/storages/session-layout.json` — the level ruler outside the package.
 *
 * 3.1.0 moved `rootLevel` out of `cordis.patch.yml` because that file belongs to
 * the package and an upgrade rewrites it. The file wins, the preset config is the
 * fallback, the built-in default 3 is the last resort — and a file that exists but
 * cannot be used is a warning, never a failed start.
 *
 * 3.11.1: one read answers both settings. `readLayout` returns the raw facts
 * (`rootLevel`, `leaderPattern`, and every reason they were rejected) and
 * `resolveLayout` turns one such read into the ruler plus the predicate plus the
 * warnings, so the number and the pattern can never disagree.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { effectiveRootLevel, layoutPath, leaderMatcher, readLayout, readLeaderPattern, resolveLayout } from '../lib/chief/layout.js';
import { makeHierarchy } from '../lib/chief/tree.js';
import { createChiefCore } from '../lib/chief/core.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
isolateDshHome();

/** A throwaway `<DSH_HOME>` with a `storages/` directory. */
function sandbox(files = {}) {
  const home = mkdtempSync(join(tmpdir(), 'meru-layout-'));
  mkdirSync(join(home, 'storages'), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(home, 'storages', name), text, 'utf8');
  }
  return home;
}

function fileWith(text) {
  return layoutPath(sandbox({ 'session-layout.json': text }));
}

test('the layout path is <DSH_HOME>/storages/session-layout.json', () => {
  assert.equal(layoutPath('C:\\home'), join('C:\\home', 'storages', 'session-layout.json'));
});

test('a missing layout file is the normal case, not an error', () => {
  const layout = readLayout(layoutPath(sandbox()));
  assert.equal(layout.ok, false);
  assert.deepEqual(layout.reasons, ['missing']);
  assert.equal(layout.rootLevel, null);
  assert.equal(layout.leaderPattern, null);
});

test('one read reports both settings', () => {
  const layout = readLayout(fileWith('{"rootLevel": 1, "leaderPattern": "lead"}'));
  assert.equal(layout.ok, true);
  assert.deepEqual(layout.reasons, []);
  assert.equal(layout.rootLevel, 1);
  assert.equal(layout.leaderPattern, 'lead');
});

test('a file that names neither setting is fine, it just names nothing', () => {
  const layout = readLayout(fileWith('{"somethingElse": 1}'));
  assert.equal(layout.ok, true);
  assert.deepEqual(layout.reasons, []);
  assert.equal(layout.rootLevel, null);
  assert.equal(layout.leaderPattern, null);
});

test('a bad key is named by key, and the file itself still reads', () => {
  // 3.11.1: an unusable `rootLevel` no longer makes the whole file unusable —
  // a valid `leaderPattern` next to it must still take effect.
  const level = readLayout(fileWith('{"rootLevel": 0, "leaderPattern": "lead"}'));
  assert.equal(level.ok, true);
  assert.deepEqual(level.reasons, ['invalid:rootLevel']);
  assert.equal(level.rootLevel, null);
  assert.equal(level.leaderPattern, 'lead');

  const pattern = readLayout(fileWith('{"rootLevel": 5, "leaderPattern": "(["}'));
  assert.equal(pattern.ok, true);
  assert.deepEqual(pattern.reasons, ['invalid:leaderPattern']);
  assert.equal(pattern.rootLevel, 5);
  assert.equal(pattern.leaderPattern, null);
});

test('out-of-band values are reported, never thrown', () => {
  for (const text of ['{"rootLevel": 12}', '{"rootLevel": -1}', '{"rootLevel": "0"}', '{"rootLevel": 1.5}']) {
    const layout = readLayout(fileWith(text));
    assert.equal(layout.ok, true, text);
    assert.deepEqual(layout.reasons, ['invalid:rootLevel'], text);
    assert.equal(layout.rootLevel, null, text);
  }
  for (const [text, reason] of [['{"rootLevel":', 'parse'], ['[0]', 'shape'], ['null', 'shape']]) {
    const layout = readLayout(fileWith(text));
    assert.equal(layout.ok, false, text);
    assert.deepEqual(layout.reasons, [reason], text);
    assert.equal(layout.rootLevel, null, text);
  }
});

test('precedence: the file wins, then the preset config, then the default 3', () => {
  const withFile = sandbox({ 'session-layout.json': '{"rootLevel": 1}' });
  assert.deepEqual(
    pick(effectiveRootLevel({ config: 5, file: layoutPath(withFile) })),
    { rootLevel: 1, source: 'session-layout.json' },
  );

  const empty = sandbox();
  assert.deepEqual(
    pick(effectiveRootLevel({ config: 5, file: layoutPath(empty) })),
    { rootLevel: 5, source: 'config' },
  );
  assert.deepEqual(
    pick(effectiveRootLevel({ file: layoutPath(empty) })),
    { rootLevel: 3, source: 'default' },
  );
  // An out-of-band config is a typo too: the documented default stands.
  assert.deepEqual(
    pick(effectiveRootLevel({ config: 12, file: layoutPath(empty) })),
    { rootLevel: 3, source: 'default' },
  );
});

test('an unusable file falls back to the config and carries a warning', () => {
  const effective = effectiveRootLevel({ config: 4, file: fileWith('{"rootLevel": -1}') });
  assert.equal(effective.rootLevel, 4);
  assert.equal(effective.source, 'config');
  assert.match(effective.note, /unusable rootLevel/u);
  assert.match(effective.note, /rootLevel 4/u);
  // A broken file also falls back, and says which reason it was.
  const broken = effectiveRootLevel({ config: 4, file: fileWith('{"rootLevel":') });
  assert.equal(broken.rootLevel, 4);
  assert.match(broken.note, /unusable \(parse\)/u);
  // A missing file says nothing: that is the normal case, not a problem to report.
  assert.equal(effectiveRootLevel({ config: 4, file: layoutPath(sandbox()) }).note, '');
});

test('one read feeds the ruler, the pattern and the warnings together', () => {
  const resolved = resolveLayout({ config: 3, file: fileWith('{"rootLevel": 0, "leaderPattern": "(["}') });
  // Both keys are unusable, so both fall back — from the same read.
  assert.equal(resolved.rootLevel, 3);
  assert.equal(resolved.leaderPattern, 'lead');
  assert.equal(resolved.matchLeader('session-lead-1', ''), true);
  assert.equal(resolved.matchLeader('session-x', 'Night Lead'), true);
  assert.equal(resolved.matchLeader('session-x', '审计'), false);
  assert.equal(resolved.warnings.length, 2, resolved.warnings.join(' | '));
  assert.ok(resolved.warnings.some((line) => /unusable rootLevel/u.test(line)));
  assert.ok(resolved.warnings.some((line) => /unusable leaderPattern/u.test(line)));
  // A missing file produces no warnings at all.
  assert.deepEqual(resolveLayout({ config: 3, file: layoutPath(sandbox()) }).warnings, []);
});

test('resolveLayout asks for the file once, however many settings it needs', () => {
  let reads = 0;
  const snapshot = { ok: true, reasons: [], path: 'memory', rootLevel: 4, leaderPattern: 'lead' };
  const resolved = resolveLayout({ config: 3, read: () => { reads += 1; return snapshot; } });
  assert.equal(reads, 1, 'one read serves the ruler and the pattern');
  assert.equal(resolved.rootLevel, 4);
  assert.equal(resolved.leaderPattern, 'lead');
  assert.equal(resolved.matchLeader('s-lead-1', ''), true);
});

test('the core and the graph resolve the layout once, and never read one setting separately', () => {
  const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1'));
  for (const [name, file] of [['lib/chief/core.js', ['lib', 'chief', 'core.js']], ['graph-host.js', ['graph-host.js']]]) {
    const source = readFileSync(join(here, '..', ...file), 'utf8');
    assert.match(source, /resolveLayout\(/u, `${name} must resolve the layout through one call`);
    // Reading either setting on its own is what 3.11.1 removed: two reads of the
    // same small file per list, and two snapshots that could disagree.
    assert.doesNotMatch(source, /readLeaderPattern\(/u, `${name} must not read the leader pattern separately`);
    assert.doesNotMatch(source, /effectiveRootLevel\(/u, `${name} must not resolve the ruler separately`);
  }
});

test('a core started in a home with rootLevel 5 numbers the tree 5 / 6 / 7', async () => {
  const home = sandbox({ 'session-layout.json': '{"rootLevel": 5}' });
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const core = coreFor();
    const listed = await core.listSessions({ caller: 's-root' });
    const levelOf = (id) => listed.entries.find((entry) => entry.sessionId === id)?.level;
    assert.equal(levelOf('s-root'), 5);
    assert.equal(levelOf('s-child'), 6);
    assert.equal(levelOf('s-grand'), 7);
    // The core reports where the number came from, so mps_info/whoami can tell.
    assert.equal(core.layoutRootLevel, 5);
    assert.equal(core.layoutSource, 'session-layout.json');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test('a tree root whose id matches leaderPattern reads 1, and its subtree counts from there', async () => {
  const home = sandbox({ 'session-layout.json': '{"rootLevel": 3, "leaderPattern": "lead"}' });
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const core = coreFor([
      { sessionId: 's-lead-x', title: 'someone', cwd: 'C:\\lead', projections: { values: { agentPreset: 'prunus', title: 'someone' } } },
      { sessionId: 's-under-lead', title: 'under', cwd: 'C:\\lead2', projections: { values: { agentPreset: 'temp', title: 'under' } } },
    ]);
    core.roster.upsert({ sessionId: 's-lead-x', title: 'someone', preset: 'prunus', createdBy: '' });
    core.roster.upsert({ sessionId: 's-under-lead', title: 'under', preset: 'temp', createdBy: 's-lead-x' });
    const listed = await core.listSessions({ caller: 's-root' });
    const levelOf = (id) => listed.entries.find((entry) => entry.sessionId === id)?.level;
    assert.equal(levelOf('s-lead-x'), 1, 'a root whose id matches the pattern reads 1');
    assert.equal(levelOf('s-under-lead'), 2, 'its child counts from 1');
    assert.equal(levelOf('s-root'), 3, 'a root that does not match stays at rootLevel');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test('the leader pattern also matches a title, and the main brain wins over it', () => {
  const file = fileWith('{"leaderPattern": "lead"}');
  const { pattern, regex } = readLeaderPattern(file);
  assert.equal(pattern, 'lead');
  const matches = leaderMatcher(regex);
  assert.equal(matches('session-lead-ab12', ''), true, 'an id match is enough');
  assert.equal(matches('session-9f8e', 'Night Lead'), true, 'a title match is enough, case-insensitively');
  assert.equal(matches('session-9f8e', '审计'), false);

  // The main brain is 0 whatever its name says: identity beats the pattern.
  const tree = makeHierarchy({
    rootLevel: 3,
    mainBrainId: 's-brain',
    isLeadRoot: (id) => id === 's-brain',
    ids: ['s-brain', 's-brain-kid'],
    authorOf: () => '',
    isKnown: (id) => id === 's-brain' || id === 's-brain-kid',
  });
  const kid = makeHierarchy({
    rootLevel: 3,
    mainBrainId: 's-brain',
    isLeadRoot: (id) => id === 's-brain',
    ids: ['s-brain', 's-brain-kid'],
    authorOf: (id) => (id === 's-brain-kid' ? 's-brain' : ''),
    isKnown: (id) => id === 's-brain' || id === 's-brain-kid',
  });
  assert.equal(tree.levelOf('s-brain'), 0);
  assert.equal(kid.levelOf('s-brain-kid'), 1, 'below the main brain the subtree counts from 0 (3.2.3)');
  assert.equal(tree.rootLevel, 3, 'a matching root never moves rootLevel itself');
});

test('an unusable leaderPattern falls back to the literal "lead", and warns once', async () => {
  const home = sandbox({ 'session-layout.json': '{"rootLevel": 3, "leaderPattern": "(["}' });
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const warnings = [];
  try {
    const core = coreFor([
      { sessionId: 's-lead-a', title: 'a', cwd: 'C:\\a', projections: { values: { agentPreset: 'prunus', title: 'a' } } },
      { sessionId: 's-lead-b', title: 'b', cwd: 'C:\\b', projections: { values: { agentPreset: 'prunus', title: 'b' } } },
    ], { warn: (line) => warnings.push(String(line)), info() {} });
    core.roster.upsert({ sessionId: 's-lead-a', title: 'a', preset: 'prunus', createdBy: '' });
    core.roster.upsert({ sessionId: 's-lead-b', title: 'b', preset: 'prunus', createdBy: '' });
    const listed = await core.listSessions({ caller: 's-root' });
    const levelOf = (id) => listed.entries.find((entry) => entry.sessionId === id)?.level;
    // A bad pattern must not mean "no lead band" — that would drop every
    // `*-lead` tree back to 3. It means "match the literal `lead` instead".
    assert.equal(levelOf('s-lead-a'), 1);
    assert.equal(levelOf('s-lead-b'), 1);
    assert.equal(levelOf('s-root'), 3);
    assert.equal(warnings.filter((line) => /unusable leaderPattern/u.test(line)).length, 1, 'one warning, not one per listing');
    // A second call must not repeat the same warning.
    await core.listSessions({ caller: 's-root' });
    assert.equal(warnings.filter((line) => /unusable leaderPattern/u.test(line)).length, 1);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

function coreFor(extraRows = [], logger = { warn() {}, info() {} }) {
    const rows = [
      { sessionId: 's-root', title: 'root', cwd: 'C:\\root', projections: { values: { agentPreset: 'wisteria', title: 'root' } } },
      { sessionId: 's-child', title: 'child', cwd: 'C:\\child', projections: { values: { agentPreset: 'prunus', title: 'child' } } },
      { sessionId: 's-grand', title: 'grand', cwd: 'C:\\grand', projections: { values: { agentPreset: 'temp', title: 'grand' } } },
      ...extraRows,
    ];
    const ctx = {
      sessionController: { async list() { return { items: rows }; } },
      get() { return undefined; },
      on() {},
    };
    const core = createChiefCore({
      ctx,
      config: { persistState: false, listVisibility: 'all' },
      logger,
      persist: false,
    });
    core.attach(ctx);
    core.roster.upsert({ sessionId: 's-child', title: 'child', preset: 'prunus', createdBy: 's-root' });
    core.roster.upsert({ sessionId: 's-grand', title: 'grand', preset: 'temp', createdBy: 's-child' });
    return core;
}

function pick({ rootLevel, source }) {
  return { rootLevel, source };
}
