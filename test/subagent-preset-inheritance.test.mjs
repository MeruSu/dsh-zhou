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
 * The resolver below is a faithful transcription of the kernel's `resolve()`
 * plus the spawn provider's inheritance step. It is not imported because the
 * kernel ships TypeScript inside the application bundle and this package has no
 * dependency on it; the transcription is small enough to keep the observed
 * contract visible, and the assertions are about the document's keys.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, '..', 'cordis.patch.yml');
const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

const PRESETS = ['temp', 'wisteria', 'mutabilis', 'orchid', 'hydrangea', 'begonia', 'prunus'];

function blocks() {
  const parts = text.split('\n- insert:\n');
  assert.equal(parts.length - 1, 11, 'the patch document has eleven top-level inserts');
  return parts.slice(1).map((chunk) => {
    const preset = (chunk.match(/^ {4}- id: preset-([\w-]+)/m) ?? [])[1];
    return { preset, chunk };
  });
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

// 3.10.0: temp-read is the read-only stand-in and ships no tool-subagent, so it
// is not part of the inheritance contract.
const parsed = blocks().filter((block) => block.preset !== undefined && block.preset !== 'temp-read');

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

test('a prunus parent with an unpresetted subagent resolves to prunus', () => {
  const prunus = parsed.find((block) => block.preset === 'prunus');
  assert.ok(prunus, 'the prunus block exists');
  const config = subagentConfig(prunus.chunk);

  const resolved = resolveSubagentPreset({}, config);
  assert.equal(resolved, undefined, 'omitting both the model choice and the deployment default leaves the preset open');
  assert.equal(effectivePreset(resolved, 'prunus'), 'prunus', 'so the child runs whatever preset its parent runs');
});

test('the same holds for every other shipped preset, not just prunus', () => {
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

test('the standalone preset-cordis override omits it too', () => {
  // This row is not an `- insert:` block: it replaces the kernel's own
  // `preset-cordis` in place, so it is scanned separately.
  const at = text.indexOf('\n- id: preset-cordis\n');
  assert.ok(at >= 0, 'the preset-cordis override row exists');
  const row = text.slice(at);
  const start = row.indexOf("- id: tool-subagent\n");
  assert.ok(start >= 0, 'the override declares a tool-subagent entry');
  const end = row.indexOf('- id: ', start + 10);
  const entry = row.slice(start, end < 0 ? row.length : end);
  assert.doesNotMatch(entry, /agentPreset:/u, 'the in-place override must not pin a preset either');
});
