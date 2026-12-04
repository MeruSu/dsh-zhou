/**
 * One Host process for the cross-process ledger tests (3.12.0).
 *
 * Usage: node ledger-writer.mjs <home> <tag> <rounds>
 *
 * Each round touches one roster row and lists one Session in the pending table,
 * then persists. Two of these started together are two Hosts sharing one
 * DSH_HOME — exactly the situation that used to drop rows, because each process
 * held its own copy of both files and wrote it back wholesale.
 *
 * The process is silent on success; it prints the error and exits 1 otherwise,
 * so the parent can tell a bug from a slow start.
 */
import { createChiefCore } from '../../lib/chief/core.js';
import { addPending, pendingPath } from '../../lib/chief/temp-pending.js';

const [home, tag, rounds] = process.argv.slice(2);
process.env.DSH_HOME = home;

const ctx = {
  sessionController: {
    async list() { return { items: [] }; },
    async resolveAgent() { return null; },
  },
  get() { return undefined; },
  on() {},
};

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

try {
  const core = createChiefCore({ ctx, config: {}, logger: { warn() {}, info() {} }, persist: true });
  const count = Number(rounds ?? 20);
  for (let i = 0; i < count; i += 1) {
    const id = `session-${tag}-${i}`;
    await core.rosterTouch({ sessionId: id, title: `${tag} #${i}`, addedBy: 'session-lead' });
    await core.persistNow();
    await addPending(pendingPath(home), { sessionId: id, reason: 'manual' });
    // Long enough for the other process to interleave, short enough to finish.
    await sleep(3);
  }
} catch (err) {
  process.stderr.write(`${tag}: ${err?.stack ?? String(err)}\n`);
  process.exitCode = 1;
}
