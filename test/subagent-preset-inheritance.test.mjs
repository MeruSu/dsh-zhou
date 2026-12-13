import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 3.7.1 — a subagent inherits its parent's preset unless the deployment names one.
 *
 * Until 3.7.0 every shipped block wrote `agentPreset: standard` under
 * `tool-subagent`, which pinned every child to `standard` no matter which preset
 * the parent conversation ran under. The kernel already supports the behaviour
 * we want: `@deepseek-ai/dsh-tool-subagent/src/preset-selection.ts` (`resolve()`,
 * line 68) returns `this.config.agentPreset` when the model made no choice, and
 * that value is `undefined` when the deployment omits the key — `undefined`
 * means "inherit the parent's current preset", which is also what the tool
 * description says (`description`, line 44: "Omit to inherit the parent agent's
 * current preset.").
 *
 * So the whole change is a deletion in `cordis.patch.yml`. This file reads the
 * shipped patch document (not a copy) and models the kernel's resolution over
 * what the document actually declares, so putting `agentPreset: standard` back
 * into any block turns these tests red.
 *
 * 2026-12-14 removed the six 六官 presets (wisteria / mutabilis / orchid /
 * hydrangea / begonia / prunus), leaving `preset-temp` as the only preset this
 * package still defines. The inheritance contract is unchanged and is now
 * verified against `temp`; the block-specific tests that used to walk the six
 * blocks went with them.
 *
 * The resolver below is a faithful transcription of the kernel's `resolve()`
 * plus the spawn provider's inheritance step. It is not imported because the
 * kernel ships TypeScript inside the application bundle and this package has no
 * dependency on it; the transcription is small enough to keep the observed
 * contract visible, and the assertions are about the document's keys.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, '..', 'cordis.patch.yml');
const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

// 2026-12-14: 六官已删，`temp` 是本包唯一还定义的预设。宿主的 cordis / standard /
// ptc / minimal 不归本包管，也不会出现在这份文档里。
const PRESETS = ['temp'];

function blocks() {
  const parts = text.split('\n- insert:\n');
  const parsed = parts.slice(1).map((chunk) => {
    const id = (chunk.match(/^ {4}- id: ([\w-]+)/m) ?? [])[1];
    // `preset-*` is the preset block namespace, so the id decides the role; a
    // host row never enters it (the comment above `meru-preset-gui` says why).
    const preset = id !== undefined && id.startsWith('preset-') ? id.slice('preset-'.length) : undefined;
    return { id, preset, chunk };
  });
  // 扫描本身要可信：文档能被切开，且切出来的 preset 块恰好是这份名单。顶层 insert
  // 的总数（含全部宿主行）由 subagent-presets.test.mjs 负责，那份名单不在这里重复。
  assert.ok(parsed.length > 0, 'the patch document splits into top-level inserts');
  assert.deepEqual(parsed.filter((block) => block.preset !== undefined).map((block) => block.preset).sort(),
    [...PRESETS].sort(), 'the document defines exactly the shipped presets');
  return parsed;
}

/** The `tool-subagent` entry (provider: spawn), not the fork one. */
function subagentEntry(chunk) {
  const start = chunk.indexOf('- id: tool-subagent\n');
  assert.ok(start >= 0, 'the block declares a tool-subagent entry');
  const end = chunk.indexOf('- id: ', start + 10);
  return chunk.slice(start, end < 0 ? chunk.length : end);
}

function scalar(entry, key) {
  const found = entry.match(new RegExp(`^ {18}${key}: (.+)$`, 'mu'));
  return found ? found[1].trim() : undefined;
}

/** `{ provider, toolName, agentPreset?, allowedAgentPresets? }` as the kernel reads it. */
function subagentConfig(chunk) {
  const entry = subagentEntry(chunk);
  const config = { provider: scalar(entry, 'provider'), toolName: scalar(entry, 'toolName') };
  const agentPreset = scalar(entry, 'agentPreset');
  if (agentPreset !== undefined) config.agentPreset = agentPreset;
  const allowlist = entry.match(/^ {18}allowedAgentPresets:$/mu);
  if (allowlist) throw new Error('allowedAgentPresets is not used by this package; the test would need a list parser');
  return config;
}

/** The kernel's `SubagentPresetSelection::resolve()`, transcribed. */
function resolveSubagentPreset(request, config) {
  const id = request.agent_preset;
  if (id === undefined) return config.agentPreset;
  if (config.allowedAgentPresets === undefined) {
    throw new Error('agent_preset selection is disabled for this tool instance (PRESET_SELECTION_DISABLED)');
  }
  if (typeof id !== 'string' || !config.allowedAgentPresets.includes(id)) {
    throw new Error('agent_preset must be one of the allowed ids (PRESET_NOT_ALLOWED)');
  }
  return id;
}

/** `undefined` from `resolve()` is not "no preset": the spawn provider inherits the parent's. */
function effectivePreset(resolved, parentPreset) {
  return resolved === undefined ? parentPreset : resolved;
}

/** The kernel's `description` getter, so the guidance the model sees is pinned too. */
function descriptionFor(config) {
  const fallback = config.agentPreset === undefined
    ? 'Omit to inherit the parent agent\'s current preset.'
    : `Omit to use ${config.agentPreset}.`;
  return `Agent preset for this child. ${fallback}`;
}

const parsed = blocks().filter((block) => block.preset !== undefined);

test('every shipped preset leaves the subagent preset to inheritance', () => {
  const seen = [];
  for (const { preset, chunk } of parsed) {
    const config = subagentConfig(chunk);
    assert.equal(config.agentPreset, undefined, `preset-${preset}: tool-subagent must not name an agentPreset`);
    assert.equal(config.allowedAgentPresets, undefined, `preset-${preset}: no allowedAgentPresets either`);
    seen.push(preset);
  }
  assert.deepEqual(seen.sort(), [...PRESETS].sort());
});

test('a temp parent with an unpresetted subagent resolves to temp', () => {
  // 六官删掉后 `temp` 是唯一还在的预设；继承走的是同一条代码路径（`resolve()` 只看
  // `agentPreset` 缺不缺省），所以原来用 `prunus` 验的那条语义原样留着，只换个块。
  const temp = parsed.find((block) => block.preset === 'temp');
  assert.ok(temp, 'the temp block exists');
  const config = subagentConfig(temp.chunk);

  const resolved = resolveSubagentPreset({}, config);
  assert.equal(resolved, undefined, 'omitting both the model choice and the deployment default leaves the preset open');
  assert.equal(effectivePreset(resolved, 'temp'), 'temp', 'so the child runs whatever preset its parent runs');
});

test('the same holds for every shipped preset', () => {
  for (const { preset, chunk } of parsed) {
    const config = subagentConfig(chunk);
    assert.equal(effectivePreset(resolveSubagentPreset({}, config), preset), preset,
      `preset-${preset}: a child spawned without a preset must inherit ${preset}`);
  }
});

test('the tool description tells the model that omission inherits', () => {
  for (const { preset, chunk } of parsed) {
    const description = descriptionFor(subagentConfig(chunk));
    assert.match(description, /Omit to inherit the parent agent's current preset\./u, `${preset}: description`);
  }
});

test('no host preset is overridden any more', () => {
  // Until 3.24.x this document carried an in-place copy of the kernel's
  // `preset-cordis` (order 99, 32 plugin rows) purely to move it to the end of
  // the picker. The user's call is that dsh-zhou leaves the host's presets
  // alone: no copy, no order override. A re-appearing row would silently
  // resurrect that maintenance burden, so assert its absence instead.
  for (const preset of ['cordis', 'standard', 'ptc', 'minimal']) {
    assert.ok(
      !new RegExp(`\\n- id: preset-${preset}\\n`, 'u').test(text),
      `dsh-zhou must not override the host's preset-${preset} row`,
    );
  }
});
