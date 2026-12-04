/**
 * 3.9.0: a subagent is identified by its own header, not only by the parent's
 * `subagent/catalog` row.
 *
 * Field failure this file protects against: five real Sessions failed every ten
 * minutes with `E_RM_NOT_SUBAGENT: no subagent/catalog event for 0117bfb7-…`,
 * because the parent ledger never got a catalog row for them. Their own first
 * frame had said `origin: "subagent"` + `parentSession` since the moment they
 * were created, so they were removable all along.
 *
 * 三条不许破的线：
 *   1. 身份以子会话自己首帧为准，父账本缺 catalog 不构成"不是子会话"；
 *   2. 没有 catalog 行时**不碰父账本一个字节**，更不补写/伪造事件；
 *   3. 父账本里找不到某个子会话的 catalog，不影响同一次清理里别的子会话。
 *
 * Run: node test\chief\remove-by-header.test.mjs
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { applySubagentRemoval, planSubagentRemoval, readChildIdentity } from '../../lib/chief/subagent-removal.js';

const PARENT_ID = 'session-parent-0001';
const CHILD_ID = 'session-child-0001';
const SIBLING_ID = 'session-sibling-0001';
const OTHER_ID = 'session-other';
const CWD = 'C:\\tmp\\ws';
const GROUP = '--C-tmp-ws--';
const T0 = 1795111000000;

const frameOf = (events) => zstdCompressSync(Buffer.from(events.map((event) => `${JSON.stringify(event)}\n`).join(''), 'utf8'));

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Every event of a ledger, decoded by hand (独立于被测模块). */
function readEvents(file) {
  const text = zstdDecompressSync(readFileSync(file)).toString('utf8');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

/** Parent ledger: header + a few events; the catalog row is optional. */
function parentLedger(catalogIds = []) {
  const events = [
    { type: 'session', version: 4, id: PARENT_ID, createdAt: T0, cwd: CWD, isSeeded: false, delegationDepth: 0, agentPreset: 'prunus' },
    { type: 'user/message', seq: 0, time: T0, data: { turn: 1, step: 0, message: { role: 'user', content: 'go' } } },
  ];
  let seq = 1;
  for (const childId of catalogIds) {
    events.push({
      type: 'subagent/catalog',
      seq,
      time: T0 + seq,
      data: { childId, parentSessionId: PARENT_ID, preset: 'prunus', title: childId, createdAt: T0 + seq },
    });
    seq += 1;
  }
  events.push({ type: 'step/start', seq, time: T0 + seq, data: { turn: 1, step: 1 } });
  return frameOf(events);
}

/** A child Session whose own header is the only evidence of subagency. */
function childLedger({ id, origin = 'subagent', parentSession = PARENT_ID }) {
  const header = { type: 'session', version: 4, id, createdAt: T0, cwd: CWD, isSubagent: true, delegationDepth: 1 };
  if (origin !== '') header.origin = origin;
  if (parentSession !== '') header.parentSession = parentSession;
  return frameOf([header]);
}

function workspaceDocument() {
  return {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-1'], defaultWorkspaceId: 'ws-1', sessionIds: [CHILD_ID, SIBLING_ID] },
    tables: {
      workspaces: {
        'ws-1': { path: CWD, title: 'ws', sessionIds: [CHILD_ID, SIBLING_ID, OTHER_ID], pinnedSessionIds: [], archivedSessionIds: [], createdAt: 1, updatedAt: 2 },
      },
    },
  };
}

/**
 * A DSH home with a parent, one or two children, a registry and a projcache.
 *
 * @param {object} [options] - what the parent ledger and the children look like.
 * @param {string[]} [options.catalogIds] - which children the parent wrote a row for.
 * @param {object} [options.children] - childId -> header overrides.
 * @param {boolean} [options.withSibling] - add the second child directory.
 */
function makeHome({ catalogIds = [], children = {}, withSibling = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'meru-header-'));
  const groupDir = join(home, 'sessions', GROUP);
  mkdirSync(join(groupDir, PARENT_ID), { recursive: true });
  writeFileSync(join(groupDir, PARENT_ID, 'session.v4.jsonl.zstd'), parentLedger(catalogIds));
  mkdirSync(join(groupDir, CHILD_ID, 'notes'), { recursive: true });
  writeFileSync(join(groupDir, CHILD_ID, 'session.v4.jsonl.zstd'), childLedger({ id: CHILD_ID, ...children[CHILD_ID] }));
  writeFileSync(join(groupDir, CHILD_ID, 'notes', 'todo.md'), '# todo\n');
  if (withSibling) {
    mkdirSync(join(groupDir, SIBLING_ID), { recursive: true });
    writeFileSync(join(groupDir, SIBLING_ID, 'session.v4.jsonl.zstd'), childLedger({ id: SIBLING_ID, ...children[SIBLING_ID] }));
  }
  const storages = join(home, 'storages');
  mkdirSync(join(storages, 'session_projcache', 'sessions'), { recursive: true });
  writeFileSync(join(storages, 'workspace.json'), `${JSON.stringify(workspaceDocument(), null, 2)}\n`, 'utf8');
  writeFileSync(join(storages, 'session_projcache', 'sessions', `${CHILD_ID}.json`), '{"cache":"child"}\n');
  writeFileSync(join(storages, 'session_projcache', 'sessions', `${OTHER_ID}.json`), '{"cache":"other"}\n');
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  return {
    home,
    cleanup,
    parentLedger: join(groupDir, PARENT_ID, 'session.v4.jsonl.zstd'),
    childDir: join(groupDir, CHILD_ID),
    siblingDir: join(groupDir, SIBLING_ID),
    workspaceJson: join(storages, 'workspace.json'),
    backupRoot: join(home, 'backup'),
  };
}

const plan = (world, childId = CHILD_ID) => planSubagentRemoval({
  home: world.home,
  childId,
  parentId: PARENT_ID,
  parentCwd: CWD,
});

test('the child header alone identifies a subagent when the parent has no catalog row', () => {
  const world = makeHome();
  try {
    assert.deepEqual(readChildIdentity(world.childDir), { origin: 'subagent', parentSession: PARENT_ID });

    const planned = plan(world);
    assert.equal(planned.ok, true, planned.reason);
    assert.equal(planned.plan.identity, 'header');
    assert.equal(planned.plan.catalogEntries, 0);
    assert.equal(planned.plan.alreadyRemoved, false);
  } finally {
    world.cleanup();
  }
});

test('a ledger with more than one frame still yields its header', () => {
  const world = makeHome();
  try {
    // Real ledgers append one frame per turn. The header only lives in frame one,
    // so identity must not depend on the whole file decoding as one frame.
    const file = join(world.childDir, 'session.v4.jsonl.zstd');
    const second = frameOf([{ type: 'step/start', seq: 0, time: T0 + 1, data: { turn: 1, step: 1 } }]);
    writeFileSync(file, Buffer.concat([readFileSync(file), second]));
    assert.deepEqual(readChildIdentity(world.childDir), { origin: 'subagent', parentSession: PARENT_ID });

    const planned = plan(world);
    assert.equal(planned.ok, true, planned.reason);
    assert.equal(planned.plan.identity, 'header');
  } finally {
    world.cleanup();
  }
});

test('removing a header-identified child leaves the parent ledger byte for byte', () => {
  const world = makeHome();
  try {
    const before = { ledger: sha256(world.parentLedger), events: readEvents(world.parentLedger).length };

    const planned = plan(world);
    assert.equal(planned.ok, true, planned.reason);
    const applied = applySubagentRemoval({
      plan: planned.plan,
      childId: CHILD_ID,
      home: world.home,
      backupRoot: world.backupRoot,
    });
    assert.equal(applied.ok, true, applied.reason);

    // (1) The ledger is not opened for writing at all: same bytes, same events.
    assert.equal(sha256(world.parentLedger), before.ledger, 'the parent ledger must not change');
    const after = readEvents(world.parentLedger);
    assert.equal(after.length, before.events, 'no event may be added or dropped');
    assert.equal(after.some((event) => event.type === 'subagent/catalog'), false, 'no catalog row may be invented');

    // (2) The child is gone from disk, and its backup holds the whole tree.
    assert.equal(existsSync(world.childDir), false, 'the child directory must be gone');
    assert.equal(existsSync(join(applied.outcome.dirMovedTo ?? '', 'notes', 'todo.md')), true, 'the backup must keep the tree');

    // (3) Registry and projection cache no longer point at it; others survive.
    const registry = JSON.parse(readFileSync(world.workspaceJson, 'utf8'));
    assert.deepEqual(registry.global.sessionIds, [SIBLING_ID]);
    assert.deepEqual(registry.tables.workspaces['ws-1'].sessionIds, [SIBLING_ID, OTHER_ID]);
    assert.equal(existsSync(join(world.home, 'storages', 'session_projcache', 'sessions', `${CHILD_ID}.json`)), false);
    assert.equal(existsSync(join(world.home, 'storages', 'session_projcache', 'sessions', `${OTHER_ID}.json`)), true);
  } finally {
    world.cleanup();
  }
});

test('a header that names a different parent is still refused', () => {
  const world = makeHome({ children: { [CHILD_ID]: { parentSession: 'session-someone-else' } } });
  try {
    const planned = plan(world);
    assert.equal(planned.ok, false);
    assert.equal(planned.code, 'E_RM_NOT_SUBAGENT');
    assert.match(planned.reason, /own header does not say it is a subagent/u);
    assert.equal(existsSync(world.childDir), true, 'a refusal touches nothing');
  } finally {
    world.cleanup();
  }
});

test('a header without origin, or with origin "main", is not a subagent', () => {
  for (const over of [{ origin: '' }, { origin: 'main' }]) {
    const world = makeHome({ children: { [CHILD_ID]: over } });
    try {
      const planned = plan(world);
      assert.equal(planned.ok, false, `origin=${over.origin || '(absent)'} must be refused`);
      assert.equal(planned.code, 'E_RM_NOT_SUBAGENT');
    } finally {
      world.cleanup();
    }
  }
});

test('a missing catalog row for one child does not block its catalogued sibling', () => {
  // The parent wrote a row for the sibling, none for the child.
  const world = makeHome({ catalogIds: [SIBLING_ID], withSibling: true });
  try {
    const before = sha256(world.parentLedger);

    const planned = plan(world);
    assert.equal(planned.ok, true, planned.reason);
    assert.equal(planned.plan.identity, 'header');
    const applied = applySubagentRemoval({ plan: planned.plan, childId: CHILD_ID, home: world.home, backupRoot: world.backupRoot });
    assert.equal(applied.ok, true, applied.reason);

    // The sibling's row is untouched, and the ledger still says nothing about
    // the child — no row was added for it.
    const events = readEvents(world.parentLedger);
    const rows = events.filter((event) => event.type === 'subagent/catalog');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].data.childId, SIBLING_ID);
    assert.equal(sha256(world.parentLedger), before, 'a header-only removal must not rewrite the ledger');

    // The sibling is still removable afterwards — one child's identity problem
    // never took the parent's whole catalog with it.
    const sibling = plan(world, SIBLING_ID);
    assert.equal(sibling.ok, true, sibling.reason);
    assert.equal(sibling.plan.identity, 'catalog');
  } finally {
    world.cleanup();
  }
});
