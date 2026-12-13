/**
 * Auto-grouping: when a tool shows up in the registry without an owner, file it
 * into the shared library instead of letting it land in 常驻.
 *
 * Two rules decide where it goes:
 *
 *   1. name prefix — `mst_cut_check` → `mst_cut*`, `mcp__merumem__recall` →
 *      `mcp__merumem__*`. Two segments, because one level alone put sixty
 *      unrelated `mst_*` tools in a single bucket nobody could read.
 *   2. the plugin it came from, when the name carries no usable prefix.
 *
 * Anything else lands in one shared bucket, so the catalog never fills up with
 * single-tool groups.
 *
 * The tier it gets is the second layer (`baseGroups`), not `more`: a group is a
 * 常驻组 by design, reachable in one step. Only the families listed in
 * LOW_FREQUENCY are deep enough to deserve `不常用组`.
 */

import { groupIdFor, ownerGroupFor } from './groups.js'

/** Management tools stay resident: hiding them would hide the sheet editor. */
const RESIDENT_TOOLS = new Set([
  'mps_pos_list', 'mps_tool_list', 'mps_tool_root', 'mps_tool_stats',
])

/** Families big or rare enough that they belong behind 不常用组. */
const LOW_FREQUENCY = [/^mst_/, /^mcp__/, /^jo_/, /^platform_/, /^video_/, /^play_/, /^look_/]

/** Names models read instead of a bare prefix. */
const LABELS = new Map([
  ['mst_cut*', '视频与音频'],
  ['mst_word*', 'Word 文档'],
  ['mst_excel*', 'Excel 表格'],
  ['mst_ppt*', '幻灯片'],
  ['mst_pdf*', 'PDF'],
  ['mst_photo*', '位图与矢量'],
  ['mst_vector*', '位图与矢量'],
  ['mst_mail*', '邮件'],
  ['mst_film*', '视频与音频'],
  ['mst_sound*', '视频与音频'],
  ['mst_island*', '桌面胶囊'],
  ['mst_design*', '设计稿'],
  ['mst_convert*', '格式转换'],
  ['mst_batch*', '批量处理'],
  ['mcp__merumem__*', '记忆库'],
  ['mcp__vscode2__*', '编辑器'],
  ['mcp__vscode-mcp__*', '编辑器'],
  ['mcp__windows__*', 'Windows 操作'],
  ['mcp__magpie-artifacts__*', '产物预览'],
  ['jo*', '邮箱与消息'],
  ['ego*', '浏览器'],
  ['mps*', '会话与团队'],
  ['tg*', 'Telegram'],
  ['gh*', 'GitHub'],
  ['pr*', 'GitHub'],
  ['issue*', 'GitHub'],
  ['notion*', 'Notion'],
  ['schedule*', '定时任务'],
  ['todo*', '待办'],
  ['web*', '网页'],
  ['search*', '搜索'],
  ['free*', '搜索'],
  ['multi*', '搜索'],
  ['domain*', '搜索'],
  ['platform*', '搜索'],
  ['read*', '读写文件'],
  ['write*', '读写文件'],
  ['edit*', '读写文件'],
  ['grep*', '读写文件'],
  ['glob*', '读写文件'],
  ['find*', '读写文件'],
  ['team*', '团队事务'],
  ['subagent*', '子智能体'],
  ['agent*', '子智能体'],
  ['workflow*', '子智能体'],
  ['tool*', '工具管理'],
  ['skill*', '技能'],
  ['office*', 'Office'],
  ['cache*', '缓存'],
  ['store*', '记忆库'],
  ['acp*', '上下文压缩'],
  ['session*', '会话与团队'],
])

const OTHER_ID = 'global-other'
const OTHER_LABEL = '其它（按需）'

/** A prefix group this wide is one bucket pretending to be a category. */
const WIDE_GROUP = 20

/**
 * Drop prefix groups that swallow more than `limit` tools while their pattern
 * is only one segment deep, so the next `autoAssignGroups()` rebuilds them as
 * two-segment buckets. `mst*` (60 tools) is the case that prompted this.
 */
export function refineWidePrefixGroups(groups, schemas, limit = WIDE_GROUP) {
  const list = Array.isArray(groups) ? groups : []
  const names = (Array.isArray(schemas) ? schemas : [])
    .map((schema) => (typeof schema?.name === 'string' ? schema.name : ''))
    .filter((name) => name !== '')
  const removed = []
  const heads = []
  const kept = []
  for (const group of list) {
    if (group?.kind !== 'prefix' || typeof group?.pattern !== 'string') {
      kept.push(group)
      continue
    }
    const pattern = group.pattern
    const head = pattern.slice(0, -1)
    const coarse = !head.includes('_') || head.endsWith('__')
    const matched = coarse ? names.filter((name) => name.startsWith(head)).length : 0
    if (coarse && matched > limit) {
      removed.push(`${pattern}(${matched})`)
      heads.push(head)
      continue
    }
    kept.push(group)
  }
  return { groups: kept, removed, heads }
}

/**
 * Own bucket for a tool name, two segments deep when the name allows it.
 *
 *   mst_cut_check        → 'mst_cut*'
 *   mcp__merumem__recall → 'mcp__merumem__*'
 *   bash                 → null  (no prefix to group on)
 */
export function prefixPatternFor(name) {
  const text = typeof name === 'string' ? name : ''
  if (text === '') return null
  if (text.includes('__')) {
    const parts = text.split('__')
    if (parts.length >= 3) return `${parts[0]}__${parts[1]}__*`
    return `${parts[0]}__*`
  }
  const parts = text.split('_')
  if (parts.length >= 3) return `${parts[0]}_${parts[1]}*`
  if (parts.length === 2) return `${parts[0]}*`
  return null
}

/** Is this family deep enough to sit behind 不常用组? */
export function isLowFrequency(name) {
  const text = typeof name === 'string' ? name : ''
  return LOW_FREQUENCY.some((rule) => rule.test(text))
}

function labelFor(pattern) {
  return LABELS.get(pattern) ?? `${pattern.replace(/\*$/, '')}（按需）`
}

function prefixGroup(pattern, now) {
  return {
    id: groupIdFor('prefix', pattern),
    kind: 'prefix',
    pattern,
    label: labelFor(pattern),
    members: [],
    createdAt: now,
  }
}

function pluginGroup(plugin, now) {
  return {
    id: groupIdFor('plugin', plugin),
    kind: 'plugin',
    plugin,
    label: plugin,
    members: [],
    createdAt: now,
  }
}

/**
 * File every unowned schema into the library.
 *
 * @param {Array<{name?: string, plugin?: string}>} schemas
 * @param {Array<object>} groups  existing library — not mutated
 * @returns {{groups: object[], created: object[]}}
 */
export function autoAssignGroups(schemas, groups, nowOf = () => new Date().toISOString(), options = {}) {
  const next = (Array.isArray(groups) ? groups : []).map((group) => ({ ...group }))
  const created = []
  const now = nowOf()
  const list = Array.isArray(schemas) ? schemas : []
  // A family too wide for one bucket splits by its second segment; its tools
  // that have no second segment land in `<head>_misc*` rather than recreating
  // the wide bucket that was just removed.
  const heads = new Map()
  for (const schema of list) {
    const name = typeof schema?.name === 'string' ? schema.name : ''
    const head = name.split('_')[0]
    if (head !== '') heads.set(head, (heads.get(head) ?? 0) + 1)
  }
  const wide = new Set(Array.isArray(options.wideHeads) ? options.wideHeads : [])
  for (const [head, count] of heads) if (count > WIDE_GROUP) wide.add(head)
  const patternFor = (name) => {
    const parts = name.includes('__') ? [] : name.split('_')
    if (parts.length === 2 && wide.has(parts[0])) return null
    return prefixPatternFor(name)
  }
  const miscOf = (head) => {
    const id = groupIdFor('global', `${head}_misc`)
    const found = next.find((group) => group.id === id)
    if (found) return found
    const made = {
      id, kind: 'global', label: `${head} 其它（按需）`, members: [], createdAt: now,
    }
    next.push(made)
    created.push(made)
    return made
  }
  const other = () => {
    const found = next.find((group) => group.id === OTHER_ID)
    if (found) return found
    const made = {
      id: OTHER_ID, kind: 'global', label: OTHER_LABEL, members: [], createdAt: now,
    }
    next.push(made)
    created.push(made)
    return made
  }
  for (const schema of list) {
    const name = typeof schema?.name === 'string' ? schema.name : ''
    if (name === '' || ownerGroupFor({ name }, next)) continue
    if (RESIDENT_TOOLS.has(name)) continue
    const pattern = patternFor(name)
    if (name.includes('_') && !name.includes('__') && pattern === null) {
      const bucket = miscOf(name.split('_')[0])
      bucket.members = [...new Set([...(bucket.members ?? []), name])]
      continue
    }
    if (pattern !== null) {
      const existing = next.find((group) => group.kind === 'prefix' && group.pattern === pattern)
      if (existing) continue
      const made = prefixGroup(pattern, now)
      next.push(made)
      created.push(made)
      continue
    }
    const plugin = typeof schema?.plugin === 'string' ? schema.plugin.trim() : ''
    if (plugin !== '') {
      if (next.some((group) => group.kind === 'plugin' && group.plugin === plugin)) continue
      const made = pluginGroup(plugin, now)
      next.push(made)
      created.push(made)
      continue
    }
    const bucket = other()
    bucket.members = [...new Set([...(bucket.members ?? []), name])]
  }
  return { groups: next, created }
}

/**
 * One-time repair of rows written before a row carried a group.
 *
 * - a row whose tool is no longer registered is dropped (it would show up in
 *   the catalog as a name nothing provides);
 * - a row with no group gets its owner and the tier that owner deserves:
 *   `baseGroups` normally, `more` for a low-frequency family;
 * - a row already sitting in `more` that names a normal group is lifted to
 *   `baseGroups` — 3.32.11 filed everything here.
 *
 * Returns a new state; the input is not mutated.
 */
export function remapUngroupedBaseRows(state, groups, options = {}) {
  const registered = options.registered instanceof Set ? options.registered : null
  const moved = []
  const keptUnknown = []
  const dropped = []
  const positions = {}
  for (const [id, position] of Object.entries(state?.positions ?? {})) {
    const rows = Array.isArray(position?.table) ? position.table : []
    const nextRows = []
    for (const row of rows) {
      const tool = typeof row?.tool === 'string' ? row.tool : ''
      // 一个工具此刻不在注册表里，不等于它不存在：MCP 服务端要几秒才连上，
      // 启动早期的一次对账会把它的行整行删掉，而且删了不会补回来。行是人的
      // 配置，不是注册表的缓存——不认识就原样留着。
      if (registered !== null && !registered.has(tool)) {
        keptUnknown.push(`${id}/${tool}`)
        nextRows.push(row)
        continue
      }
      if (RESIDENT_TOOLS.has(tool) || tool === '') {
        nextRows.push(row)
        continue
      }

      // 4tier-base：操作者显式写成 base 且组为空的行 = 有意常驻。
      if (row.tier === 'base' && String(row.group ?? '') === '') {
        nextRows.push(row)
        continue
      }
      const owner = ownerGroupFor({ name: tool }, groups)
      if (owner === null) {
        nextRows.push(row)
        continue
      }
      const deep = isLowFrequency(tool)
      const wantedTier = deep ? 'more' : 'baseGroups'
      const sameGroup = String(row.group ?? '') === owner.id
      if (sameGroup && row.tier === wantedTier) {
        nextRows.push(row)
        continue
      }
      if (row.tier !== 'base' && row.tier !== 'baseGroups' && row.tier !== 'more') {
        nextRows.push(row)
        continue
      }
      nextRows.push({ ...row, tier: wantedTier, group: owner.id })
      moved.push(`${id}/${tool}→${owner.id}@${wantedTier}`)
    }
    positions[id] = { ...position, table: nextRows }
  }
  return {
    state: { ...state, positions }, moved, keptUnknown, dropped,
  }
}
