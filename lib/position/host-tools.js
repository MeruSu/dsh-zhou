/**
 * Which tool names belong to the Host itself.
 *
 * Why this file exists: 0.3.0-rc.2 stopped reporting `plugin` on registry
 * entries (`getAll()` carries `name`/`description`/`parameters` only), so the
 * old test — "not `mcp__*` and not from the MCP client plugin" — classified
 * every extension tool as a Host tool. The consequence was silent: `disabled`
 * rows did nothing, and a position could never take a tool away.
 *
 * The replacement rule is an explicit allowlist and nothing else. It must not
 * depend on load order: a snapshot taken when this plugin mounts would either
 * miss Host tools (making `read`/`pwsh` disableable, so a Session loses its
 * only way back) or catch extension tools (restoring today's silent failure).
 * Both are wrong, in opposite directions, and neither is a base to build on.
 *
 * So: a name is a Host tool iff it is listed here (or added through
 * `config.hostTools`). Everything else — our own tools, other plugins' tools,
 * MCP tools — is an extension tool and follows the four tiers.
 */

/**
 * Tools the Host ships, as far as the four tiers are concerned.
 *
 * `read` / `write` / `edit` / `apply_patch` / `glob` / `grep` / `pwsh` /
 * `todo_write` USED TO LIVE HERE and were removed on purpose: the kernel mounts
 * them through `preset-standard`'s own `plugins` (`dsh-web-app\cordis.patch.yml`
 * turns the root `tool-pwsh` / `tool-fs` rows off, `presets\standard.patch.yml`
 * re-declares them, and `mountPreset` mounts that batch into the Agent scope).
 * `dsh-tools\lib\index.js:639` answers an own-layer registration before it ever
 * consults `restrict`, so **a position can never take those tools away**.
 * Listing them here would be a guard that does nothing — worse than no guard,
 * because it reads like protection.
 *
 * The same rule applies to every preset-mounted tool: if it is registered with
 * `agent.ctx.tools.register()`, the four tiers cannot reach it. Only tools
 * registered on the profile root (ours, other plugins', MCP clients') are
 * governable.
 *
 * The names kept below are the ones the Host registers at the profile root —
 * exactly the set a position *could* hide, and therefore the set that has to be
 * excluded from the tiers on purpose.
 */
export const BUILTIN_HOST_TOOLS = Object.freeze([
  'present',
  'skill',
  'subagent',
  'subagent_fork',
  'workflow',
  'wait_agent',
  'send_message',
  'list_agents',
  'job_output',
  'job_list',
  'job_kill',
  'create_goal',
  'get_goal',
  'update_goal',
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'find_dsh_plugins',
  'load_workspace_dependencies',
  'plugin_manager',
  'acp_status',
  'acp_cache',
  'compress',
  'decompress',
  'search_context',
  'acp_read_original_image',
  'web_search',
  'web_fetch',
])

/**
 * Tools this plugin needs in order to be un-breakable.
 *
 * These are Host tools by the rule above as well, but they must survive a
 * configuration that tries to remove them: `mps_tool_root` is the only way to
 * write the table back, and `mps_tool_list` plus `mps_info` are how a Session
 * finds out what went wrong. Config cannot take them away.
 */
export const SELF_LOCK_TOOLS = Object.freeze([
  'mps_tool_list',
  'mps_tool_root',
  'mps_info',
])

/** The two judgement modes a profile may run in. */
export const HOST_TOOLS_MODE_AUTO = 'auto'

/** The pre-3.36 behaviour: everything but `mcp__*` counts as a Host tool. */
export const HOST_TOOLS_MODE_MCP_ONLY = 'mcp-only'

const strings = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry.trim() !== '') : [])

/**
 * The effective Host allowlist for one profile.
 *
 * `config.hostTools` may add names; it cannot remove one, and it cannot reach
 * `SELF_LOCK_TOOLS`. A value that is not an array is ignored rather than
 * treated as "clear the list" — a typo must never widen the gate silently.
 *
 * @param {{ hostTools?: unknown }} [config]
 * @returns {Set<string>}
 */
export function hostToolSet(config) {
  const set = new Set(BUILTIN_HOST_TOOLS)
  for (const name of strings(config?.hostTools)) set.add(name)
  for (const name of SELF_LOCK_TOOLS) set.add(name)
  return set
}

/**
 * The mode a profile asked for, defaulting to `auto`.
 *
 * Unknown values fall back to `auto` (the new judgement) instead of throwing:
 * a typo in a config file must not turn the gate off.
 *
 * @param {{ hostToolsMode?: unknown }} [config]
 * @returns {'auto' | 'mcp-only'}
 */
export function hostToolsMode(config) {
  return config?.hostToolsMode === HOST_TOOLS_MODE_MCP_ONLY
    ? HOST_TOOLS_MODE_MCP_ONLY
    : HOST_TOOLS_MODE_AUTO
}

/**
 * Is this tool a Host tool, under the profile's mode?
 *
 * In `mcp-only` mode the answer is the old one, kept only as a rollback path.
 *
 * @param {{ name?: unknown, plugin?: unknown } | undefined} tool
 * @param {{ mode?: string, hostNames?: Set<string> }} [options]
 * @returns {boolean}
 */
export function isHostToolName(tool, options = {}) {
  if (tool === null || typeof tool !== 'object') return false
  const name = typeof tool.name === 'string' ? tool.name : ''
  if (name === '') return false
  if (name.startsWith('mcp__')) return false

  if (options.mode === HOST_TOOLS_MODE_MCP_ONLY) {
    const plugin = typeof tool.plugin === 'string' ? tool.plugin : ''
    return plugin !== '@deepseek-ai/dsh-mcp-client'
  }

  const names = options.hostNames
  if (names instanceof Set) return names.has(name)
  return BUILTIN_HOST_TOOLS.includes(name) || SELF_LOCK_TOOLS.includes(name)
}

/**
 * Is this name pinned by the self-lock? Used for the receipt wording, so a user
 * who tried to disable `read` is told why nothing happened.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isSelfLocked(name) {
  return typeof name === 'string' && SELF_LOCK_TOOLS.includes(name)
}
