/**
 * The one write path behind a preset switch.
 *
 * Why this module exists: two entry points answer the same question — the
 * `mps_set_preset` tool (a model asking to change a Session's recorded preset)
 * and the Host route that serves the user's click on the preset chip in the
 * conversation header. They must not grow two implementations: one of them
 * would eventually learn a rule (the live-Session append, the cold-ledger
 * backup, the post-write seq check) that the other does not, and the ledger
 * would disagree with itself depending on who asked. So the gates (who may
 * call, self, archived, running, no-change) stay in the tool, and everything
 * from the registry warning down to the returned receipt lives here.
 *
 * The behaviour is a verbatim move of the former `mps_set_preset` execute
 * body: same note/error text, same steps, same warning placement, same
 * `recordChanged` rule (`seqBefore + 1`), dry runs included.
 *
 * @module dsh-zhou/chief/preset-apply
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { appendPresetFrame, backupLedger, resolveLedgerPath, scanLedger, verifyAppend } from './preset-write.js';
import { resolveBackupRoot } from './subagent-removal.js';

/** `<DSH_HOME>`, the same way tools.js and core.js resolve it. */
const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');

/**
 * Apply one preset change to one Session, through whichever channel owns it.
 *
 * @param {object} options
 * @param {object} options.core - chief core (its `sessionStore` and the row).
 * @param {object} options.ctx - cordis ctx; `get('agentPresets')` is read for a
 *   warning about unknown ids, never for a refusal.
 * @param {{sessionId: string, title?: string, name?: string, state?: string, cwd?: string, busy?: boolean}} options.entry
 *   the target row, already resolved and gated by the caller.
 * @param {string} options.sessionId - the target Session id.
 * @param {string} [options.from] - the preset currently recorded (may be '').
 * @param {string} options.to - the preset to record.
 * @param {boolean} [options.dryRun=true] - report the plan, write nothing.
 * @param {string} [options.callerLabel] - who asked; recorded in the backup
 *   receipt and directory name.
 * @param {string} [options.home] - DSH home; defaults to `$DSH_HOME`.
 * @param {{ok: boolean, root?: string, code?: string, tried?: string[], message?: string}} [options.backupRoot]
 *   pre-resolved backup root; resolved here when omitted.
 * @param {string[]} [options.warnings] - warnings the caller already collected.
 * @param {boolean|null} [options.running] - the caller's own `isRunning` answer
 *   for this row. Passed in so the receipt's `liveNow` cannot contradict the
 *   gate that just ran (a second Host round-trip could).
 * @returns {object} the same receipt shape `mps_set_preset` returns.
 */
export async function applyPreset({
  core,
  ctx,
  entry,
  sessionId,
  from = '',
  to,
  dryRun = true,
  callerLabel = '',
  home = dshHome(),
  backupRoot,
  warnings = [],
  running,
}) {
  const base = {
    sessionId,
    title: entry?.title ?? entry?.name ?? '',
    name: entry?.name ?? '',
    from,
    to,
    channel: 'none',
    applied: false,
    dryRun: dryRun !== false,
    noChange: false,
    effective: 'next-open',
    liveNow: '',
    recordChanged: false,
    seqBefore: -1,
    seqAfter: -1,
    steps: [],
    warnings: [],
  };

  // Unknown preset ids are reported as a warning rather than a refusal: the
  // registry is not guaranteed to be readable from here, and a wrong refusal
  // would block a legitimate switch.
  try {
    const presets = ctx.get('agentPresets', false);
    const known = presets?.list?.() ?? presets?.presets ?? undefined;
    if (Array.isArray(known) && known.length > 0) {
      const ids = known.map((item) => (typeof item === 'string' ? item : item?.id)).filter((id) => typeof id === 'string');
      if (ids.length > 0 && !ids.includes(to)) warnings.push(`"${to}" 不在当前预设注册表里（${ids.join(', ')}）；已按记录写入，加载时会退回默认预设。`);
    }
  } catch { /* registry unreadable: no check */ }

  const sessions = core.sessionStore;
  const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined;
  // 3.20.2: the answer above is seconds old and about the same row; asking a
  // second time cost a Host round-trip and could contradict the first.
  const liveNow = running === true && base.from !== '' ? base.from : '';

  if (live !== undefined && live !== null) {
    if (typeof live.append !== 'function') {
      return { ...base, ok: false, code: 'E_PRESET_APPEND_UNAVAILABLE', channel: 'live', warnings, steps: ['select-channel'], note: '目标在本宿主里是活的，但这个 Session 对象没有 append()；已加载的会话绝不退回文件层（那是 2026-11-26 事故的原型），本次未写入。' };
    }
    if (base.dryRun) {
      return { ...base, ok: true, channel: 'live', applied: false, liveNow, steps: ['select-channel', 'dry-run'], warnings, note: '预演：将用宿主自己的 Session.append 追加一条 agent-preset/selected，记录立刻改；当前这一轮仍是旧预设，下次打开或重启该会话后生效。' };
    }
    const seqBefore = Number.isInteger(live.seq) ? live.seq : -1;
    let event;
    try {
      event = live.append('agent-preset/selected', { agentPreset: to });
    } catch (error) {
      return { ...base, ok: false, code: 'E_PRESET_APPEND_UNAVAILABLE', channel: 'live', warnings, steps: ['select-channel', 'append'], note: `append 失败：${String(error && error.message || error)}` };
    }
    let flushed = false;
    try {
      if (typeof sessions.flush === 'function') flushed = (await sessions.flush(live)) === true;
    } catch (error) {
      warnings.push(`flush 失败（事件已在内存里，不回滚）：${String(error && error.message || error)}`);
    }
    const seqAfter = Number.isInteger(event?.seq) ? event.seq : (Number.isInteger(live.seq) ? live.seq : -1);
    const steps = ['select-channel', 'append'];
    if (flushed) steps.push('flush');
    steps.push('verify');
    const recordChanged = seqBefore >= 0 && seqAfter === seqBefore + 1;
    if (!recordChanged) warnings.push(`追加后 seq 不是 ${seqBefore}+1（实际 ${seqAfter}）；事件可能已落，重试前先重读。`);
    return {
      ...base,
      ok: true,
      channel: 'live',
      applied: true,
      liveNow,
      recordChanged,
      seqBefore,
      seqAfter,
      maxSeq: seqAfter,
      steps,
      warnings,
      note: `记录已改：${base.from} → ${to}。${liveNow === '' ? '目标当前空闲，' : `目标本轮仍在跑 ${liveNow}，`}组合不重载：下次打开或重启该会话后才按 ${to} 重建。`,
    };
  }

  const cwd = typeof entry.cwd === 'string' ? entry.cwd : '';
  const filePath = cwd === '' ? null : resolveLedgerPath({ home, cwd, sessionId });
  if (filePath === null) {
    return { ...base, ok: false, code: 'E_PRESET_PATH_UNKNOWN', channel: 'file', warnings, steps: ['select-channel', 'locate-ledger'], note: '目标不在活运行时，也找不到它的账本文件（cwd 为空或 slug 对不上）；未写入。' };
  }
  const before = scanLedger(filePath);
  if (!before.ok) {
    return { ...base, ok: false, code: 'E_PRESET_LEDGER_CORRUPT', channel: 'file', warnings, steps: ['select-channel', 'locate-ledger', 'scan'], note: `账本帧校验不过（${before.reason}）；一个字节都没写。` };
  }
  if (base.dryRun) {
    return { ...base, ok: true, channel: 'file', applied: false, seqBefore: before.maxSeq, seqAfter: before.maxSeq + 1, maxSeq: before.maxSeq, steps: ['select-channel', 'locate-ledger', 'scan', 'dry-run'], warnings, note: `预演：账本 ${before.frames} 帧 / ${before.events} 条事件，将追加一帧 seq=${before.maxSeq + 1}；下次打开该会话时生效。` };
  }
  let backup;
  const backupHome = backupRoot ?? resolveBackupRoot();
  if (backupHome.ok !== true) {
    return { ...base, ok: false, code: backupHome.code, tried: backupHome.tried, channel: 'file', warnings, steps: ['select-channel', 'locate-ledger', 'backup-root'], note: backupHome.message };
  }
  try {
    backup = backupLedger({ filePath, backupRoot: backupHome.root, sessionId, from: base.from, to, caller: callerLabel, maxSeq: before.maxSeq });
  } catch (error) {
    return { ...base, ok: false, code: 'E_PRESET_PATH_UNKNOWN', channel: 'file', warnings, steps: ['select-channel', 'locate-ledger', 'scan', 'backup'], note: `备份失败，未写入：${String(error && error.message || error)}` };
  }
  let appended;
  try {
    appended = appendPresetFrame({ filePath, preset: to });
  } catch (error) {
    return { ...base, ok: false, code: 'E_PRESET_LEDGER_CORRUPT', channel: 'file', seqBefore: before.maxSeq, backupPath: backup.backupPath, warnings, steps: ['select-channel', 'locate-ledger', 'scan', 'backup', 'append'], note: `追加失败：${String(error && error.message || error)}；备份在 ${backup.backupPath}` };
  }
  const after = verifyAppend(filePath, {
    prefixBytes: before.bytes,
    prefixSha256: before.sha256,
    appendedBytes: appended.appendedBytes,
    expectSeq: appended.maxSeq,
    framesBefore: before.frames,
    eventsBefore: before.events,
  });
  const verified = after.ok && after.frames === before.frames + 1 && after.maxSeq === appended.maxSeq && after.events === before.events + 1;
  if (!verified) warnings.push(`写后复核不通过：${after.ok ? `frames ${before.frames}→${after.frames}，maxSeq ${before.maxSeq}→${after.maxSeq}` : after.reason}；备份在 ${backup.backupPath}。`);
  return {
    ...base,
    ok: true,
    channel: 'file',
    applied: true,
    recordChanged: verified,
    seqBefore: before.maxSeq,
    seqAfter: appended.maxSeq,
    maxSeq: appended.maxSeq,
    bytesAfter: appended.bytesAfter,
    backupPath: backup.backupPath,
    steps: ['select-channel', 'locate-ledger', 'scan', 'backup', 'append', 'verify'],
    warnings,
    note: `记录已改：${base.from} → ${to}（冷会话，追加一帧；${verified ? '写后复核通过' : '写后复核有警告'}）。下次打开该会话时生效。`,
  };
}
