import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The board is click-to-open, so the drawer is the only place a task's content
 * can be seen — and up to 3.5.0 the host half dropped it: the drawer could show
 * a title and "6 条 notes", never the six notes. These tests pin the opposite:
 * what the ledger stores is what the drawer draws.
 *
 * Three guards are part of the contract, not implementation details:
 * - single strings stop at 4000 characters (a pasted 2 MB log must not travel);
 * - list fields stop at 200 entries (a runaway ledger must not hang the page);
 * - `notes` keeps its old meaning as a count, because the card badge reads it.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const { describeTasks, tasksStatePath } = await import(`file://${join(root, 'lib', 'chief', 'task-board.js')}`);

function withHome(tasks) {
  const home = mkdtempSync(join(tmpdir(), 'meru-tasks-detail-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const file = tasksStatePath(home);
  mkdirSync(join(home, 'session-core'), { recursive: true });
  writeFileSync(file, JSON.stringify({ tasks: { tasks } }));
  return {
    home,
    cleanup() {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const base = (over) => ({
  taskId: 't-1',
  title: 'one',
  status: 'ready',
  owner: 'session-owner',
  assignee: 'session-worker',
  module: 'chief',
  kind: 'work',
  cwd: 'C:\\Meru\\Shared',
  workspace: 'C:\\Meru\\Shared',
  acceptance: ['限额 1024 B', '超限报错并指名'],
  constraints: ['不许自动裁剪'],
  evidence: ['npm test → 552 pass'],
  notes: [
    { at: 1000, by: 'session-owner', text: '第一条' },
    { at: 2000, by: 'session-worker', text: '第二条' },
  ],
  last: { at: 3000, from: 'session-worker', kind: 'conclusion', messageId: 'm-1', threadId: 'th-1', preview: '做完了' },
  timeoutMinutes: 15,
  timeoutDeadline: 4000,
  createdAt: 100,
  updatedAt: 3000,
  closedAt: null,
  ...over,
});

async function read(tasks) {
  const box = withHome(tasks);
  try {
    return await describeTasks();
  } finally {
    box.cleanup();
  }
}

test('the drawer gets the text, not just the counts', async () => {
  const data = await read([base()]);
  assert.equal(data.ok, true);
  const row = data.tasks[0];
  assert.deepEqual(row.acceptance, ['限额 1024 B', '超限报错并指名']);
  assert.deepEqual(row.constraints, ['不许自动裁剪']);
  assert.deepEqual(row.evidence, ['npm test → 552 pass']);
  assert.equal(row.notes, 2, 'the badge keeps counting');
  assert.deepEqual(row.noteEntries, [
    { at: 1000, by: 'session-owner', text: '第一条' },
    { at: 2000, by: 'session-worker', text: '第二条' },
  ]);
  assert.equal(row.module, 'chief');
  assert.equal(row.kind, 'work');
  assert.equal(row.cwd, 'C:\\Meru\\Shared');
  assert.equal(row.timeoutMinutes, 15);
  assert.equal(row.timeoutDeadline, 4000);
});

test('the last message keeps its author, kind and preview', async () => {
  const data = await read([base()]);
  const row = data.tasks[0];
  assert.equal(row.last.from, 'session-worker');
  assert.equal(row.last.kind, 'conclusion');
  assert.equal(row.last.messageId, 'm-1');
  assert.equal(row.last.threadId, 'th-1');
  assert.equal(row.last.preview, '做完了');
  assert.equal(row.last.at, 3000);
});

test('one huge string is clipped, and the clipping is visible', async () => {
  const huge = 'x'.repeat(9000);
  const data = await read([base({ acceptance: [huge], evidence: [huge, 'short'] })]);
  const row = data.tasks[0];
  assert.equal(row.acceptance[0].length, 4001, '4000 characters plus the ellipsis');
  assert.ok(row.acceptance[0].endsWith('…'));
  assert.equal(row.evidence[1], 'short', 'a short entry next to a clipped one stays whole');
});

test('a runaway list is capped but the count still tells the truth', async () => {
  const notes = Array.from({ length: 300 }, (_, index) => ({ at: index, by: 's', text: `n${index}` }));
  const data = await read([base({ notes, evidence: Array.from({ length: 300 }, () => 'e') })]);
  const row = data.tasks[0];
  assert.equal(row.notes, 300, 'the badge counts every note');
  assert.equal(row.noteEntries.length, 200, 'only 200 travel');
  assert.equal(row.evidence.length, 200);
});

test('a task written by an older version has no holes in its shape', async () => {
  const data = await read([{ taskId: 't-old', title: 'old', status: 'open', createdAt: 1, updatedAt: 1 }]);
  const row = data.tasks[0];
  assert.deepEqual(row.acceptance, []);
  assert.deepEqual(row.constraints, []);
  assert.deepEqual(row.evidence, []);
  assert.deepEqual(row.noteEntries, []);
  assert.deepEqual(row.threadIds, []);
  assert.equal(row.last, null);
  assert.equal(row.notes, 0);
  assert.equal(row.owner, null);
  assert.equal(row.assignee, null);
  assert.equal(row.module, '');
  assert.equal(row.timeoutMinutes, null);
});

test('malformed note entries are dropped instead of guessed at', async () => {
  const data = await read([base({
    notes: [null, 'a bare string', { at: 'nope', by: 7, text: 'kept' }, { at: 5, by: 's', text: '' }],
  })]);
  const row = data.tasks[0];
  assert.deepEqual(row.noteEntries, [{ at: null, by: null, text: 'kept' }]);
  assert.equal(row.notes, 4, 'the count follows the ledger, not the projection');
});
