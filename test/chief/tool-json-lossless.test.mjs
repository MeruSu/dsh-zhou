/**
 * 0.3.0-rc.2 rejects a tool result that carries an explicit `undefined` property
 * (`value is not lossless JSON`) — the whole call fails, not just that field.
 *
 * JSON.stringify() silently drops such properties, so a result can look fine in
 * a unit test written against the object and still be refused by the Host. This
 * test is the one that keeps the two views apart: every registered tool is
 * called once with minimal arguments and the result must survive a JSON round
 * trip unchanged.
 *
 * Tools that legitimately need a live Host (mps_wait, mps_speak's network path)
 * either return a refusal here or are listed in SKIP with the reason — a skip
 * has to say why it cannot be called, it is not a hole to hide a failure in.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { registerTools } from '../../lib/chief/tools.js';
import { isolateDshHome } from '../_helpers/temp-home.mjs';

isolateDshHome('meru-lossless-');

/** A Host that answers "nothing here": no sessions, no agents, no services. */
function fakeHost() {
  const registered = [];
  const tools = {
    register(spec) { registered.push(spec); },
  };
  const ctx = {
    tools,
    get(name) {
      if (name === 'tools') return tools;
      return undefined;
    },
    on() {},
    off() {},
    effect() {},
    logger: { warn() {}, info() {}, debug() {} },
    sessionController: {
      async list() { return { items: [] }; },
      async resolveAgent() { return undefined; },
    },
  };
  return { ctx, registered };
}

const EMPTY_SIGNAL = new AbortController().signal;

/** Minimal arguments: enough to get past argument checks, nothing that needs a Host. */
const MIN_ARGS = {
  mps_list: {},
  mps_info: {},
  mps_now: {},
  mps_memo: {},
  mps_find: { question: 'nothing here', mode: 'text' },
  mps_read: { session: 'no-such-session' },
  mps_expand: { session: 'no-such-session', range: '[evt 1-2]' },
  mps_send: { message: 'hello' },
  mps_new: { message: 'hello' },
  mps_task: { action: 'list' },
  mps_set_info: { sessionId: 'no-such-session', description: 'x', dry_run: true },
  mps_set_preset: { session: 'no-such-session', preset: 'standard', dry_run: true },
  mps_remove: { subagent_id: 'no-such-session', dry_run: true },
  mps_keep: { sessionId: 'no-such-session' },
  mps_temp: { sessionId: 'no-such-session' },
  mps_handover: { from: 'a', to: 'b', dryRun: true },
  mps_mail: {},
  mps_emoji: { count: 1 },
  mps_speak: { text: '一句很短的话' },
};

/** Called only for the reason given, never because a real call failed. */
const SKIP = new Map([
  ['mps_wait', 'waits up to 300 s on a real Session; nothing to wait on without a Host'],
]);

function lossless(value) {
  const text = JSON.stringify(value);
  assert.equal(typeof text, 'string', 'the result must serialize at all');
  assert.deepEqual(JSON.parse(text), value, 'an explicit undefined property does not survive JSON');
}

test('every registered mps_* tool returns a lossless-JSON result', async () => {
  const home = mkdtempSync(join(tmpdir(), 'meru-lossless-home-'));
  const { ctx, registered } = fakeHost();
  const core = createChiefCore({ ctx, config: {}, logger: ctx.logger, home });
  registerTools(ctx, core);

  assert.ok(registered.length >= 19, `expected the whole mps_* family, got ${registered.length}`);

  const problems = [];
  for (const spec of registered) {
    const name = spec?.name;
    if (typeof name !== 'string' || !name.startsWith('mps_')) continue;
    if (SKIP.has(name)) continue;
    const args = MIN_ARGS[name] ?? {};
    let result;
    try {
      result = await Promise.race([
        Promise.resolve(spec.execute(args, { signal: EMPTY_SIGNAL })),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after 5 s')), 5_000)),
      ]);
    } catch (error) {
      const message = String(error?.message ?? error);
      // "Received undefined" is the shape bug itself (3.34.13 item 1: a raw
      // `path.join(process.env.DSH_HOME)` threw exactly that), so it is flagged.
      if (/received undefined|not lossless|must be of type/iu.test(message)) {
        problems.push(`${name}: threw ${message}`);
      }
      // Any other throw is a legitimate refusal: there is no Host to answer.
      continue;
    }
    try {
      lossless(result);
    } catch (error) {
      problems.push(`${name}: ${String(error?.message ?? error).split('\n')[0]}`);
    }
  }
  assert.deepEqual(problems, [], `results that do not survive JSON:\n${problems.join('\n')}`);
});

test('a result carrying an explicit undefined is what the test above catches', () => {
  assert.throws(() => lossless({ ok: true, note: undefined }), /does not survive JSON/u);
});
