/**
 * 会话日志用量扫描:遍历 <home>/sessions 下的会话日志,把每个会话的
 * assistant/message usage 汇总成 token 四桶,口径与 usage/ledger-store.js 账本一致,
 * 用来核对账本、补齐漏记的调用。
 *
 * 数据来源:
 *   <home>/sessions/<工作区分组>/<sessionId>/session.v4.jsonl.zstd
 *   home 默认 $DSH_HOME,其次 ~/.dsh;sessionsRoot 默认 <home>/sessions。
 *   会话 id = 日志文件的父目录名(形如 session-f1e54ef4-…)。
 *
 * 帧格式(jsonl 分帧落盘,一个文件是多帧 zstd 顺序拼接):
 *   先扫 magic `28 B5 2F FD` 的所有出现位置作为帧起点,相邻两个起点之间
 *   (最后一个起点到文件尾)是一帧;逐帧 zstdDecompressSync → utf8,
 *   拼起来按 \n 切行,逐行 JSON.parse,解析失败的行跳过。
 *   单帧文件同样适用(magic 之前没有内容)。
 *
 * 口径(必须与账本一致,否则对不上数):
 *   - total = inputTokens + outputTokens + (cacheReadTokens||0) + (cacheWriteTokens||0);
 *     不使用 usage.totalTokens —— 它是不含 cache 读写的模型侧计数,会把命中缓存的部分漏掉;
 *   - 同一会话内按 (turn, step) 去重:键 `t<turn>:s<step>`,同键出现多次时后者替换前者
 *     (账本里同一 turn/step 的多份 usage 就是替换,不是累加);缺 turn/step 的事件每条各算一次;
 *   - hitRate = cacheRead / (input + cacheRead),分母为 0 时给 null。
 *
 * 失败降级:目录不存在/读不到、单文件读失败、单帧解压失败都只记进 errors
 *   (`{ path, message }`),绝不抛错;坏帧只损失那一帧,其它帧照常累加。
 *   帧被截断时 Node 的 zstdDecompressSync 不抛错、只返回空串,所以「解出空串」
 *   也按坏帧记一条(会话日志的每一帧至少有一行 jsonl)。
 *   sessions 按 sessionId 字典序插入,便于 diff。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const SESSION_FILE = 'session.v4.jsonl.zstd'
/** zstd 帧 magic:28 B5 2F FD。 */
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function tokenOf(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function bucketsOf(usage) {
  const source = usage !== null && typeof usage === 'object' ? usage : {}
  return {
    input: tokenOf(source.inputTokens),
    output: tokenOf(source.outputTokens),
    cacheRead: tokenOf(source.cacheReadTokens),
    cacheWrite: tokenOf(source.cacheWriteTokens),
  }
}

/** 所有帧起点(magic 出现的位置),按升序;空文件返回 []。 */
export function frameStarts(buffer) {
  const starts = []
  let from = 0
  for (;;) {
    const at = buffer.indexOf(FRAME_MAGIC, from)
    if (at === -1) break
    starts.push(at)
    from = at + FRAME_MAGIC.length
  }
  return starts
}

function resolveHome(options) {
  if (typeof options.home === 'string' && options.home.length > 0) return options.home
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/**
 * 扫一遍会话日志并按会话汇总 usage。
 * @param {{home?:string, sessionsRoot?:string}} [options]
 * @returns {{sessions:Record<string,{total:number,input:number,output:number,cacheRead:number,cacheWrite:number,calls:number,hitRate:number|null}>,files:number,bytes:number,durationMs:number,errors:Array<{path:string,message:string}>}}
 */
export function scanSessionUsage(options = {}) {
  const startedAt = Date.now()
  const home = resolveHome(options)
  const root = typeof options.sessionsRoot === 'string' && options.sessionsRoot.length > 0
    ? options.sessionsRoot
    : join(home, 'sessions')

  /** @type {Map<string, {rows: Map<string, {input:number,output:number,cacheRead:number,cacheWrite:number}>, anonymous:number}>} */
  const collected = new Map()
  const errors = []
  let files = 0
  let bytes = 0

  function pushError(path, error) {
    errors.push({ path, message: String(error?.message ?? error) })
  }

  function collectorOf(sessionId) {
    let collector = collected.get(sessionId)
    if (collector === undefined) {
      collector = { rows: new Map(), anonymous: 0 }
      collected.set(sessionId, collector)
    }
    return collector
  }

  function consume(file, buffer) {
    const collector = collectorOf(basename(dirname(file)))
    const starts = frameStarts(buffer)
    for (let index = 0; index < starts.length; index += 1) {
      const start = starts[index]
      const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
      let text
      try {
        text = zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
      } catch (error) {
        pushError(file, `frame@${start}: ${String(error?.message ?? error)}`)
        continue
      }
      // 每帧至少一行 jsonl;解出空串说明帧被截断(Node 22 对截断帧不抛错,而是给空结果)。
      if (text.length === 0) {
        pushError(file, `frame@${start}: empty frame (truncated?)`)
        continue
      }
      for (const line of text.split('\n')) {
        if (line.length === 0) continue
        // 先子串预筛再 JSON.parse:日志里绝大多数行是 tool/step 事件,消息体很大,全量解析是主要开销。
        if (!line.includes('assistant/message')) continue
        let event
        try {
          event = JSON.parse(line)
        } catch {
          continue
        }
        if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
        const data = event.data
        if (data === null || typeof data !== 'object' || data.usage === null || typeof data.usage !== 'object') continue
        const key = Number.isFinite(data.turn) && Number.isFinite(data.step)
          ? `t${data.turn}:s${data.step}`
          : `u${collector.anonymous}`
        if (!(Number.isFinite(data.turn) && Number.isFinite(data.step))) collector.anonymous += 1
        collector.rows.set(key, bucketsOf(data.usage))
      }
    }
  }

  function readFile(full) {
    let buffer
    try {
      buffer = readFileSync(full)
    } catch (error) {
      pushError(full, error)
      return
    }
    bytes += buffer.length
    consume(full, buffer)
  }

  function walk(directory) {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (error) {
      pushError(directory, error)
      return
    }
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name === SESSION_FILE) {
        files += 1
        readFile(full)
      }
    }
  }

  // 目录不存在不是错误:没有任何日志时安静返回空结果。
  if (existsSync(root)) walk(root)

  const sessions = {}
  for (const sessionId of [...collected.keys()].sort((left, right) => left.localeCompare(right))) {
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    const rows = collected.get(sessionId).rows
    for (const row of rows.values()) {
      totals.input += row.input
      totals.output += row.output
      totals.cacheRead += row.cacheRead
      totals.cacheWrite += row.cacheWrite
    }
    const denominator = totals.input + totals.cacheRead
    sessions[sessionId] = {
      total: totals.input + totals.output + totals.cacheRead + totals.cacheWrite,
      input: totals.input,
      output: totals.output,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      calls: rows.size,
      hitRate: denominator === 0 ? null : totals.cacheRead / denominator,
    }
  }

  return { sessions, files, bytes, durationMs: Date.now() - startedAt, errors }
}

export default scanSessionUsage
