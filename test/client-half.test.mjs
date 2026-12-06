import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The graph is a component of this package: one manifest declares both halves. The Host
 * mounts the browser half from `package.json` alone (no patch entry), so these manifest
 * facts are the whole install contract — a test that reads the shipped package.json is
 * the only place a packaging slip shows up before `npm pack`.
 *
 * 1.0.37 note: the browser half is a verbatim copy of the standalone `meru-session-view`
 * build (sha a1e39ce0…), not a re-implementation. Its data route and its d3 assets come
 * from `graph-host.js`, so the copy is only complete when that file ships too.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const client = readFileSync(join(root, 'client.js'), 'utf8');
const host = readFileSync(join(root, 'graph-host.js'), 'utf8');
const core = readFileSync(join(root, 'lib', 'chief', 'core.js'), 'utf8');

test('the manifest declares the browser half', () => {
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.equal(manifest.dsh.client.immediately, true);
  /* 3.21.1: this used to assert `[]`. The client half reads ctx.contextMenus for the
     speech mute line, and the kernel throws that property when it is not injected —
     which took the whole apply() down with it. The list is a contract, not a formality. */
  assert.deepEqual(manifest.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-context-menu']);
  assert.equal(manifest.dsh.manifestVersion, 1);
});

test('client.js is exported and shipped', () => {
  assert.equal(manifest.exports['./client'], './client.js');
  assert.equal(manifest.files.includes('client.js'), true);
  assert.equal(readFileSync(join(root, 'client.js'), 'utf8').length > 1000, true);
});

test('the host half that serves the graph data and its assets is exported and shipped', () => {
  // The copied browser half fetches /meru-graph/sessions and loads d3 from /meru-graph/*.
  // An inert client row is not enough: without this half the view has nothing to draw.
  assert.equal(manifest.exports['./graph-host'], './graph-host.js');
  assert.equal(manifest.files.includes('graph-host.js'), true);
  assert.equal(manifest.files.includes('view'), true);
  for (const asset of ['d3-quadtree.min.js', 'd3-dispatch.min.js', 'd3-timer.min.js', 'd3-force.min.js']) {
    assert.equal(existsSync(join(root, 'view', asset)), true, `${asset} must ship`);
  }
  assert.match(host, /'\/meru-graph\/sessions'/);
  assert.match(host, /'\/meru-graph\/roster'/);
  assert.match(host, /export const inject = \['webServer', 'sessionController', 'workspaceRegistry'\]/);
  // One row does both jobs: it is named by the bare package (so the browser half is
  // served) and its module is graph-host.js (so the data routes exist).
  assert.equal(manifest.exports['.'], './graph-host.js');
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(patch, /- id: meru-graph\n {6}name: dsh-zhou\n/);
});

test('the graph row is the bare package name, and it is the only one', () => {
  // @deepseek-ai/dsh-client-modules resolveMeta() only attaches a `dsh.client`
  // bundle to a row named by the bare package specifier; every other row of this
  // package is a subpath (`dsh-zhou/chief`). So this row is load-bearing,
  // and it cannot be spelled `dsh-zhou/something`.
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n');
  const graphRows = patch.split('\n').filter((line) => line.includes('meru-graph'));
  assert.equal(graphRows.length > 0, true);
  assert.equal(/name: dsh-zhou\/graph-host/.test(patch), false, 'subpath rows never serve the browser half');
  assert.equal(manifest.exports['.'], './graph-host.js');
  assert.equal(manifest.files.includes('client-host.js'), false);
});

test('the browser half registers as a ModuleLoader entry, not a bare script', () => {
  assert.match(client, /^window\.__ModuleLoader__\.load\(\{/);
  assert.match(client, /factory: \(require\)/);
  assert.match(client, /require\('react'\)/);
});

test('the copied view keeps the accepted build: d3 simulation, alphaTarget drag, water drift', () => {
  assert.match(client, /d3\.forceSimulation\(nodes\)/);
  assert.match(client, /sim\.alphaTarget\(0\.3\)\.restart\(\)/);
  assert.match(client, /sim\.alphaTarget\(0\)/);
  assert.match(client, /forceLink\(links\)/);
  assert.match(client, /'\/meru-graph\/sessions'/);
  assert.equal(client.includes('settle(passes'), false, 'the hand-rolled solver must not come back');
  assert.match(client, /function stripGlyph|const stripGlyph/);
});

test('the on/off switch is persisted and defaults to on', () => {
  assert.match(client, /enabled = readStore\(\)\.enabled !== false/);
  assert.match(client, /writeStore\(\{ enabled: next \}\)/);
  // Off must unregister both seats and drop the stylesheet, not merely hide them.
  assert.match(client, /dropSeats\(\)/);
  assert.match(client, /dropStyles\(\)/);
  // The settings page keeps its own sheet, otherwise turning the view off collapses it.
  assert.match(client, /PAGE_STYLE_ID = 'meru-graph-page-style'/);
});

test('the settings page is registered unconditionally so the switch can be undone', () => {
  const settingsAt = client.indexOf("slots.inject('settings.section'");
  assert.ok(settingsAt > 0, 'settings.section must be registered');
  const applyAt = client.indexOf('const apply = (next) =>');
  assert.ok(settingsAt > applyAt, 'the settings page must sit outside the enable/disable branch');
});

test('the animation loop can actually stop', () => {
  // 1.0.37 shipped a self-restarting rAF loop with no exit: every open/close left one more
  // permanent loop behind and the GPU stayed at ~95% of a core while idling.
  assert.match(client, /cancelAnimationFrame\(rafId\)/);
  assert.match(client, /if \(disposed\) \{ rafId = 0; return \}/);
  assert.match(client, /if \(!cv\.isConnected\) \{ stop\(\); return \}/);
  assert.match(client, /return \(\) => stop\(\)/);
});

test('a debounced save can never collide on one temp file name', () => {
  // The 1.0.35 roster write used a single `<file>.tmp`; an overlapping state write
  // made the second rename fail with ENOENT. Every write now gets its own name and
  // they run one after another. 1.2.8 adds the pid: two Host processes sharing one
  // DSH_HOME each counted from 1, so `agent-roster.json.1.tmp` collided again
  // (04:11 and 04:26 on 2026-11-29, `rename` -> ENOENT in the desktop log).
  assert.match(core, /#queuedWrite\(task\)/);
  // 3.6.3: the roster save delegates the temp name to `writeStateAtomic`, which
  // stamps `${file}.${process.pid}.${seq}.tmp` in state-store.js.
  assert.match(core, /writeStateAtomic\(\{ dir, file, payload, seq \}\)/);
  assert.equal(/`\$\{file\}\.\$\{process\.pid\}\.\$\{\+\+this\.writeSeq\}\.tmp`/.test(core), false);
  assert.equal(/`\$\{file\}\.tmp`/.test(core), false);
  assert.match(core, /this\.writeChain = run/);
});

test('2.4.0: the graph draws no reporting edge for a root, and reads every row as placed', () => {
  // 2.4.0 deletes the "outside the tree" state: every row belongs to exactly one
  // tree, so a root's `leader` is '' and it gets no reporting edge. `graph-host.js`
  // decides the field through the shared tree module; `client.js` must honour it.
  assert.match(host, /const leaderless = leader === '' \|\| dangling/);
  assert.match(host, /makeHierarchy\(/);
  // The drawing level stays on the client's coordinate system: each tree's root
  // is 1 and its children 2, whatever the mps_* rank says (3.1.0).
  assert.match(host, /const level = tree\.ancestorDepthOf\(row\.sessionId\) \+ 1/);
  assert.equal(/const level = leaderless \?/u.test(host), false, '1.7.0: no preset-derived level 0');
  assert.match(host, /leaderless,/);
  assert.match(client, /if \(row\.leaderless === true \|\| row\.level === 0\) continue/);
  // No root fallback: an unknown or empty leader means no edge at all.
  assert.match(client, /if \(up === '' \|\| up === row\.sessionId \|\| !nodeById\.has\(up\)\) continue/);
  assert.match(client, /if \(n\.leaderless\) \{/);
  // The client half must declare the service it navigates with, or ctx.get() returns nothing.
  // `remote` joined the list when the usage half was inlined: its shell reads
  // `ctx.get('remote.meruUsage')`, and an undeclared service reads back as undefined.
  assert.match(client, /module\.exports\.inject = \['slots', 'uiWorkspace', 'remote'\]/)
  // A click on a ball opens its Session; a drag only moves it.
  assert.match(client, /bridge\.open = \(sessionId\) => \{/)
  assert.match(client, /uiWorkspace\.openSession\(sessionId\)/)
  assert.match(client, /Math\.hypot\(p\.x - pressed\.x, p\.y - pressed\.y\) < 5/)
  assert.match(client, /if \(tapped && target && target\.id\) bridge\.open\(target\.id\)/)
  // Dragging is still d3's own recipe: the dragged ball is pinned with fx/fy, so the rest of the graph
  // responds to it through the forces instead of being dragged rigidly along.
  assert.match(client, /n\.fx = n\.x; n\.fy = n\.y/);
  // Boundary band force: balls ease off the rim instead of sticking to it.
  assert.match(client, /function wallForce\(alpha\)/);
  assert.match(client, /\.force\('wall', wallForce\)/);
  assert.match(client, /function nearWall\(\)/);
  // Cross-net repulsion is a fraction of the same-net one.
  assert.match(client, /const CROSS_GROUP = 0\.65/);
  assert.match(client, /const ratio = a\.group === b\.group \? 1 : CROSS_GROUP/);
  assert.match(client, /setLineDash\(\[4 \/ view\.k, 3 \/ view\.k\]\)/);
  // One tree module, no second implementation: the host delegates to it and the
  // core keeps its derived-leader rule in exactly one place.
  assert.equal(/function depthOf\(/u.test(host), false, '2.4.0: graph-host has no private depthOf');
  assert.equal(/function levelOfPreset\(/u.test(host), false, '2.4.0: graph-host has no preset ladder');
  assert.match(host, /tree\.leaderOf\(/);
  assert.match(core, /makeHierarchy\(\{/);
  assert.equal(/levelOfPreset/u.test(core), false, '2.4.0: no preset-derived level in the core');
  assert.equal(/function isManager|isManager\(/u.test(core), false, '2.4.0: no management exemption');
  assert.match(core, /tree\.visibilityFor\(/);
  assert.equal(/config\.mainBrainId = pointer\.mainBrainId/u.test(core), true);
  assert.equal(/return this\.config\.mainBrainId/u.test(core), false);
});

test('3.1.0: the graph colours by the mps_* level, not by preset name', () => {
  // The four preset names the old table knew (chief/maid/captain/clerk) stopped
  // existing in 3.0.0, so every node was the same fallback grey. The ruler is now
  // `rank` = rootLevel + ancestorDepth, and it is a separate field from the
  // drawing scale `level` (which client.js:372 still uses to find a tree root).
  assert.equal(/PRESET_STYLE|PRESET_FALLBACK/.test(client), false);
  assert.match(client, /const LEVEL_STYLE = \{/);
  assert.match(client, /0: \{ color: '#d97757'/);
  assert.match(client, /3: \{ color: '#10A37F'/);
  assert.match(client, /const LEVEL_FALLBACK = \{ color: '#b0aea5', r: \[24, 30\], fs: 10 \}/);
  assert.match(client, /const rank = Number\.isFinite\(row\.rank\) \? row\.rank : 99/);
  // Coloured by the rank (mps_* level): the main brain reads 0, a tree root
  // matching leaderPattern reads 1, everything else rootLevel + depth.
  assert.match(client, /const style = LEVEL_STYLE\[rank\] \|\| LEVEL_FALLBACK/);
  assert.match(client, /layer: rank/);
  // The swatch names stay reserved: other code may read them.
  assert.match(client, /const RESERVED = \{/);
  // The host hands over the mps level as `rank`, computed from the shared tree and
  // the with-the-file ruler; the drawing scale is untouched.
  assert.match(host, /rank: tree\.levelOf\(row\.sessionId\)/);
  assert.match(host, /const layoutForGraph = resolveLayout\(\{ config: DEFAULT_CONFIG\.rootLevel \}\)/);
  // 3.11.1: the ruler and the pattern come from that single read, never from a
  // second look at the same file.
  assert.match(host, /const matchesLeader = layoutForGraph\.matchLeader/);
  assert.doesNotMatch(host, /readLeaderPattern|effectiveRootLevel\(/);
  assert.match(host, /isLeadRoot: \(rootId\) => matchesLeader\(rootId, titleForRoot\(rootId\)\)/);
});
