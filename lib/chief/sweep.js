/**
 * The boot sweep: one pass over the delivery archive and the task ledger.
 *
 * The trigger is the whole design, and it is deliberately dumb:
 *
 *  - **Nothing runs at startup.** A Host boot is already busy reading ledgers,
 *    resuming Agents and building the UI. This module adds no timer, no file
 *    read, no directory scan — it sits still until something writes.
 *  - **The first write after boot sweeps, once.** A plain in-memory flag:
 *
 *        if (!mem.bootSwept) { mem.bootSwept = true; void sweep(); }
 *
 *    Not awaited, so the write that triggered it is never slowed down. The
 *    flag dies with the process, so "once per boot" is exact without a file.
 *  - **One flag, one sweep, both kinds of record.** The archive and the task
 *    ledger are pruned in the same pass, from the same flag — there is no
 *    second trigger to reconcile with this one.
 *  - **A failure never escapes.** This is bookkeeping, not the product.
 *
 * What it does NOT touch: the sweep log's day files. Those belong to
 * `temp-archive.js`, which prunes its own directory on its own 10-minute
 * timer; folding them in here would mean two owners for one directory.
 *
 * @module dsh-zhou/chief/sweep
 */

import { pruneMessages } from './message-archive.js';

/**
 * Build a sweeper. The returned object holds the flag; create one per Host.
 *
 * @param {object} [options] - sweeper input.
 * @param {string} [options.home] - DSH home.
 * @param {number} [options.retentionDays] - archive window; defaults to 30.
 * @param {object} [options.logger] - host logger (`warn`/`info` optional).
 * @param {() => number} [options.pruneTasks] - task-ledger prune; returns how
 *   many it dropped. Omitted means "do not touch tasks" (tests).
 * @param {() => number} [options.clock] - epoch-ms clock (tests).
 * @returns {{mem:{bootSwept:boolean}, noteWrite:(now?:number)=>boolean, sweep:(now?:number)=>Promise<object>}}
 */
export function createSweeper(options = {}) {
  const home = options.home;
  const retentionDays = Number.isFinite(options.retentionDays) ? options.retentionDays : 30;
  const logger = options.logger;
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const pruneTasks = typeof options.pruneTasks === 'function' ? options.pruneTasks : null;
  const mem = { bootSwept: false };

  /**
   * One pass over everything that expires. Never throws.
   * @param {number} [now] - epoch ms.
   * @returns {Promise<{deleted:string[], failed:number, tasks:number|null, at:number}>} outcome.
   */
  async function sweep(now = clock()) {
    const outcome = { deleted: [], failed: 0, tasks: null, at: now };

    try {
      const archive = await pruneMessages({ home, now, retentionDays });
      outcome.deleted = archive.deleted;
      outcome.failed = archive.failed.length;
      if (archive.failed.length > 0) {
        logger?.warn?.(`sweep: ${archive.failed.length} archive file(s) could not be deleted`);
      }
    } catch (error) {
      outcome.failed += 1;
      logger?.warn?.(`sweep: archive failed: ${String(error?.message ?? error)}`);
    }

    if (pruneTasks !== null) {
      try {
        outcome.tasks = pruneTasks();
      } catch (error) {
        outcome.failed += 1;
        logger?.warn?.(`sweep: task ledger failed: ${String(error?.message ?? error)}`);
      }
    }

    return outcome;
  }

  /**
   * The trigger — call this from any write. It sweeps on the first call after
   * boot and does nothing at all afterwards.
   *
   * It calls `api.sweep`, not the local `sweep`, so a caller that swaps the
   * method (a test counting passes) sees every real invocation.
   *
   * @param {number} [now] - epoch ms.
   * @returns {boolean} true when this call is the one that started the sweep.
   */
  function noteWrite(now) {
    if (mem.bootSwept) return false;
    mem.bootSwept = true;
    void api.sweep(now).catch(() => {});
    return true;
  }

  const api = { mem, noteWrite, sweep };
  return api;
}
