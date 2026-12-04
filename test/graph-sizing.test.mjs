import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const client = readFileSync(join(root, 'client.js'), 'utf8');
const host = readFileSync(join(root, 'graph-host.js'), 'utf8');

/**
 * The graph's ball size is a contract, not a style: 70% subtree count, 30%
 * tokens, logarithmic, with a square-root radius so the area tracks the score.
 * A silent return to "random inside the preset range" would look fine on screen
 * and mean nothing, so these assertions pin the formula's parts.
 */
test('the graph sizes a ball by how many layers hang under it, plus tokens', () => {
  // 2026-11-30 user definition: depth = layers below the ball (bare = 1, one level
  // of children = 2, grandchildren = 3 ...), 70% of the radius from that height,
  // 30% from tokens. The old logarithmic subtree-COUNT mapping is gone on purpose.
  assert.match(client, /const DEPTH_MAX = 5/u);
  assert.match(client, /const uD = clamp01\(\(depth - 1\) \/ \(DEPTH_MAX - 1\)\)/u);
  assert.match(client, /const uT = clamp01\(\(Math\.log10\(1 \+ tokens\) - 5\) \/ 4\)/u);
  assert.match(client, /return 0\.7 \* uD \+ 0\.3 \* uT/u);
  assert.match(client, /Math\.sqrt\(R_MIN \* R_MIN \+ \(R_MAX \* R_MAX - R_MIN \* R_MIN\) \* score\)/u);
  // Depth must come from the leader edges, with a cycle guard.
  assert.match(client, /const heightOf = \(id, seen\) => \{/u);
  assert.match(client, /const kids = childrenOf\.get\(up\)/u);
  assert.match(client, /if \(seen\.has\(id\)\) return 1/u);
  // The old rule: a random radius inside the preset's range.
  assert.doesNotMatch(client, /r0: rr\(style\.r\[0\], style\.r\[1\]\)/u);
  // And the count-based mapping must not come back.
  assert.doesNotMatch(client, /Math\.log10\(1 \+ subs\)/u);
});

test('a subagent is drawn smaller and under its parent conversation', () => {
  assert.match(client, /row\.origin === 'subagent' \? 0\.72 : 1/u);
  assert.match(client, /subagent: row\.origin === 'subagent'/u);
});

test('every ball is scaled by the same multiplier the user asked for', () => {
  // 2026-11-28: first "放大 50%" (1.5), then "调整到 60%" (1.6), finally
  // "缩小到现在的 0.6" → 1.6 × 0.6 = 0.96. The multiplier must sit on the
  // final radius, so floors and the subagent discount scale with it instead of
  // the big balls moving alone.
  assert.match(client, /const SIZE_SCALE = 0\.96/u);
  assert.match(client, /return Math\.max\(floor, r\) \* factor \* SIZE_SCALE/u);
});

test('an edge is 70 per layer under it, plus a 10% nudge per own child', () => {
  // 2026-11-30: "基础长度70 加 基础长度*深度 再加 10%基础长度 * 5·min(6, kids)"，再乘
// 「这个球自己有多重」的 0.7–1.3 倍率（同父兄弟不再等长）。
  assert.match(client, /const LINK_BASE = 70/u);
  assert.match(client, /const LINK_CHILD_SHARE = 0\.1/u);
assert.match(client, /LINK_BASE \* Math\.max\(1, depth\) \+ LINK_BASE \* LINK_CHILD_SHARE \* Math\.min\(LINK_CHILD_CAP, kids\)\) \* linkScale/u);
// 2026-11-30（用户口径）：长度按「这个球自己下面有几层」，不是离主脑几代。
assert.match(client, /const depth = heightOf\(row\.sessionId, new Set\(\)\)/u, 'edge depth must be the node own height');
assert.match(client, /const kids = \(childrenOf\.get\(row\.sessionId\) \|\| \[\]\)\.length/u, 'edge kids must be the node own children');
  // The link force must read the per-link value, not a constant.
  assert.match(client, /\.distance\(\(l\) => \(Number\.isFinite\(l\.distance\) \? l\.distance : 96\)\)/u);
assert.match(client, /links\.push\(\{ source: row\.sessionId, target: up, depth, kids, distance: linkLength\(depth, kids\) \}\)/u);
  // The gap stays a live setting (default 65%, slider 20%-120%).
  assert.match(client, /let linkScale = Number\.isFinite\(savedSettings\.link\)/u);
  assert.ok(client.includes('savedSettings.link)) : 0.65'), 'the default edge gap must be 0.65');
  assert.match(client, /\* linkScale/u);
});

test('the force constants let the requested distance win over repulsion', () => {
  // 2026-11-28 标定结论（`cangku\tmp\edge-tune2.mjs`，真实 d3 force 栈）：
  // 旧参数 0.2 / strength .4 / pad 16 / charge 240+40N 把 48 条边平均撑出 212px；
  // 现在这组平均只多 20px。四个数字各自都在「别把边撑长」这一件事上有职责，
  // 任何一个被改回旧值，屏幕上就会重新变长，所以要钉住。
  const grab = (name) => Number(client.match(new RegExp(`const ${name} = ([\\d.]+)`, 'u'))[1]);
  assert.ok(grab('LINK_STRENGTH') >= 1.4, 'the link spring must be stiff enough to own the distance');
  assert.equal(grab('COLLIDE_PAD'), 0, 'a positive collide pad silently adds that many px to every edge');
  assert.ok(grab('CHARGE_BASE') <= 20, 'repulsion above ~20 units inflates every edge');
  assert.ok(grab('CHARGE_PER_NODE') <= 3, 'per-node repulsion multiplies with graph size');
  // fitLayout must never scale the layout up: an upscale silently undoes any shortening.
  assert.match(client, /Math\.min\(1, \(W - 2 \* pad\)/u);
  assert.doesNotMatch(client, /Math\.min\(1\.7, \(W - 2 \* pad\)/u);
});

test('the edge gap is a live setting, not a constant only a rebuild can change', () => {
  // 设置页的「连线边距」滑杆：默认 65%，20%–120%，改完即时重排（`bridge.setLink` → `rebuildLinks`）。
  assert.match(client, /'aria-label': '连线边距'/u);
  assert.match(client, /min: 20, max: 120, step: 5, value: link, onChange: setLinkGap/u);
  assert.match(client, /bridge\.setLink = \(value\) => \{ linkScale = value; rebuildLinks\(\)/u);
  // 改边距不许重算节点位置：每条边自带 depth/kids，只重算目标长度再跑一小段。
assert.match(client, /for \(const link of links\) link\.distance = linkLength\(link\.depth, link\.kids\)/u);
  assert.match(client, /sim\.alpha\(0\.9\)\.restart\(\)/u);
  // 设置要落盘，刷新后还在。
  assert.match(client, /labels: showLabels, size: sizeScale, link: linkScale/u);
});

test('the host feeds the graph subtree counts and token totals', () => {
  assert.match(host, /subs: \{ total: subs\.total, busy: subs\.busy \}/u);
  assert.match(host, /tokens: tokensOf\(row\.sessionId\)/u);
  assert.match(host, /origin: row\.origin \?\? 'session'/u);
  assert.match(host, /const subagent = row\.delegationDepth > 0 \|\| row\.parentSession !== undefined/u);
  // Subagents inherit the parent's workspace, so their empty cwd must be allowed.
  assert.match(host, /if \(row\.cwd === '' && !subagent\) continue/u);
});
