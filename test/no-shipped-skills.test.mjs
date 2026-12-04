import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 3.19.0 — the npm package ships no skills of its own.
 *
 * Until 3.18.1 `cordis.patch.yml` added the package's own `skills/` directory to
 * every preset's `customSkillDirs`, next to the one that comes from
 * `@deepseek-ai/dsh-agent-preset`. On a machine with many presets that made the
 * same handbook appear once per preset, and the extra root was the one that
 * broke whenever a install half-finished. The package now ships no `skills/`
 * at all: the handbook that used to live there is a plain Markdown page under
 * `docs/`, which never enters the tarball.
 *
 * These tests read the real `package.json`, the real patch document and the real
 * tree, so putting `"skills"` back into `files`, restoring the directory, or
 * re-adding a `dsh-zhou/package.json` skill root turns them red.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');

test('package.json no longer lists skills in "files"', () => {
  assert.ok(Array.isArray(pkg.files), 'package.json must declare a files array');
  assert.ok(
    !pkg.files.includes('skills'),
    'package.json still ships "skills" — 3.19.0 dropped it on purpose',
  );
  assert.ok(pkg.files.includes('lib'), 'sanity: the rest of the payload is still listed');
});

test('the package directory has no skills/ folder', () => {
  assert.equal(
    existsSync(path.join(root, 'skills')),
    false,
    'skills/ is back on disk — the handbook belongs in docs/, not in the package',
  );
});

test('the handbook survived as docs/lead-init.md', () => {
  const doc = path.join(root, 'docs', 'lead-init.md');
  assert.ok(existsSync(doc), 'docs/lead-init.md is missing');
  const text = readFileSync(doc, 'utf8');
  assert.match(text, /^# /, 'the handbook should start with a heading, not YAML frontmatter');
  assert.ok(!text.startsWith('---'), 'a leading --- would make the page look like a SKILL.md');
  assert.match(text, /lead-init/);
});

test('no preset adds the package\'s own skills root any more', () => {
  const ownRoot = /resolve\('dsh-zhou\/package\.json'\)[\s\S]{0,40}?skills/;
  const ownRootFolded = /dsh-zhou\/package\.json'\)\),\s*\n\s*'skills'\)/;
  assert.equal(ownRoot.test(patch), false, 'a block still mounts dsh-zhou/skills');
  assert.equal(ownRootFolded.test(patch), false, 'a folded block still mounts dsh-zhou/skills');
  // The official root must stay: it is the only skill directory the host needs.
  assert.ok(
    patch.includes("resolve('@deepseek-ai/dsh-agent-preset/package.json')"),
    'the official skill root disappeared too — that would hide every handbook',
  );
});

test('the pre-publish gate refuses any package/skills/ entry', () => {
  const gate = readFileSync(path.join(root, 'tools', 'precheck-publish.mjs'), 'utf8');
  assert.match(gate, /package\\\/skills\\\//, 'the gate no longer screens the tarball for skills/');
  assert.match(gate, /skills\/ must not exist in the package directory/);
});
