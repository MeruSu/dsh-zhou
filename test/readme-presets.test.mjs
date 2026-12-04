import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Drift guard: `README.md` answers "which presets does this package ship", and
 * `cordis.patch.yml` is the only place that actually ships them. The two used to
 * be maintained by hand, so adding a preset without a README row (or leaving a
 * retired preset in the table) stayed invisible.
 *
 * Both sides are read from the real files — no fixture — and parsed with small
 * indentation scans, matching the approach in `subagent-presets.test.mjs`: this
 * package has no YAML dependency, and a strict scan that throws on shape changes
 * fails loudly instead of silently matching nothing.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

/** Every `config.id` declared by a `- id: preset-<name>` top-level insert. */
function presetIdsFromPatch() {
  const text = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n');
  const parts = text.split('\n- insert:\n').slice(1);
  assert.ok(parts.length > 0, 'cordis.patch.yml has at least one top-level insert');
  const ids = new Set();
  for (const chunk of parts) {
    const entry = chunk.match(/^ {4}- id: preset-([\w-]+)$/mu);
    if (entry === null) continue; // a host row, not a preset block
    const configAt = chunk.match(/^ {6}config:$/mu);
    assert.ok(configAt, `preset-${entry[1]}: the block declares a config mapping`);
    const tail = chunk.slice(configAt.index + configAt[0].length);
    const id = tail.match(/^ {8}id: ([\w-]+)$/mu);
    assert.ok(id, `preset-${entry[1]}: the config declares an id`);
    assert.ok(!ids.has(id[1]), `preset-${entry[1]}: config.id ${id[1]} is declared once`);
    ids.add(id[1]);
  }
  assert.ok(ids.size > 0, 'cordis.patch.yml declares at least one preset config.id');
  return ids;
}

/** The preset ids listed in the README's `### 预设一览` table, in table order. */
function presetIdsFromReadme() {
  const text = readFileSync(path.join(root, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === '### 预设一览');
  assert.ok(start >= 0, 'README.md carries a `### 预设一览` section');
  const ids = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6} /u.test(line)) break; // the section ends at the next heading
    const row = line.match(/^\| `([\w-]+)` \|/u);
    if (row === null) continue; // the header row and the separator row carry no id
    assert.ok(!ids.includes(row[1]), `README.md lists ${row[1]} once in the preset table`);
    ids.push(row[1]);
  }
  assert.ok(ids.length > 0, 'the README preset table lists at least one backticked preset id');
  return ids;
}

test('the README preset table names exactly the presets the patch ships', () => {
  const shipped = presetIdsFromPatch();
  const documented = new Set(presetIdsFromReadme());

  const missingFromReadme = [...shipped].filter((id) => !documented.has(id)).sort();
  assert.deepEqual(missingFromReadme, [],
    `README.md 的「预设一览」少了这些 id（cordis.patch.yml 已发布）：${missingFromReadme.join(', ')}`);
  const staleInReadme = [...documented].filter((id) => !shipped.has(id)).sort();
  assert.deepEqual(staleInReadme, [],
    `README.md 的「预设一览」还列着 cordis.patch.yml 没有的 id：${staleInReadme.join(', ')}`);
});
