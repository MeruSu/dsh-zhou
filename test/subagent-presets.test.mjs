import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * These assertions read the shipped `cordis.patch.yml` itself — not a copy and
 * not a fixture — because the whole point of the change is what the package
 * tells the Host about `tool-subagent` in each of the shipped preset blocks.
 *
 * The file is a fixed-shape patch document, so a small indentation scan is used
 * instead of pulling a YAML dependency into a zero-dependency package. The scan
 * is deliberately strict: it throws when the shape it expects is absent, so a
 * future restructure fails loudly instead of silently matching nothing.
 *
 * 3.0.0 (2026-12-02) deleted the five legacy blocks (captain / dev / clerk /
 * maid / chief), so the document now carries seven presets — `temp` plus the
 * six 六官 — instead of twelve.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, '..', 'cordis.patch.yml');
const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

// 3.18.0 dropped temp-read: the stand-in is a plain `temp` Session locked to
// read-only, so the roster is back to temp plus the six 六官.
const ROSTER = ['begonia', 'hydrangea', 'mutabilis', 'orchid', 'prunus', 'temp', 'wisteria'];

function blocks() {
  const parts = text.split('\n- insert:\n');
  // Fourteen top-level inserts: seven preset blocks plus temp-archive, the bare
  // client row, the usage host row, the speech host row, the preset-gui row and
  // the temp-queue host row (3.24.0: /meru-temp/state|mark — the capsule asks the
  // 3.27.0 adds the approval-host row (approval/request: rules → approver pointer → user).
// 0.9.0 adds the achievement-host row (/dsh-zhou-achievement: milestone popup, opt-out switch).
  // Host instead of trusting its own localStorage mirror).
  // The bare row is named by the bare package specifier, which is what lets
  // dsh-client-modules attach client.js, and its module is graph-host.js.
  assert.equal(parts.length - 1, 16, 'the patch document has sixteen top-level inserts (seven presets plus nine host rows: 3.30.2 added tool-watch)');
  return parts.slice(1).map((chunk) => {
    const id = (chunk.match(/^ {4}- id: preset-([\w-]+)/m) ?? [])[1];
    // `preset-*` is the preset block namespace; a host row must never be read as
    // a preset, so the id also has to be one of the seven roster presets.
    return { preset: id !== undefined && ROSTER.includes(id) ? id : undefined, chunk };
  });
}

/** The `tool-subagent` entry (provider: spawn), not the fork one. */
function subagentEntry(chunk) {
  const start = chunk.indexOf("- id: tool-subagent\n");
  assert.ok(start >= 0, 'the block declares a tool-subagent entry');
  const end = chunk.indexOf('- id: ', start + 10);
  return chunk.slice(start, end < 0 ? chunk.length : end);
}

function scalar(entry, key) {
  const found = entry.match(new RegExp(`^ {18}${key}: (.+)$`, 'mu'));
  return found ? found[1].trim() : undefined;
}

function list(entry, key) {
  const lines = entry.split('\n');
  const at = lines.findIndex((line) => line === `                  ${key}:`);
  if (at < 0) return undefined;
  const items = [];
  for (const line of lines.slice(at + 1)) {
    const item = line.match(/^ {20}- (.+)$/u);
    if (!item) break;
    items.push(item[1].trim());
  }
  return items;
}

const parsed = blocks();

// 3.18.0: every shipped preset inherits the parent's preset through that entry —
// the stand-in no longer has a preset of its own, so there is nothing to exclude.
const DELEGATING = parsed.filter((block) => block.preset !== undefined);

test('the shipped delegating preset blocks each leave the subagent preset unset', () => {
  const seen = new Set();
  for (const { preset, chunk } of DELEGATING) {
    const entry = subagentEntry(chunk);
    // 3.7.1: no `agentPreset` key — the kernel treats an omitted default as
    // "inherit the parent agent's current preset" (`preset-selection.ts:68`).
    assert.equal(scalar(entry, 'agentPreset'), undefined, `${preset}: agentPreset is omitted`);
    seen.add(preset);
  }
  assert.deepEqual([...seen].sort(), ROSTER);
});

test('3.18.0: temp is an ordinary preset again, so it may delegate', () => {
  const block = parsed.find((candidate) => candidate.preset === 'temp');
  assert.ok(block, 'a temp block exists');
  assert.equal(/@deepseek-ai\/dsh-tool-subagent/u.test(block.chunk), true, 'temp mounts tool-subagent like every other preset; the stand-in is locked by sandbox mode, not by having no tools');
});

test('3.0.0: none of the deleted legacy blocks comes back', () => {
  for (const gone of ['captain', 'dev', 'clerk', 'maid', 'chief']) {
    assert.equal(parsed.some((block) => block.preset === gone), false, `preset-${gone} must stay deleted`);
  }
});

// 2026-12-01 的决定是「六席刻意不带 persona —— 身份按需走 whoami，不做每轮常驻注入」；
// 2026-12-12 用户逐席给了职位原话，改成六席各带一段。理由：职位级规矩（只负责什么、
// 别说黑话）每轮都要在场，走 whoami 等于把同一段话每轮让 agent 自己念一遍，还多一次
// 工具往返；而会变的东西（身份、上级、当前任务）仍然不进 persona，仍走 whoami。
// 代价是六个席位每轮各多一小段常驻 token（约 40–250 token，见 CHANGELOG 3.30.0）。
test('2026-12-12: the six officer blocks each ship exactly one persona that only states the job rule', () => {
  for (const preset of ['wisteria', 'mutabilis', 'orchid', 'hydrangea', 'begonia', 'prunus']) {
    const block = parsed.find((candidate) => candidate.preset === preset);
    assert.ok(block, `a ${preset} block exists`);
    const ids = [...block.chunk.matchAll(/^ {10}- id: ([\w-]+)$/gmu)].map((match) => match[1]);
    assert.ok(ids.length > 0, `${preset}: the block lists plugins`);
    assert.equal(ids.filter((id) => id === 'persona').length, 1, `${preset}: exactly one persona entry`);
    assert.equal(ids[ids.length - 1], 'persona', `${preset}: persona is the last plugin`);
    assert.match(block.chunk, /name: '@deepseek-ai\/dsh-persona'/u, `${preset}: persona plugin resolved`);
    assert.equal(/^\s*complete: true$/mu.test(block.chunk), false,
      `${preset}: persona must not replace the whole system prompt (only temp does that)`);
    assert.equal(/includeRuntimeContext: false/u.test(block.chunk), false,
      `${preset}: the officer presets keep the runtime context`);
    assert.match(block.chunk, /prefix: \|-\n {16}\S/u, `${preset}: persona carries a literal prefix`);
  }
});

test('every block leaves the subagent preset to inheritance and exposes no whitelist', () => {
  for (const { preset, chunk } of DELEGATING) {
    const entry = subagentEntry(chunk);
    assert.equal(scalar(entry, 'agentPreset'), undefined, `${preset}: no pinned preset (3.7.1)`);
    assert.equal(list(entry, 'allowedAgentPresets'), undefined, `${preset}: no allowedAgentPresets`);
  }
});

test('no project-defined block pins models or enables model routing', () => {
  // The verbatim kernel `preset-cordis` override appended for the UI-only
  // ordering change is a copy of the shipped Web/Desktop preset; it keeps the
  // kernel's model-selection flags. This invariant is about the presets this
  // package defines, so only those blocks are scanned.
  const projectOnly = text.split('# ── 1.7.0 内置预设只在界面隐藏')[0];
  assert.ok(!/^\s*(agentOptions|modelSelection|modelDiscovery):/mu.test(projectOnly),
    'project-defined preset blocks carry no agentOptions, modelSelection or modelDiscovery');
});

test('every tool-subagent entry still declares its provider and tool name', () => {
  for (const { preset, chunk } of DELEGATING) {
    const entry = subagentEntry(chunk);
    assert.equal(scalar(entry, 'provider'), 'spawn', `${preset}: provider spawn`);
    assert.equal(scalar(entry, 'toolName'), 'subagent', `${preset}: toolName subagent`);
  }
});
