/**
 * Tool-watch (3.30.2) — 工具表有变化时，叫醒一个会话去决定它留不留。
 *
 * 和 `mainbrain.json` / `approver.json` 同一个套路：**谁来接这件事写在文件里**，
 * 用户改文件就换人，代码里只是默认值。
 *
 *  - `<DSH_HOME>/session-core/toolwatch.json` — `{"watchId": "session-staffing"}`
 *  - `<DSH_HOME>/storages/tool-watch-state.json` — 上一次看到的工具名，不是配置
 *
 * 看到新工具就发一条消息给 `watchId`，**说明有哪些、是谁挂的、建议怎么分**；
 * 具体分到常驻 / 按需 / 禁用是那个会话 + 用户的事，这里不动 `tool-manager`，
 * 也不改任何工具的可见性——只提醒。
 *
 * 只报「新增」：卸载、改名都是噪音，且一旦报了就要为此解释。
 *
 * @module dsh-zhou/tool-watch
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { REGISTRY_UNAVAILABLE, readToolRegistry } from './lib/chief/tool-registry.js';

export const name = 'tool-watch';

/** 没有可用会话时就不叫醒任何人；这里不强制任何服务。 */
export const inject = [];

export const DEFAULT_CONFIG = Object.freeze({
  /** 没有指针文件时，叫醒谁。 */
  target: 'session-staffing',
  /** 一轮安装会连续触发多次，攒一下再一次说完。 */
  settleMs: 1500,
  /** 兜底轮询：宿主没发 `tools/change` 时也能发现变化。 */
  pollMinutes: 5,
  /** 工具消失不报（卸载、改名都是噪音）。 */
  reportRemovals: false,
  /**
   * 启动预热：MCP server 是异步连上的，开机头几十秒才冒出来的那批不是「新装了插件」。
   * 预热内的 MCP 工具直接吸收进基线，不叫醒人；非 MCP 的新工具照常报。
   */
  warmupMs: 120_000,
});

/** 指针文件：`{"watchId": "session-staffing"}`。坏文件当没读到。 */
export function resolveWatchId({ file, config = {} } = {}) {
  const fromFile = file && typeof file === 'object' ? file.watchId : undefined;
  const fromConfig = config?.target;
  if (typeof fromFile === 'string' && fromFile.trim() !== '') return fromFile.trim();
  if (typeof fromConfig === 'string' && fromConfig.trim() !== '') return fromConfig.trim();
  return DEFAULT_CONFIG.target;
}

/** 工具定义的形状在宿主里迭代过几次，名字只在 `name` 上靠得住。 */
export function toolNames(definitions) {
  if (!Array.isArray(definitions)) return [];
  const names = new Set();
  for (const definition of definitions) {
    const value = typeof definition === 'string' ? definition : definition?.name;
    if (typeof value === 'string' && value.trim() !== '') names.add(value.trim());
  }
  return [...names].sort();
}

/** 只看新增：消失的、改描述的都不算。 */
export function diffTools(baseline, current) {
  const before = new Set(Array.isArray(baseline) ? baseline : []);
  return toolNames(current).filter((tool) => !before.has(tool));
}

/** `mcp__server__tool` 能看出归属，其余只能是「来源未知」。 */
export function sourceOf(tool) {
  const match = /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(tool);
  return match ? `MCP · ${match[1]}` : undefined;
}

export function groupBySource(tools) {
  const groups = new Map();
  for (const tool of tools) {
    const key = sourceOf(tool) ?? '来源未知';
    const list = groups.get(key) ?? [];
    list.push(tool);
    groups.set(key, list);
  }
  return groups;
}

/**
 * 把「新增」分成要报的和要吸收的。
 *
 * 开机预热窗内冒出来的 MCP 工具是 server 连上得慢，不是新装的东西——报它等于每次
 * 启动都喊一次狼来了。窗口外的 MCP 工具、以及任何时刻的非 MCP 工具照常报。
 */
export function partitionNew({ added, now, startedAt, warmupMs = DEFAULT_CONFIG.warmupMs } = {}) {
  const list = Array.isArray(added) ? added : [];
  const warming = Number.isFinite(now) && Number.isFinite(startedAt) && now - startedAt < warmupMs;
  if (!warming) return { report: list, absorb: [] };
  return {
    report: list.filter((tool) => sourceOf(tool) === undefined),
    absorb: list.filter((tool) => sourceOf(tool) !== undefined),
  };
}

export function formatNotice({ added, total, addedAt } = {}) {
  const list = Array.isArray(added) ? added : [];
  if (list.length === 0) return '';
  const lines = [
    addedAt ? `${addedAt} 工具表里有新东西：新增 ${list.length} 个，现在共 ${total} 个。` : `工具表里有新东西：新增 ${list.length} 个，现在共 ${total} 个。`,
    '',
  ];
  for (const [group, tools] of groupBySource(list)) {
    lines.push(`- ${group}：${tools.join('、')}`);
  }
  lines.push('');
  lines.push('要我替你判断哪些该常驻、哪些按需、哪些禁用吗？给我一句「处理新工具」就行；我不动 tool-manager，只给判断。');
  return lines.join('\n');
}

function statePath(home) {
  return join(home, 'storages', 'tool-watch-state.json');
}

function pointerPath(home) {
  return join(home, 'session-core', 'toolwatch.json');
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * 工具表何时算「看得见」：宿主每条消息都会重算，读者可能暂时给不出东西。
 *
 * 读者是哪一个只写在 `lib/chief/tool-registry.js` 一处——新内核 `getAll(scope?)`，
 * 老内核 `definitions()`，两者都没有才是读不到。这里不另写判断。
 *
 * 读不到必须返回 `undefined` 而不是空数组：空数组会被当成「一个工具都没有」写进
 * 基线，等下一轮真的读到工具表，整张表都会变成「新装的」——0.3.0-rc.2 上
 * `definitions()` 被删那阵，这就是一把把 60 个工具喊出来的样子。
 */
function visibleTools(ctx) {
  const { entries, source } = readToolRegistry(ctx.get('tools'));
  if (source === REGISTRY_UNAVAILABLE) return undefined;
  const names = toolNames(entries);
  return names.length === 0 ? undefined : names;
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULT_CONFIG, ...config };
  const startedAt = Date.now();
  const home = () => process.env.DSH_HOME ?? process.cwd();
  const logger = ctx.logger ?? console;

  let baseline;
  let timer;
  let running = false;

  const persist = async (names) => {
    baseline = names;
    try {
      await writeJson(statePath(home()), { names, updatedAt: new Date().toISOString() });
    } catch (error) {
      logger.warn?.(`tool-watch: 状态写不进去：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const deliver = async (text, target) => {
    const controller = ctx.get('sessionController');
    if (!controller || typeof controller.resolveAgent !== 'function') {
      logger.warn?.('tool-watch: 没有 sessionController，叫不醒任何人');
      return false;
    }
    const resolved = await controller.resolveAgent(target);
    const agent = resolved?.agent;
    if (!agent || typeof agent.followup !== 'function') {
      logger.warn?.(`tool-watch: ${target} 没有在跑的 agent���没叫醒`);
      return false;
    }
    agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'agent-message', form: 'relay' },
    });
    return true;
  };

  const check = async () => {
    if (running) return;
    running = true;
    try {
      const names = visibleTools(ctx);
      if (!names) return undefined;
      if (baseline === undefined) {
        // 第一次看得见工具表 = 基线，不当作「新增」。
        await persist(names);
        return undefined;
      }
      const added = diffTools(baseline, names);
      if (added.length === 0) return undefined;
      const { report, absorb } = partitionNew({
        added,
        now: Date.now(),
        startedAt: settings.startedAt ?? startedAt,
        warmupMs: settings.warmupMs,
      });
      await persist(names);
      if (absorb.length > 0) {
        logger.info?.(`tool-watch: 预热内吸收 ${absorb.length} 个（MCP 连上得慢，不算新装）：${absorb.join(', ')}`);
      }
      if (report.length === 0) return undefined;
      let pointer;
      try {
        pointer = await readJson(pointerPath(home()));
      } catch {
        pointer = undefined;
      }
      const target = resolveWatchId({ file: pointer, config: settings });
      const text = formatNotice({ added: report, total: names.length, addedAt: new Date().toLocaleString('zh-CN', { hour12: false }) });
      const delivered = await deliver(text, target);
      logger.info?.(`tool-watch: 新增 ${report.length} 个（${report.join(', ')}），${delivered ? `已通知 ${target}` : '没有送达'}`);
      return undefined;
    } catch (error) {
      logger.warn?.(`tool-watch: 检查失败：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    } finally {
      running = false;
    }
  };

  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void check(); }, settings.settleMs);
    timer.unref?.();
  };

  const bootstrap = async () => {
    const saved = await readJson(statePath(home()));
    if (Array.isArray(saved?.names)) baseline = saved.names;
    schedule();
  };

  void bootstrap();
  ctx.on?.('tools/change', schedule);
  const poll = setInterval(() => { void check(); }, Math.max(1, settings.pollMinutes) * 60_000);
  poll.unref?.();
  ctx.effect?.(() => () => { if (timer !== undefined) clearTimeout(timer); clearInterval(poll); });

  return { check, schedule, get baseline() { return baseline; } };
}
