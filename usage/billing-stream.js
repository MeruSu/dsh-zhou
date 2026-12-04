/**
 * llm/stream 一层的账本探针:把下游流原样透传,同时抓取 usage 块记账。
 * 与 cost-meter 的旧实现相比:没有定价/汇率/余额/通知/桥接,也不再依赖 pricing.js。
 */

import { AsyncLocalStorage } from 'node:async_hooks'

const llmStreamDepth = new AsyncLocalStorage()

function usageOf(chunk) {
  if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'usage') return null
  const usage = chunk.usage
  return usage !== null && typeof usage === 'object' ? usage : null
}

function textOf(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * @param options.account - (usage, { model, provider, sessionId, turn, step }, startedAtMs) => void。
 * @param options.now - 时钟,默认 Date.now;用作调用发生的时刻。
 * @returns llm/stream 包装函数 (options, next) => AsyncIterable。
 */
export function createLlmStreamBilling({ account, now = Date.now } = {}) {
  if (typeof account !== 'function') throw new TypeError('createLlmStreamBilling: account 必须是函数')
  return function handleLlmStream(options, next) {
    // 嵌套包装(本插件自己的 route 被别的 route 再包一层)只记一次。
    if (llmStreamDepth.getStore() === 1) return next(options)
    return (async function* stream() {
      const startedAtMs = now()
      let captured = null
      const source = await next(options)
      if (source === null || typeof source !== 'object' || typeof source[Symbol.asyncIterator] !== 'function') {
        yield* source
        return
      }
      const iterator = source[Symbol.asyncIterator]()
      const details = {
        model: textOf(options?.model),
        provider: textOf(options?.provider),
        sessionId: textOf(options?.sessionId),
        turn: Number.isFinite(options?.turn) ? options.turn : undefined,
        step: Number.isFinite(options?.step) ? options.step : undefined,
      }
      let finished = false
      try {
        while (true) {
          const step = await llmStreamDepth.run(1, () => iterator.next())
          if (step.done === true) {
            finished = true
            break
          }
          const usage = usageOf(step.value)
          if (usage !== null) captured = usage
          yield step.value
        }
      } finally {
        if (!finished) {
          try {
            await iterator.return?.()
          } catch {
            // 下游清理失败不影响账本。
          }
        }
        if (captured !== null) account(captured, details, startedAtMs)
      }
    })()
  }
}

export default createLlmStreamBilling
