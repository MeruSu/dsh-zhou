/**
 * dsh-meru-usage 宿主插件。
 *
 * 只做两件事,也只留一条链:llm/stream → 账本 → typert RPC。
 *  - 单会话 token 总计  meruUsage.getSessionUsage({ sessionId, includeSubagents })
 *  - token 日历        meruUsage.getCalendar({ month, tz, day? }) — 带 day 时返回当天会话明细
 *  - 历史 seed(只读)  meruUsage.getHistory() — 日总量/命中率与会话历史总量,永不写账本
 *
 * 没有定价、汇率、余额、额度、Coding Plan、通知、峰谷、导出,也没有金额字段。
 * 账本:$DSH_HOME/storages/meru-usage/ledger.json,初始为空,不迁移旧 cost-meter 账本。
 */

import { createLlmStreamBilling } from './billing-stream.js'
import { UsageLedger, bucketsFromStreamUsage, resolveDshHome, resolveLedgerPath } from './ledger-store.js'
import { scanSessionUsage } from './scan.js'
import { TYPERT } from './typert.host.js'

export const name = 'meru-usage'

/** @param {{historySeedPath?: string}} [options] 仅测试用:注入历史 seed 路径。 */
export function apply(ctx, options = {}) {
  const ledger = UsageLedger.open({
    file: resolveLedgerPath(resolveDshHome()),
    historySeedPath: options?.historySeedPath,
  })

  const dispose = () => {
    void ledger.close()
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  else if (typeof ctx.on === 'function') ctx.on('dispose', dispose)

  ctx.on('llm/stream', createLlmStreamBilling({
    account: (usage, details, startedAtMs) => ledger.account(bucketsFromStreamUsage(usage), {
      model: details.model,
      provider: details.provider,
      sessionId: details.sessionId,
      turn: details.turn,
      step: details.step,
      atMs: startedAtMs,
    }),
  }), { global: true })

  const service = {
    async getSessionUsage(query) {
      const options = query ?? {}
      return ledger.readSessionUsage(options.sessionId, { includeSubagents: options.includeSubagents === true })
    },
    async getCalendar(query) {
      const options = query ?? {}
      return ledger.readCalendar(options.month, options.tz, options.day)
    },
    async getHeatmap(query) {
      const options = query ?? {}
      return ledger.readHeatmap(options.tz, options.weeks, options.endDate)
    },
    async getHistory() {
      return ledger.readHistory()
    },
    async getScanStatus() {
      return ledger.scanStatus()
    },
    /**
     * 校准:主动扫一轮会话日志,用现扫结果纠正**会话级** token 总量。
     * 只动账本的 `scan` 块,不动 `days`(日账)与 `backfill`(历史并入)。
     */
    async recalibrate(query) {
      const options = query ?? {}
      const started = Date.now()
      const scanned = scanSessionUsage({
        home: resolveDshHome(),
        sessionsRoot: typeof options.sessionsRoot === 'string' && options.sessionsRoot.length > 0 ? options.sessionsRoot : undefined,
      })
      const ids = Object.keys(scanned.sessions ?? {})
      const before = new Map(ids.map(id => [id, ledger.readSessionUsage(id).total]))
      ledger.applyScan(scanned)
      const status = ledger.scanStatus()
      const changed = ids
        .map(id => ({ sessionId: id, before: before.get(id) ?? 0, after: ledger.readSessionUsage(id).total }))
        .filter(row => row.before !== row.after)
      return {
        scannedAt: started,
        files: status.files,
        bytes: status.bytes,
        durationMs: Date.now() - started,
        sessions: ids.length,
        errors: status.errorCount,
        changed,
        status,
      }
    },
  }

  Object.defineProperty(service, 'typertRemote', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: { service, serviceKey: 'meruUsage', namespace: 'meruUsage' },
  })

  ctx.provide('meruUsage', service)

  ctx.inject(['typert'], (typertCtx) => {
    const registry = typertCtx.typert
    if (registry.getPackage(TYPERT.package, TYPERT.face)) return
    registry.register(TYPERT)
  })

  const log = typeof ctx.logger === 'function' ? ctx.logger('meru-usage') : console
  log.info?.(`[meru-usage] 已加载,账本:${ledger.path}`)
}
