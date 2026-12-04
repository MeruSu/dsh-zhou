import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  mainBrainPath,
  readMainBrain,
  readMainBrainState,
  resolveMainBrain,
  writeMainBrain,
} from '../../lib/chief/main-brain.js';
import { createChiefCore } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

// Never let a test write the real DSH_HOME (learned 2026-11-29).
isolateDshHome();

/**
 * The main brain id is data, not code: `<DSH_HOME>/session-core/mainbrain.json`
 * first, and the configured value only seeds that file when it does not exist.
 *
 * Since 3.3.3 a file that exists is never overwritten — the old "heal whenever it
 * disagrees" rule put the built-in default back over a hand-edited pointer, and
 * did it hardest when the file was merely unreadable.
 */
function tempHome() {
  const home = mkdtempSync(join(tmpdir(), 'meru-mainbrain-'));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const md5 = (file) => createHash('md5').update(readFileSync(file)).digest('hex');

test('the file wins over an explicit config value, and the file is not touched', () => {
  const { home, cleanup } = tempHome();
  try {
    const file = mainBrainPath(home);
    writeMainBrain(file, 'session-file-says-that');
    const before = md5(file);
    const warnings = [];
    const result = resolveMainBrain({
      home,
      explicitConfig: 'session-config-says-this',
      fallback: 'session-default-neither',
      warn: (message) => warnings.push(message),
    });
    assert.equal(result.mainBrainId, 'session-file-says-that');
    assert.equal(result.source, 'file');
    assert.equal(result.written, false);
    assert.equal(result.health, 'ok');
    assert.equal(md5(file), before, 'an existing file must stay byte-identical');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /session-file-says-that/u);
    assert.match(warnings[0], /session-config-says-this/u);
  } finally {
    cleanup();
  }
});

test('an explicit config value only seeds a home that has no file', () => {
  const { home, cleanup } = tempHome();
  try {
    const file = mainBrainPath(home);
    assert.equal(existsSync(file), false);
    const result = resolveMainBrain({ home, explicitConfig: 'session-config-says-this', fallback: 's-default' });
    assert.equal(result.mainBrainId, 'session-config-says-this');
    assert.equal(result.source, 'config');
    assert.equal(result.written, true);
    assert.equal(result.health, 'absent');
    assert.equal(readMainBrain(file), 'session-config-says-this');
  } finally {
    cleanup();
  }
});

test('the pointer file beats the built-in default', () => {
  const { home, cleanup } = tempHome();
  try {
    const file = mainBrainPath(home);
    mkdirSync(join(home, 'session-core'), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ mainBrainId: 's-from-file' })}\n`, 'utf8');
    const result = resolveMainBrain({ home, fallback: 's-default' });
    assert.equal(result.mainBrainId, 's-from-file');
    assert.equal(result.source, 'file');
    assert.equal(result.written, false);
  } finally {
    cleanup();
  }
});

test('a missing file is created from the default, so nobody has to make it by hand', () => {
  const { home, cleanup } = tempHome();
  try {
    const file = mainBrainPath(home);
    assert.equal(existsSync(file), false);
    const result = resolveMainBrain({ home, fallback: 's-default' });
    assert.equal(result.mainBrainId, 's-default');
    assert.equal(result.source, 'default');
    assert.equal(result.written, true);
    assert.equal(readMainBrain(file), 's-default');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(raw.mainBrainId, 's-default');
    assert.match(raw.updatedAt, /^\d{4}-\d{2}-\d{2}T/u);
  } finally {
    cleanup();
  }
});

test('no compatibility: a renamed key leaves the file alone and seeds nothing over it', () => {
  const { home, cleanup } = tempHome();
  try {
    const file = mainBrainPath(home);
    mkdirSync(join(home, 'session-core'), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ rootSessionId: 's-old', chiefSessionId: 's-older' })}\n`, 'utf8');
    const before = md5(file);
    const result = resolveMainBrain({ home, fallback: 's-default', warn() {} });
    assert.equal(result.mainBrainId, 's-default');
    assert.equal(result.source, 'default');
    assert.equal(result.written, false);
    assert.equal(md5(file), before, 'the old file must be kept verbatim');
  } finally {
    cleanup();
  }
});

test('an unreadable file is copied once and stays byte-identical — never replaced', () => {
  const { home, cleanup } = tempHome();
  try {
    const file = mainBrainPath(home);
    mkdirSync(join(home, 'session-core'), { recursive: true });
    writeFileSync(file, '{ not json', 'utf8');
    const before = md5(file);
    const warnings = [];
    const result = resolveMainBrain({ home, fallback: 's-default', warn: (message) => warnings.push(message) });

    assert.equal(result.mainBrainId, 's-default', 'this run carries the bootstrap value in memory');
    assert.equal(result.source, 'default');
    assert.equal(result.written, false);
    assert.equal(result.health, 'unreadable');
    assert.equal(md5(file), before, 'the original must be untouched');

    const copies = readdirSync(join(home, 'session-core')).filter((name) => name.includes('.broken-'));
    assert.equal(copies.length, 1, 'exactly one evidence copy');
    assert.equal(typeof result.brokenCopy, 'string');
    assert.equal(readFileSync(join(home, 'session-core', copies[0]), 'utf8'), '{ not json');

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /cannot read/u);
    assert.match(warnings[0], /s-default/u);

    // A second start must not pile up copies.
    resolveMainBrain({ home, fallback: 's-default', warn() {} });
    assert.equal(readdirSync(join(home, 'session-core')).filter((name) => name.includes('.broken-')).length, 1);
    assert.equal(md5(file), before);
  } finally {
    cleanup();
  }
});

test('readMainBrainState tells absent from unreadable', () => {
  const { home, cleanup } = tempHome();
  try {
    const file = mainBrainPath(home);
    assert.equal(readMainBrainState(file).status, 'absent');
    mkdirSync(join(home, 'session-core'), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ mainBrainId: '   ' })}\n`, 'utf8');
    const empty = readMainBrainState(file);
    assert.equal(empty.status, 'unreadable');
    writeFileSync(file, `${JSON.stringify({ mainBrainId: 's-ok' })}\n`, 'utf8');
    assert.deepEqual(readMainBrainState(file), { status: 'ok', id: 's-ok' });
    // The old signature keeps working for callers that only want the value.
    assert.equal(readMainBrain(file), 's-ok');
  } finally {
    cleanup();
  }
});

test('core reads the pointer file on start and reports where it came from', () => {
  const home = process.env.DSH_HOME;
  mkdirSync(join(home, 'session-core'), { recursive: true });
  writeFileSync(mainBrainPath(home), `${JSON.stringify({ mainBrainId: 's-main' })}\n`, 'utf8');
  const core = createChiefCore({
    ctx: { get: () => undefined, on() {}, logger: { warn() {}, info() {} } },
    config: { persistState: false },
    persist: false,
  });
  assert.equal(core.config.mainBrainId, 's-main');
  assert.equal(core.mainBrainSource, 'file');
});

test('a leaderless report is really delivered to the main brain from the file', async () => {
  const home = process.env.DSH_HOME;
  const delivered = [];
  try {
    mkdirSync(join(home, 'session-core'), { recursive: true });
    writeFileSync(mainBrainPath(home), `${JSON.stringify({ mainBrainId: 's-main' })}\n`, 'utf8');
    const ctx = {
      sessionController: {
        async list() {
          return { items: [{ sessionId: 's-main', cwd: 'C:/main', title: '主脑', running: false, projections: { values: { agentPreset: { ver: 1, seq: 1, val: 'chief' } } } }] };
        },
        async resolveAgent(sessionId) {
          return {
            agent: {
              id: sessionId,
              followup(message) {
                delivered.push({ sessionId, message });
              },
              get isRunning() {
                return false;
              },
            },
          };
        },
      },
      get: () => undefined,
      on() {},
      logger: { warn() {}, info() {} },
    };
    const core = createChiefCore({ ctx, config: { persistState: false }, logger: ctx.logger, persist: false });
    // A Session outside the tree: no leader, no roster row of its own.
    const result = await core.sendLeader({ message: '测试汇报', sender: { id: 's-lone' } });
    assert.equal(result.target.sessionId, 's-main');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].sessionId, 's-main');
    assert.match(JSON.stringify(delivered[0].message), /测试汇报/u);
  } finally {
  }
});

test('a chief reporting with no leader is told it cannot report to itself', async () => {  const home = process.env.DSH_HOME;
  try {
    mkdirSync(join(home, 'session-core'), { recursive: true });
    writeFileSync(mainBrainPath(home), `${JSON.stringify({ mainBrainId: 's-main' })}\n`, 'utf8');
    const ctx = {
      sessionController: {
        async list() {
          return { items: [{ sessionId: 's-main', cwd: 'C:/main', title: '主脑', running: false }] };
        },
        async resolveAgent() {
          return { agent: { id: 's-main', followup() {}, isRunning: false } };
        },
      },
      get: () => undefined,
      on() {},
      logger: { warn() {}, info() {} },
    };
    const core = createChiefCore({ ctx, config: { persistState: false }, logger: ctx.logger, persist: false });
    await core.rosterTouch({ sessionId: 's-main', preset: 'chief', invoked: true });
    const result = await core.sendLeader({ message: '自己给自己', sender: { id: 's-main' } });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'leaderless_self');
    assert.match(result.note, /没有上级可报/u);
  } finally {
  }
});

test('a report reaches a peer explicitly — level never limits reach', async () => {
  const delivered = [];
  const ctx = {
    sessionController: {
      async list() {
        return {
          items: [
            { sessionId: 's-mid', cwd: 'C:/w', title: '中', running: false },
            { sessionId: 's-peer', cwd: 'C:/w', title: '同僚', running: false },
          ],
        };
      },
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, followup(message) { delivered.push({ sessionId, message }); }, isRunning: false } };
      },
    },
    get: () => undefined,
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({ ctx, config: { persistState: false, mainBrainId: 's-mid' }, logger: ctx.logger, persist: false });
  await core.rosterTouch({ sessionId: 's-mid', preset: 'chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', preset: 'dev', createdBy: 's-mid', invoked: true });
  await core.rosterTouch({ sessionId: 's-peer', preset: 'dev', createdBy: 's-mid', invoked: true });
  const result = await core.sendLeader({ message: '给同僚', to: 's-peer', sender: { id: 's-dev' } });
  assert.equal(result.target.sessionId, 's-peer');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sessionId, 's-peer');
});
