// Integration check for mps_rename against the real Cordis service stack.
//
// Boots the stack from an installed DSH app (`dsh-storage`, `dsh-session`,
// `dsh-session-title`, `dsh-tools`, ...), registers the chief tools on it, and
// drives mps_rename through each branch of its contract: a live rename, a
// second rename that wins, the argument refusals, a session that is not live,
// and a stack without the title service (which must answer UNAVAILABLE rather
// than fail to load).
//
// Everything it writes goes into a fresh temporary directory: the storage root
// is a temp `storages` folder, so the desktop profile and the user's real
// storages are never touched. The app location is overridable with
// DSH_MERU_INTEGRATION_APP; when no app is installed the cases are skipped
// instead of failing, because the stack it boots is not part of this package.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = process.env.DSH_MERU_INTEGRATION_APP
  ?? String.raw`C:\Meru\dsh-alpha\app\node_modules\@deepseek-ai`;
const hasApp = fs.existsSync(APP);
const skip = hasApp ? false : `no DSH app at ${APP} (set DSH_MERU_INTEGRATION_APP)`;

const { registerTools } = await import(pathToFileURL(path.join(PACKAGE, 'lib', 'chief', 'tools.js')).href);

/** Boot a stack with the given packages loaded, then register the chief tools on it. */
async function boot({ withTitle, storageRoot }) {
  const imp = (pkg, suffix = 'lib/index.js') => import(pathToFileURL(path.join(APP, pkg, suffix)).href);
  const { Context } = await imp('cordis');
  const ctx = new Context();
  ctx.provide('typert', { lookups: { register() {} } });
  const load = async (pkg, config) => {
    const mod = await imp(pkg);
    await ctx.plugin(mod.default ?? mod, config);
  };
  await load('dsh-storage', {});
  await load('dsh-storage-json', { root: storageRoot });
  await load('dsh-storage-domain', { backend: 'json' });
  await load('dsh-session', {});
  await load('dsh-session-projection', {});
  await load('dsh-agent', {});
  await load('dsh-system-prompt', {});
  await load('dsh-tools', {});
  await load('dsh-session-projection-cache', { writeEveryEvents: 1, writeIntervalMs: 1 });
  if (withTitle) await load('dsh-session-title', { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 200 });

  const core = {
    config: { deliveryTimeoutMs: 5000 },
    hasReplyWork: () => false,
  };
  // Session store getter on `core` is what mps_rename uses.
  Object.defineProperty(core, 'sessionStore', { get: () => ctx.get('sessions') });

  const captured = new Map();
  const original = ctx.tools.register.bind(ctx.tools);
  ctx.tools.register = (definition, options) => {
    captured.set(definition.name, definition);
    return original(definition, options);
  };
  registerTools(ctx, core);
  return { ctx, captured };
}

test('mps_rename renames live Sessions through the title service', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-integration-'));
  const storageRoot = path.join(root, 'storages');
  const { ctx, captured } = await boot({ withTitle: true, storageRoot });
  try {
    assert.ok(captured.has('mps_rename'), `mps_rename must register; got ${[...captured.keys()].join(',')}`);
    const rename = captured.get('mps_rename');
    const call = (args) => rename.execute(args, {});

    const sessionId = 'integration-chief-rename-' + process.pid;
    const live = ctx.sessions.create(sessionId, { meta: { cwd: root } });
    assert.equal(ctx.sessionTitle.get(live)?.title ?? '', '', 'a fresh Session has no title');

    const first = await call({ sessionId, newTitle: '  跨会话改名-chief✅  ' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.title, '跨会话改名-chief✅', 'the Host strips the surrounding whitespace');
    assert.equal(first.previousTitle, '');
    assert.equal(first.source, 'user');
    assert.ok(Number.isInteger(Number(first.eventSeq)), 'the title event reports a sequence number');

    const second = await call({ sessionId, newTitle: '第二版标题-chief' });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.previousTitle, '跨会话改名-chief✅', 'the receipt echoes the previous title');
    assert.equal(second.title, '第二版标题-chief', 'the latest rename wins');

    const snapshot = ctx.sessionTitle.get(live);
    assert.equal(snapshot?.title, '第二版标题-chief', 'the title service agrees with the receipt');

    const args = async (label, input) => {
      const value = await call(input);
      assert.equal(value.ok, false, `${label} must be refused: ${JSON.stringify(value)}`);
      return value;
    };

    const empty = await args('an empty title', { sessionId, newTitle: '   ' });
    assert.equal(empty.code, 'E_SESSION_RENAME_ARGS');
    const controlOnly = await args('a control-only title', { sessionId, newTitle: '\u001b[31m\u0000\u0007' });
    assert.ok(
      controlOnly.code === 'E_SESSION_RENAME_ARGS' || controlOnly.code === 'E_SESSION_RENAME_FAILED',
      `a title that normalizes to nothing must be refused, got ${controlOnly.code}`,
    );
    const tooLong = await args('a 400-byte title', { sessionId, newTitle: 'x'.repeat(400) });
    assert.equal(tooLong.code, 'E_SESSION_RENAME_ARGS');
    const unknown = await args('an unknown session', { sessionId: 'does-not-exist-' + process.pid, newTitle: 'x' });
    assert.equal(unknown.code, 'E_SESSION_RENAME_NOT_LIVE');
    // The tool registry validates the argument schema before execute runs, so a
    // wrong type or a missing field is a thrown validation error, not a code.
    await assert.rejects(
      () => call({ sessionId, newTitle: 42 }),
      (err) => /invalid arguments/u.test(err.message) && /newTitle/u.test(err.message),
    );
    await assert.rejects(() => call({ sessionId }), (err) => /invalid arguments/u.test(err.message));

    const detached = ctx.sessions.prepare('detached-chief-' + process.pid, { meta: { cwd: root } });
    const detachedResult = await args('a detached session', { sessionId: detached.id, newTitle: 'should fail' });
    assert.equal(detachedResult.code, 'E_SESSION_RENAME_NOT_LIVE');
  } finally {
    await ctx.dispose?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mps_rename answers UNAVAILABLE when the title service is absent', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-integration-bare-'));
  const storageRoot = path.join(root, 'storages');
  const { ctx, captured } = await boot({ withTitle: false, storageRoot });
  try {
    assert.ok(captured.has('mps_rename'), 'mps_rename registers even without dsh-session-title');
    const session = ctx.sessions.create('integration-chief-rename-bare-' + process.pid, { meta: { cwd: root } });
    const value = await captured.get('mps_rename').execute({ sessionId: session.id, newTitle: 'x' }, {});
    assert.equal(value.ok, false);
    assert.equal(value.code, 'E_SESSION_RENAME_UNAVAILABLE');
  } finally {
    await ctx.dispose?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
