/**
 * `/dsh-zhou-achievement/*` — 每日 token 里程碑弹窗的宿主半边。
 *
 * 这个组件只回答三个问题，其余全在浏览器半边：
 *   1. 开没开、门槛多少（`config`）—— 开关是独立的，关掉之后浏览器半边
 *      连脚本都不去取，更不会弹；
 *   2. 今天报过没（`claim`）—— 状态写 `<DSH_HOME>/storages/meru-achievement/state.json`，
 *      按天记账，同一天只弹一次；
 *   3. 三个静态文件从哪来（`component.js` / `assets/bg.webp` / `assets/character.webp`）。
 *
 * 没有轮询入口：浏览器半边不调这里的定时器，它只在 dsh-zhou 本来就有的一次
 * 「今日 token 刷新」（60 s 一次，侧栏账号行在用）里顺带比一下数字。
 *
 * @module dsh-zhou/achievement
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'meru-achievement'
export const inject = ['webServer']

const HERE = dirname(fileURLToPath(import.meta.url))
const PREFIX = '/dsh-zhou-achievement'

/** 默认门槛：一亿 token（用户 2026-12-10 的定档）。 */
const DEFAULT_THRESHOLD = 100_000_000

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function stateFile() {
  return join(dshHome(), 'storages', 'meru-achievement', 'state.json')
}

function todayKey(now = new Date()) {
  const p = (v) => String(v).padStart(2, '0')
  return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate())
}

async function readState() {
  try {
    const parsed = JSON.parse(await readFile(stateFile(), 'utf8'))
    const shown = parsed && typeof parsed.shown === 'object' && parsed.shown !== null ? parsed.shown : {}
    return {
      enabled: parsed && parsed.enabled === false ? false : true,
      shown,
    }
  } catch {
    return { enabled: true, shown: {} }
  }
}

async function writeState(state) {
  const file = stateFile()
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ enabled: state.enabled, shown: state.shown }, null, 2), 'utf8')
}

function json(res, value, code = 200) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

async function sendFile(res, file, type) {
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=86400' })
    res.end(body)
  } catch (error) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found: ' + file)
  }
}

/**
 * @param {any} ctx cordis 上下文
 * @param {{ enabled?: boolean, threshold?: number }} [config] patch.yml 里那一行的配置
 */
export function apply(ctx, config = {}) {
  const configured = config && config.enabled === false ? false : true
  const threshold = Number.isFinite(config && config.threshold) && config.threshold > 0
    ? Math.floor(config.threshold)
    : DEFAULT_THRESHOLD

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PREFIX + '/config',
    handler: async (req, res) => {
      const state = await readState()
      const day = todayKey()
      /* 每一亿弹一次：`shown[day]` 记的是这一天已经弹到过的累计总量，
         `shownLevel` 就是它跨过了几档（0 = 还没弹过，2 = 两亿档已弹）。 */
      const shownTotal = Number(state.shown[day]) || 0
      json(res, {
        enabled: configured && state.enabled,
        threshold,
        day,
        shownToday: Boolean(state.shown[day]),
        shownLevel: Math.floor(shownTotal / threshold),
        assetBase: PREFIX + '/assets/',
        componentUrl: PREFIX + '/component.js',
      })
    },
  }), 'meru-achievement: config')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PREFIX + '/enabled',
    handler: async (req, res) => {
      const body = await readBody(req)
      const state = await readState()
      if (typeof body.enabled === 'boolean') state.enabled = body.enabled
      await writeState(state)
      json(res, { enabled: state.enabled })
    },
  }), 'meru-achievement: enabled')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PREFIX + '/claim',
    handler: async (req, res) => {
      const body = await readBody(req)
      const day = typeof body.day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(body.day) ? body.day : todayKey()
      const state = await readState()
      const total = Number.isFinite(body.total) ? Math.floor(body.total) : threshold
      /* 一天可以弹多次（一亿、两亿…），所以记的是「已经弹到的最高总量」，
         不是「今天弹过没有」。旧账本里存的是一个总量，这一行向后兼容。 */
      state.shown[day] = Math.max(Number(state.shown[day]) || 0, total)
      /* 只留最近 60 天，账本不无限长。 */
      const kept = Object.keys(state.shown).sort().slice(-60)
      const pruned = {}
      for (const key of kept) pruned[key] = state.shown[key]
      state.shown = pruned
      await writeState(state)
      json(res, { ok: true, day })
    },
  }), 'meru-achievement: claim')

  const files = [
    [PREFIX + '/component.js', join(HERE, 'meru-achievement.js'), 'text/javascript; charset=utf-8'],
    [PREFIX + '/assets/bg.webp', join(HERE, 'assets', 'bg.webp'), 'image/webp'],
    [PREFIX + '/assets/character.webp', join(HERE, 'assets', 'character.webp'), 'image/webp'],
  ]
  for (const [path, file, type] of files) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      handler: (req, res) => sendFile(res, file, type),
    }), 'meru-achievement: ' + path)
  }

  const log = typeof ctx.logger === 'function' ? ctx.logger('meru-achievement') : console
  log.info?.(`[meru-achievement] 门槛 ${threshold} token,开关 ${configured ? '默认开' : '默认关'}`)
}
