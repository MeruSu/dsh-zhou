/* 3.31.1: an accepted `mps_speak` also asks the GUI to bring the caller forward.

   dsh-zhou only PRODUCES the request; dsh-meru reads it. The two plugins share
   nothing but one file, `<DSH_HOME>/dsh-meru/focus.json`, so these cases are the
   whole contract from this side:

     1. `ok: true`  → the file exists, names the calling Session, and carries a
        millisecond timestamp with `reason: "speak"`.
     2. `ok: false` → nothing is written (a refused clip did not happen).
     3. a write that throws → the tool's answer is untouched and the failure is
        only a warning: the focus switch is a side effect, never a failure.
     4. no caller id → nothing is written, never an empty `sessionId`. */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createChiefCore } from '../../lib/chief/core.js'
import { registerTools } from '../../lib/chief/tools.js'

import { isolateDshHome } from '../_helpers/temp-home.mjs'

isolateDshHome('meru-speak-focus-')

const CALLER = 's-focus-caller'

function makeHost({ home, speak }) {
  const rows = [
    { sessionId: CALLER, title: 'caller', cwd: 'C:\\caller', projections: { values: { agentPreset: 'dev' } } },
  ];
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, when: options?.when, definition });
        return () => {};
      },
    },
    sessionController: {
      async list() { return { items: rows }; },
      async resolveAgent(sessionId) { return { agent: { id: sessionId, inbox: { nextTurn: [], nextStep: [] } } }; },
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
    config: { persistState: false },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  core.home = home;
  core.speak = speak;
  registerTools(ctx, core);
  const tool = (name) => regs.find((entry) => entry.name === name)?.definition;
  return { core, tool };
}

const focusPath = (home) => join(home, 'dsh-meru', 'focus.json')
const execFor = (id) => ({ agent: { id, session: { header: { agentPreset: 'dev' } } } })

test('3.31.1: an accepted clip names the calling Session in focus.json', async () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-focus-'))
  const accepted = { ok: true, id: 'clip-1', priority: 2 };
  const { tool } = makeHost({ home, speak: async () => accepted });
  const before = Date.now();

  const value = await tool('mps_speak').execute({ text: '一句话' }, execFor(CALLER));

  assert.deepEqual(value, accepted, 'the tool answer is exactly what core.speak returned');
  assert.equal(existsSync(focusPath(home)), true, 'the request file was created');
  const request = JSON.parse(readFileSync(focusPath(home), 'utf8'));
  assert.equal(request.sessionId, CALLER);
  assert.equal(request.reason, 'speak');
  assert.equal(Number.isFinite(request.at), true, 'at is a number');
  assert.ok(request.at >= before, 'at is a millisecond stamp from this call');
  assert.deepEqual(Object.keys(request).sort(), ['at', 'reason', 'sessionId'], 'no extra fields');
});

test('3.31.1: a refused clip writes nothing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-focus-'))
  const { tool } = makeHost({ home, speak: async () => ({ ok: false, code: 'E_SPEAK_TOO_LONG', message: 'too long' }) });

  const value = await tool('mps_speak').execute({ text: 'x'.repeat(400) }, execFor(CALLER));
  assert.equal(value.ok, false);
  assert.equal(existsSync(focusPath(home)), false, 'a refused clip did not happen, so nothing is focused');
});

test('3.31.1: a write that throws leaves the tool answer alone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-focus-'))
  // `dsh-meru` exists as a FILE, so mkdirSync('…/dsh-meru') cannot succeed.
  writeFileSync(join(home, 'dsh-meru'), 'not a directory', 'utf8');
  const accepted = { ok: true, id: 'clip-2', priority: 2 };
  const { tool } = makeHost({ home, speak: async () => accepted });

  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const value = await tool('mps_speak').execute({ text: '一句话' }, execFor(CALLER));
    assert.deepEqual(value, accepted, 'the side effect cannot change the answer');
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.some((line) => line.includes('focus request')), true, 'the failure is only a warning');
});

test('3.31.1: no caller id means no file, never an empty sessionId', async () => {
  const home = mkdtempSync(join(tmpdir(), 'zhou-focus-'))
  const { tool } = makeHost({ home, speak: async () => ({ ok: true, id: 'clip-3', priority: 2 }) });

  await tool('mps_speak').execute({ text: '一句话' }, { agent: {} });
  assert.equal(existsSync(focusPath(home)), false);
});
