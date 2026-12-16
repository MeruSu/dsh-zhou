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
 * 3.37.12 — Restored `read`/`write`/`edit`/`apply_patch`/`glob`/`grep`/`pwsh`/
 * `bash`/`read_image`/`todo_write`/`ask_user_question`/`exit_plan_mode` plus
 * `list_subagent_models` and `team_task_*`: in DSH 0.3.0-rc.2 desktop, the
 * kernel's own `known inherited tools` list includes them, so `tools.restrict()`
 * DOES hide them when they are omitted from `allow`. Previously that bug was
 * masked because `restrict()` was throwing `restrict-failed` on ghost rows; the
 * moment 3.37.11 made `restrict()` succeed, omitting them from this allowlist
 * caused `pwsh`/`read`/etc. to be classified as `ungrouped` and stripped from
 * every session.
 */
export const BUILTIN_HOST_TOOLS = Object.freeze([
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'pwsh',
  'bash',
  'read_image',
  'todo_write',
  'ask_user_question',
  'exit_plan_mode',
  'present',
  'skill',
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'workflow',
  'wait_agent',
  'send_message',
  'list_agents',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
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
  'mps_rule_manage',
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
