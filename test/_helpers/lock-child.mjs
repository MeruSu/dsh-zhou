/**
 * A child process for the cross-process lock tests (3.12.0).
 *
 * Usage: node lock-child.mjs <target-file> <log-file> <hold-ms> [wait-ms]
 *
 * It takes the lock, appends `enter <pid>` to the shared log, holds for
 * `hold-ms`, appends `leave <pid>`, and releases. If it cannot get the lock it
 * appends `busy <pid> <code>` and exits non-zero — the parent asserts on both.
 *
 * `stdio` is inherited by the parent, so it must not write to stdout.
 */
import fs from 'node:fs';
import { withFileLock } from '../../lib/chief/file-lock.js';

const [target, log, holdMs, waitMs] = process.argv.slice(2);
const append = (line) => fs.appendFileSync(log, `${line} ${process.pid} ${Date.now()}\n`);

try {
  await withFileLock(target, async () => {
    append('enter');
    await new Promise((resolve) => setTimeout(resolve, Number(holdMs ?? 20)));
    append('leave');
  }, { waitMs: Number(waitMs ?? 3000) });
} catch (err) {
  append(`busy ${err.code ?? 'unknown'}`);
  process.exitCode = 1;
}
