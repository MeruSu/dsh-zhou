// 1.12.0: `mps_list` names a stale install in its header.
//
// The point of this feature is the real gap this machine actually has
// (installed 1.7.1, working copy 1.11.0+): a lead editing the tree must notice
// that the desktop app is still running an old build. And the other half
// matters just as much — when the two agree, the line must be ABSENT, not
// dimmed: a warning that is always on is not a warning.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CHIEF = 's-chief';
const DEV = 's-dev';

function makeHost(pending) {
  const rows = [
    { sessionId: CHIEF, title: CHIEF, cwd: 'C:\\chief', projections: { values: { agentPreset: 'chief' } } },
    { sessionId: DEV, title: DEV, cwd: 'C:\\dev', projections: { values: { agentPreset: 'dev' } } },
  ];
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    sessionController: {
      async list() {
        return { items: rows };
      },
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, inbox: { nextTurn: [], nextStep: [] } } };
      },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  for (const [id, preset, createdBy] of [[CHIEF, 'chief', ''], [DEV, 'dev', CHIEF]]) {
    core.roster.upsert({ sessionId: id, title: id, preset, state: 'active', createdBy, description: '' });
  }
  // Injected so the test is true whatever this machine has installed.
  registerTools(ctx, core, { pendingSource: () => pending });
  const definition = regs.find((entry) => entry.name === 'mps_list')?.definition;
  return { definition };
}

const execFor = (id, preset) => ({
  agent: { id, session: { header: { agentPreset: preset, cwd: 'C:\\chief' }, snapshotEvents: () => [] } },
});

const listText = async (pending) => {
  const { definition } = makeHost(pending);
  const value = await definition.execute({}, execFor(CHIEF, 'chief'));
  return definition.output.render({}, value)[0].text;
};

test('a real 1.7.1 → 1.11.0 gap is announced in the mps_list header', async () => {
  const text = await listText({ ok: true, installedVersion: '1.7.1', repoVersion: '1.11.0', inSync: true });
  assert.match(text, /⚠ 装机落后：1\.7\.1 → 1\.11\.0/);
  // It is the header, directly under the count line and above every row.
  const lines = text.split('\n');
  assert.match(lines[0], /^Sessions: /);
  assert.match(lines[1], /^⚠ 装机落后：1\.7\.1 → 1\.11\.0/, 'the warning is the second line');
  const firstRow = lines.findIndex((line) => line.startsWith('- '));
  assert.ok(firstRow > 1, 'the warning must come before the rows');
});

test('when the install matches the working copy the line is absent entirely', async () => {
  const text = await listText({ ok: true, installedVersion: '1.11.0', repoVersion: '1.11.0', inSync: true });
  assert.equal(text.includes('装机落后'), false, 'a matching install must stay silent');
  assert.equal(text.includes('⚠'), false, 'no warning glyph at all');
});

test('a newer install or an unavailable report also stays silent', async () => {
  const newer = await listText({ ok: true, installedVersion: '1.12.0', repoVersion: '1.11.0', inSync: true });
  assert.equal(newer.includes('装机落后'), false);
  const unknown = await listText({ ok: false, reason: 'no tarball' });
  assert.equal(unknown.includes('装机落后'), false);
  const missing = await listText(undefined);
  assert.equal(missing.includes('装机落后'), false);
});
