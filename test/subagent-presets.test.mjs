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
 * maid / chief). 2026-12-14 deleted the six 六官 presets as well (wisteria /
 * mutabilis / orchid / hydrangea / begonia / prunus): this package ships no
 * preset roster of its own any more, and every session runs on a Host preset
 * (cordis / standard / ptc / minimal). `preset-temp` is now the only preset
 * block; the other eleven top-level inserts are host rows.
 *
 * One test died with the six blocks: the 2026-12-12 persona test (exactly one
 * persona per 六官 block, literal prefix, runtime context kept) is gone rather
 * than narrowed to `temp`, because `temp` deliberately ships `complete: true`
 * and `includeRuntimeContext: false` — the exact opposite of what it pinned.
 * Every test below still covers a block that exists.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, '..', 'cordis.patch.yml');
const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

// 2026-12-14: 本包只剩 `temp` 一个预设。宿主的 cordis / standard / ptc / minimal
// 不归本包定义，按设计也不会出现在这份文档里（见 subagent-preset-inheritance）。
const PRESETS = ['temp'];

// 宿主行：整个 profile 各挂一次，与预设无关。这张名单就是文档的形状 —— 多一行、
// 少一行、改个名字都会红，失败信息里带上那个 id。
const HOST_ROWS = [
  'temp-archive', // 3.1.0 临时会话清扫器
  'tool-watch', // 3.30.2 新工具观察
  'speak-host', // 3.21.0 语音 Host 半边
  'temp-queue-host', // 3.24.0 temp 胶囊的宿主真源
  'meru-preset-gui', // 会话标题旁预设切换表单
  'meru-graph', // 裸包名 row：伺服浏览器半边与 /meru-graph/*
  'meru-usage-host',
  'approval-host', // 3.27.0 提权审批
  'achievement-host', // 0.9.0 每日 token 里程碑
  'mps-tools', // 3.34.1 起全局，不再逐预设各挂一份
  'position', // 3.32.0 职位
  'cot-injector', // 3.38.0 思维链上下文提醒
  'mcp-host', // 3.39.0 外部 MCP 桥接
];

function blocks() {
  const parts = text.split('\n- insert:\n');
  // Twelve top-level inserts: one preset block plus eleven host rows.
  assert.equal(parts.length - 1, PRESETS.length + HOST_ROWS.length,
    `the patch document has ${PRESETS.length + HOST_ROWS.length} top-level inserts `
    + `(${PRESETS.length} preset, ${HOST_ROWS.length} host rows)`);
  const parsed = parts.slice(1).map((chunk) => {
    // `preset-*` is the preset block namespace; a host row must never be read as
    // a preset, so a `preset-` id also has to be one of the shipped presets.
    const id = (chunk.match(/^ {4}- id: ([\w-]+)/m) ?? [])[1];
    const preset = id !== undefined && id.startsWith('preset-') ? id.slice('preset-'.length) : undefined;
    return { id, preset, chunk };
  });
  // Every insert is classified, so a new row fails here by name instead of
  // quietly shifting the split.
  for (const block of parsed) {
    assert.ok(block.preset !== undefined ? PRESETS.includes(block.preset) : HOST_ROWS.includes(block.id),
      `unexpected top-level insert: ${block.id}`);
  }
  assert.deepEqual(parsed.filter((block) => block.preset !== undefined).map((block) => block.preset).sort(),
    [...PRESETS].sort(), 'every preset block is one of the shipped presets');
  assert.deepEqual(parsed.filter((block) => block.preset === undefined).map((block) => block.id).sort(),
    [...HOST_ROWS].sort(), 'every other insert is a known host row');
  return parsed;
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
  assert.deepEqual([...seen].sort(), [...PRESETS].sort());
});

test('3.18.0: temp is an ordinary preset again, so it may delegate', () => {
  const block = parsed.find((candidate) => candidate.preset === 'temp');
  assert.ok(block, 'a temp block exists');
  assert.equal(/@deepseek-ai\/dsh-tool-subagent/u.test(block.chunk), true, 'temp mounts tool-subagent like every other preset; the stand-in is locked by sandbox mode, not by having no tools');
});

// 3.0.0 删了五个历史块；2026-12-14 删了六官（用户决定：宿主已有 cordis / standard /
// ptc / minimal，本包不再自带预设群）。删掉的块不许悄悄回来 —— 回来这一组的前提先变了。
test('3.0.0 and 2026-12-14: none of the deleted preset blocks comes back', () => {
  for (const gone of ['captain', 'dev', 'clerk', 'maid', 'chief',
    'wisteria', 'mutabilis', 'orchid', 'hydrangea', 'begonia', 'prunus']) {
    assert.equal(parsed.some((block) => block.preset === gone), false, `preset-${gone} must stay deleted`);
  }
});

test('every block leaves the subagent preset to inheritance and exposes no whitelist', () => {
  for (const { preset, chunk } of DELEGATING) {
    const entry = subagentEntry(chunk);
    assert.equal(scalar(entry, 'agentPreset'), undefined, `${preset}: no pinned preset (3.7.1)`);
    assert.equal(list(entry, 'allowedAgentPresets'), undefined, `${preset}: no allowedAgentPresets`);
  }
});

test('no shipped block pins models or enables model routing', () => {
  // 3.34.x 之前这条只扫「项目自己定义的那一段」，跳过文档尾部那份 `preset-cordis`
  // 逐字副本；2026-12-14 起本包不再覆写任何宿主预设，所以整份文档都该干净。
  assert.ok(!/^\s*(agentOptions|modelSelection|modelDiscovery):/mu.test(text),
    'no shipped block carries agentOptions, modelSelection or modelDiscovery');
});

test('every tool-subagent entry still declares its provider and tool name', () => {
  for (const { preset, chunk } of DELEGATING) {
    const entry = subagentEntry(chunk);
    assert.equal(scalar(entry, 'provider'), 'spawn', `${preset}: provider spawn`);
    assert.equal(scalar(entry, 'toolName'), 'subagent', `${preset}: toolName subagent`);
  }
});
