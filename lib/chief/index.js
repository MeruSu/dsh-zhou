/**
 * mps-tools（旧名 chief-tools）— 各预设共用的会话协调工具。
 *
 * 3.34.1 起整份 profile 只挂一次（cordis.patch.yml 的一条全局 insert），
 * 不再往七个预设块里各塞一份 —— 那样内置预设（standard / ptc / minimal）
 * 根本没有这个插件，会话会报 unknown tool "mps_memo"。
 *
 * 每个预设看到同一套 20 个工具，没有 when 门控；谁能对谁动手由每个工具的
 * execute 判定（E_NOT_CHIEF / E_SETINFO_CALLER_NOT_ALLOWED 等）。名字里的
 * chief 只是历史遗留，导出名是 mps-tools。
 * * The messaging core is dsh-session-core 1.0.0 (MIT, donyue7). Apart from the
 * per-Session memo section (owned by each Agent's own scope, so an empty memo
 * costs a turn nothing), no system-prompt section is registered.
 *
 * The plugin imports nothing but `node:*` and its own files. Bare
 * `@deepseek-ai/...` specifiers only resolve for plugins loaded from inside the
 * DSH installation; a profile or workspace plugin is loaded by plain Node
 * resolution, so it must stay self-contained to load from any location.
 *
 * @module dsh-zhou/chief
 */

import { DEFAULT_CONFIG, normalizeConfig } from './config.js';
import { createChiefCore } from './core.js';
import { installForkTakeover, installSubagentNotice } from './handoff.js';
import { installMemoSections } from './memo.js';
import { installFocusRoute } from './focus.js';
import { installEmojiRoute, notifyEmoji } from './emoji.js';
import { registerTools } from './tools.js';

/** Cordis plugin name. */
export const name = 'mps-tools';

/**
 * The core created by the latest `apply`, if any.
 *
 * The Host HTTP routes live in their own plugin (`preset-gui-host.js`) but the
 * core lives here, and a route has no `ctx` of its own to reach it through.
 * One module-level handle is enough: a profile mounts `chief` once.
 */
let active;

/** @returns {object|undefined} the live chief core, or `undefined` before apply. */
export function activeCore() {
  return active;
}

/** Services the plugin needs before it can contribute anything. */
export const inject = ['tools', 'sessionController', 'webServer'];

/**
 * Mount the chief core on one Host.
 *
 * Config is validated by {@link normalizeConfig} rather than a Cordis schema,
 * for the same self-containment reason: `Config` would require `schemastery`.
 * Unknown keys are ignored; every malformed value falls back to its default.
 *
 * @param {object} ctx - plugin context.
 * @param {object} [config] - plugin configuration from the profile patch.
 * @returns {void}
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config);
  if (!settings.enabled) {
    info(ctx, 'mps-tools is disabled by configuration');
    return;
  }
  const core = createChiefCore({ ctx, config: settings, logger: ctx.logger, persist: settings.persistState });
  // The Host routes read this handle instead of holding a second core.
  active = core;
  // Register the Session-event hooks (ask capture and task lifecycle).
  core.attach(ctx);
  // Hand-off fork: wrap sessionController.fork so a fork produces a hand-off
  // child instead of a full ledger copy. Optional — a Host without the service
  // or a missing package must not stop the chief tools from loading.
  try {
    installForkTakeover(ctx, settings, core);
  } catch (error) {
    warn(ctx, `handoff takeover not installed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Subagent notice: a blank subagent gets a role card and the parent's
  // hand-off summary before the caller's prompt. Wraps `agents.create` and
  // `subagents.startActivation`; optional for the same reason as the takeover.
  try {
    installSubagentNotice(ctx, core);
  } catch (error) {
    warn(ctx, `subagent notice not installed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (settings.tools) registerTools(ctx, core);
  // 3.31.1 — one GET route so the browser can ask "did somebody just speak?".
  // Optional in the same sense as everything else here: a Host without a web
  // server keeps working, it just has no page to bring forward.
  try {
    // 3.34.13: ask the core, not the environment — the core resolves the default
    // home when DSH 0.3 does not export DSH_HOME, so the route keeps working.
    installFocusRoute(ctx, () => (typeof core.home === 'string' ? core.home : ''));
  } catch (error) {
    warn(ctx, `focus route not installed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // 3.34.8 — the same shape for `mps_emoji`: the tool drops pops into a mailbox,
  // this GET route hands them to the page, and the page draws them. Optional in
  // the same sense: no web server means no emoji, which costs nobody a turn.
  try {
    installEmojiRoute(ctx);
  } catch (error) {
    warn(ctx, `emoji route not installed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // 3.34.11 — the same mailbox, handed out as a service so any other tool in this
  // Host can throw a pop without knowing the route or the file layout:
  //   ctx.get('dsh-zhou/emoji')?.notify({ sessionId, emoji, count })
  // Never throws: a full mailbox or a missing page only changes the numbers.
  try {
    const emojiService = {
      notify: (input) => notifyEmoji(input),
      show: (input) => notifyEmoji({ ...input, count: 1 }),
    };
    // cordis 4.2.0（dsh 0.3.0-rc.2）：服务必须先 provide 才允许 set。
    // reflect.ts:302-307 的 `set()` 找不到实现时直接抛
    // `cannot set property "…" without provide`；reflect.ts:325-361 的
    // `provide(name, value)` 才是登记路径，注销跟着当前 fiber 的 effect 走。
    // 老宿主（cordis 3.x）上 provide 语义相同；只有完全没有 provide 的宿主才
    // 退回老写法 set —— 那条路在老宿主上本来就能用。两条都失败会落到外层
    // catch，只会打一行 warn，不影响插件其余部分。
    if (typeof ctx.provide === 'function') ctx.provide('dsh-zhou/emoji', emojiService);
    else ctx.set('dsh-zhou/emoji', emojiService);
  } catch (error) {
    warn(ctx, `emoji service not exposed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // The session memo: one small file per Session, injected as the first thing
  // after `harness:identity` in that Session's own system prompt. Optional in the
  // strongest sense — a Host that cannot register a prompt section, or a memo
  // that cannot be read, must leave every turn running exactly as before.
  if (settings.memo) {
    try {
      installMemoSections(ctx, { warn: (message) => warn(ctx, message) });
    } catch (error) {
      warn(ctx, `memo section not installed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Expiry is not scheduled here on purpose. The core owns a boot sweep that
  // fires on the first write after boot (chief/sweep.js) — no timer, no file
  // read, no directory scan at startup.
  // No upstream prompt section is registered, only the per-Agent session memo
  // above: everything else this plugin contributes is a tool.
  info(
    ctx,
    `mps-tools ready (tools=${settings.tools}, memo=${settings.memo}, archive=${settings.messages.enabled}, promptSection=false, maxHops=${settings.maxHops}, crossWorkspace=${settings.allowCrossWorkspace}, spawn=${settings.allowSpawn})`,
  );
}

/** The configuration an operator can set, exported for documentation and tests. */
export { DEFAULT_CONFIG };

/** Log one informational line without depending on a particular logger shape. */
function info(ctx, message) {
  if (typeof ctx.logger?.info === 'function') ctx.logger.info(message);
}

/** Log one warning without depending on a particular logger shape. */
function warn(ctx, message) {
  if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(message);
}
