import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { extractTurnContent } from './extractor.js';
import { rulesConfigSchema } from './schema.js';
import { RuleEngine } from './rule-engine.js';
export const COT_RULE_TOOL_NAME = 'mps_rule_manage';
const OVERBROAD_REGEX_PATTERNS = new Set(['.*', '.+', '^.*$', '^.+$', '[\\s\\S]*', '[\\s\\S]+', '.']);
function checkConditionSafety(node) {
    switch (node.type) {
        case 'keywords': {
            for (const kw of node.values) {
                const trimmed = kw.trim();
                if (trimmed.length < 2) {
                    return `触发词 "${kw}" 过短（至少需要 2 个字符），容易造成每步误触刷屏`;
                }
            }
            return null;
        }
        case 'regex': {
            const compact = node.pattern.trim();
            if (OVERBROAD_REGEX_PATTERNS.has(compact) || compact.length < 2) {
                return `正则 "${node.pattern}" 过于宽泛，容易造成每步误触刷屏`;
            }
            return null;
        }
        case 'all':
        case 'any': {
            for (const child of node.conditions) {
                const err = checkConditionSafety(child);
                if (err)
                    return err;
            }
            return null;
        }
        case 'not':
            return null;
    }
}
/**
 * Gate 2: Reject overly broad keywords/regexes that would fire on every step.
 */
export function validateTriggerSafety(rule) {
    if (Array.isArray(rule.keywords)) {
        for (const kw of rule.keywords) {
            if (kw.trim().length < 2) {
                return `触发词 "${kw}" 过短（至少需要 2 个字符），容易造成每步误触刷屏`;
            }
        }
    }
    if (typeof rule.regex === 'string') {
        const compact = rule.regex.trim();
        if (OVERBROAD_REGEX_PATTERNS.has(compact) || compact.length < 2) {
            return `正则 "${rule.regex}" 过于宽泛，容易造成每步误触刷屏`;
        }
    }
    if (rule.condition) {
        return checkConditionSafety(rule.condition);
    }
    return null;
}
function backupRulesFile(rulesPath, maxBackups = 5) {
    if (!existsSync(rulesPath))
        return;
    const backupDir = join(dirname(rulesPath), 'data', 'backups');
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = join(backupDir, `rules.${stamp}.yaml`);
    copyFileSync(rulesPath, backupPath);
    const files = readdirSync(backupDir)
        .filter((f) => f.startsWith('rules.') && f.endsWith('.yaml'))
        .sort();
    while (files.length > maxBackups) {
        const oldest = files.shift();
        if (oldest) {
            try {
                unlinkSync(join(backupDir, oldest));
            }
            catch { }
        }
    }
}
function atomicWriteRules(rulesPath, config) {
    mkdirSync(dirname(rulesPath), { recursive: true });
    backupRulesFile(rulesPath);
    const yamlText = stringifyYaml(config, { lineWidth: 120 });
    const tmpPath = `${rulesPath}.tmp`;
    writeFileSync(tmpPath, yamlText, 'utf8');
    renameSync(tmpPath, rulesPath);
}
function runDryTest(config, ruleId, testCot, baseDir) {
    const probeEngine = new RuleEngine(config, { baseDir });
    const res = probeEngine.evaluate(extractTurnContent({ reasoning_content: testCot, text: testCot }), {
        sessionId: 'tool-dry-test',
        turn: 1,
        dryRun: true,
    });
    const hit = res.matched.find((m) => m.ruleId === ruleId);
    if (hit) {
        return { matched: true, injected_chars: hit.injectedChars };
    }
    const skipped = res.skipped.find((s) => s.ruleId === ruleId);
    return {
        matched: false,
        injected_chars: 0,
        ...(skipped ? { skipped_reason: skipped.reason } : {}),
    };
}
/**
 * Safe single-rule management tool (`cot_rule_manage`) with 4 guardrails:
 * 1. Explicit `rule_id` required, strictly 1 rule per call (no bulk overwrite, no delete).
 * 2. Strict `zod` schema + regex compile validation before any write.
 * 3. Over-broad trigger guard (rejects <2-char keywords or `.*` wildcard regexes).
 * 4. Optional `dry_run` + `test_cot` verification, plus auto-backup & atomic write + live reload.
 */
export function executeCotRuleManage(args, deps) {
    const action = args?.action;
    const cfg = deps.engine.getConfig();
    const baseDir = dirname(deps.rulesPath);
    if (action === 'list') {
        const rules = [...cfg.rules]
            .sort((a, b) => b.priority - a.priority)
            .map((r) => ({
            id: r.id,
            description: r.description ?? '',
            enabled: r.enabled,
            muted: deps.statsStore.isMuted(r.id),
            priority: r.priority,
            scope: r.scope,
            cooldown_turns: r.cooldown_turns,
            once_per_session: r.once_per_session,
        }));
        return {
            ok: true,
            action,
            message: `共 ${rules.length} 条思维链提醒规则`,
            rules,
        };
    }
    const ruleId = typeof args?.rule_id === 'string' ? args.rule_id.trim() : '';
    if (!ruleId) {
        return {
            ok: false,
            action: String(action ?? ''),
            message: '必须明确指定 rule_id（每次仅允许操作一条规则）',
            error: 'E_MISSING_RULE_ID',
        };
    }
    const existingIdx = cfg.rules.findIndex((r) => r.id === ruleId);
    const existing = existingIdx >= 0 ? cfg.rules[existingIdx] : undefined;
    if (action === 'get') {
        if (!existing) {
            return { ok: false, action, rule_id: ruleId, message: `未找到规则 "${ruleId}"`, error: 'E_NOT_FOUND' };
        }
        return {
            ok: true,
            action,
            rule_id: ruleId,
            message: `已读取规则 "${ruleId}"`,
            rule: { ...existing, muted: deps.statsStore.isMuted(ruleId) },
        };
    }
    if (action === 'mute' || action === 'unmute') {
        if (!existing) {
            return { ok: false, action, rule_id: ruleId, message: `未找到规则 "${ruleId}"`, error: 'E_NOT_FOUND' };
        }
        const targetMuted = action === 'mute';
        if (!args.dry_run) {
            deps.statsStore.setMuted(ruleId, targetMuted);
        }
        return {
            ok: true,
            action,
            rule_id: ruleId,
            dry_run: Boolean(args.dry_run),
            message: targetMuted
                ? `规则 "${ruleId}" 已静默（不删除配置，随时可 unmute 恢复）`
                : `规则 "${ruleId}" 已取消静默并恢复生效`,
        };
    }
    if (action === 'create') {
        if (existing) {
            return {
                ok: false,
                action,
                rule_id: ruleId,
                message: `规则 "${ruleId}" 已存在，请改用 action="update" 或换一个新的 rule_id`,
                error: 'E_ALREADY_EXISTS',
            };
        }
        if (!args.content || !args.content.trim()) {
            return {
                ok: false,
                action,
                rule_id: ruleId,
                message: '新增规则必须提供非空的 content（触发句）',
                error: 'E_MISSING_CONTENT',
            };
        }
        const candidateRule = {
            id: ruleId,
            description: args.description ?? '',
            enabled: args.enabled ?? true,
            scope: args.scope ?? 'cot_only',
            priority: args.priority ?? 80,
            cooldown_turns: args.cooldown_turns ?? 3,
            once_per_session: args.once_per_session ?? false,
            ...(args.keywords ? { keywords: args.keywords } : {}),
            ...(args.case_sensitive !== undefined ? { case_sensitive: args.case_sensitive } : {}),
            ...(args.regex ? { regex: args.regex } : {}),
            ...(args.regex_flags ? { regex_flags: args.regex_flags } : {}),
            ...(args.condition ? { condition: args.condition } : {}),
            source: { type: 'inline', content: args.content.trim() },
        };
        const nextCandidate = {
            ...cfg,
            rules: [...cfg.rules, candidateRule],
        };
        const parsed = rulesConfigSchema.safeParse(nextCandidate);
        if (!parsed.success) {
            const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
            return { ok: false, action, rule_id: ruleId, message: `校验未通过：${detail}`, error: 'E_VALIDATION' };
        }
        const validatedRule = parsed.data.rules[parsed.data.rules.length - 1];
        const safetyErr = validateTriggerSafety(validatedRule);
        if (safetyErr) {
            return { ok: false, action, rule_id: ruleId, message: `安全护栏拦截：${safetyErr}`, error: 'E_OVERBROAD_TRIGGER' };
        }
        const testResult = args.test_cot ? runDryTest(parsed.data, ruleId, args.test_cot, baseDir) : undefined;
        if (!args.dry_run) {
            atomicWriteRules(deps.rulesPath, parsed.data);
            deps.engine.updateConfig(parsed.data);
            deps.logger?.info?.(`[dsh-cot-injector] Created rule "${ruleId}" via cot_rule_manage`);
        }
        return {
            ok: true,
            action,
            rule_id: ruleId,
            dry_run: Boolean(args.dry_run),
            message: args.dry_run ? `[预演] 规则 "${ruleId}" 校验通过，未写盘` : `已新增规则 "${ruleId}" 并立即热生效`,
            after: validatedRule,
            ...(testResult ? { test_result: testResult } : {}),
        };
    }
    if (action === 'update') {
        if (!existing) {
            return {
                ok: false,
                action,
                rule_id: ruleId,
                message: `未找到规则 "${ruleId}"，请先用 action="list" 确认 rule_id，或用 action="create" 新增`,
                error: 'E_NOT_FOUND',
            };
        }
        const updatedRule = {
            ...existing,
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.scope !== undefined ? { scope: args.scope } : {}),
            ...(args.priority !== undefined ? { priority: args.priority } : {}),
            ...(args.cooldown_turns !== undefined ? { cooldown_turns: args.cooldown_turns } : {}),
            ...(args.once_per_session !== undefined ? { once_per_session: args.once_per_session } : {}),
            ...(args.keywords !== undefined ? { keywords: args.keywords } : {}),
            ...(args.case_sensitive !== undefined ? { case_sensitive: args.case_sensitive } : {}),
            ...(args.content !== undefined ? { source: { type: 'inline', content: args.content.trim() } } : {}),
        };
        if (args.regex === null)
            delete updatedRule.regex;
        else if (args.regex !== undefined)
            updatedRule.regex = args.regex;
        if (args.regex_flags === null)
            delete updatedRule.regex_flags;
        else if (args.regex_flags !== undefined)
            updatedRule.regex_flags = args.regex_flags;
        if (args.condition === null)
            delete updatedRule.condition;
        else if (args.condition !== undefined)
            updatedRule.condition = args.condition;
        const nextRules = cfg.rules.map((r, idx) => (idx === existingIdx ? updatedRule : r));
        const nextCandidate = { ...cfg, rules: nextRules };
        const parsed = rulesConfigSchema.safeParse(nextCandidate);
        if (!parsed.success) {
            const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
            return { ok: false, action, rule_id: ruleId, message: `校验未通过：${detail}`, error: 'E_VALIDATION' };
        }
        const validatedRule = parsed.data.rules[existingIdx];
        const safetyErr = validateTriggerSafety(validatedRule);
        if (safetyErr) {
            return { ok: false, action, rule_id: ruleId, message: `安全护栏拦截：${safetyErr}`, error: 'E_OVERBROAD_TRIGGER' };
        }
        const testResult = args.test_cot ? runDryTest(parsed.data, ruleId, args.test_cot, baseDir) : undefined;
        if (!args.dry_run) {
            atomicWriteRules(deps.rulesPath, parsed.data);
            deps.engine.updateConfig(parsed.data);
            deps.logger?.info?.(`[dsh-cot-injector] Updated rule "${ruleId}" via cot_rule_manage`);
        }
        return {
            ok: true,
            action,
            rule_id: ruleId,
            dry_run: Boolean(args.dry_run),
            message: args.dry_run ? `[预演] 规则 "${ruleId}" 修改校验通过，未写盘` : `已安全更新规则 "${ruleId}" 并立即热生效`,
            before: existing,
            after: validatedRule,
            ...(testResult ? { test_result: testResult } : {}),
        };
    }
    return {
        ok: false,
        action: String(action ?? ''),
        message: `不支持的 action "${String(action)}"，可选值：list / get / create / update / mute / unmute`,
        error: 'E_BAD_ACTION',
    };
}
export const COT_RULE_OUTPUT_SCHEMA = {
    type: 'object',
    additionalProperties: true,
    required: ['ok', 'action', 'message'],
    properties: {
        ok: { type: 'boolean' },
        action: { type: 'string' },
        rule_id: { type: 'string' },
        dry_run: { type: 'boolean' },
        message: { type: 'string' },
        error: { type: 'string' },
        rules: { type: 'array', items: { type: 'object', additionalProperties: true } },
        rule: { type: 'object', additionalProperties: true },
        before: { type: 'object', additionalProperties: true },
        after: { type: 'object', additionalProperties: true },
        test_result: { type: 'object', additionalProperties: true },
    },
};
export function renderCotRuleResult(_args, value) {
    const v = value;
    if (!v || typeof v !== 'object')
        return [{ type: 'text', text: '' }];
    try {
        return [{ type: 'text', text: JSON.stringify(v, null, 2) }];
    }
    catch {
        return [{ type: 'text', text: v.message ?? '' }];
    }
}
export function buildCotRuleToolSpec(deps) {
    return {
        name: COT_RULE_TOOL_NAME,
        description: '安全管理思维链（CoT）提醒规则。严禁直接编辑 rules.yaml；必须通过本工具并明确指明 rule_id，每次仅操作 1 条规则。支持 list / get / create / update / mute / unmute（不提供删除，用 mute 静默代替），内置 Schema/正则校验、防过宽触发词护栏、dry_run 预演、自动备份与原子热更新。',
        parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['action'],
            properties: {
                action: {
                    type: 'string',
                    enum: ['list', 'get', 'create', 'update', 'mute', 'unmute'],
                    description: '操作类型：list 列清单 / get 查单条 / create 新增 / update 局部更新 / mute 静默 / unmute 恢复',
                },
                rule_id: {
                    type: 'string',
                    description: '目标规则唯一 ID（list 以外的所有操作必填；仅允许字母/数字/._:-）',
                },
                description: { type: 'string', description: '人话规则说明备注' },
                enabled: { type: 'boolean', description: 'YAML 级启用开关' },
                scope: { type: 'string', enum: ['cot_only', 'output_only', 'both'], description: '匹配范围，默认 cot_only' },
                priority: { type: 'integer', minimum: 0, maximum: 10000, description: '优先级（越大越靠前）' },
                cooldown_turns: { type: 'integer', minimum: 0, maximum: 10000, description: '触发后冷却步/轮数' },
                once_per_session: { type: 'boolean', description: '是否单会话仅触发一次' },
                keywords: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '触发关键词列表（每个词至少 2 个字符）',
                },
                case_sensitive: { type: 'boolean', description: '关键词是否区分大小写' },
                regex: { anyOf: [{ type: 'string' }, { type: 'null' }], description: '正则表达式（传 null 可清除）' },
                regex_flags: { anyOf: [{ type: 'string' }, { type: 'null' }], description: '正则标志如 i（传 null 可清除）' },
                condition: {
                    anyOf: [{ type: 'object' }, { type: 'null' }],
                    description: '可选布尔组合条件树（all/any/not/keywords/regex，传 null 可清除）',
                },
                content: { type: 'string', description: '触发后注入的提醒句内容（内联文本）' },
                dry_run: { type: 'boolean', description: '为 true 时仅校验与预演，不落盘' },
                test_cot: { type: 'string', description: '可选：附带一段模拟思维链文本，现场验证修改后是否命中' },
            },
        },
        output: {
            schema: COT_RULE_OUTPUT_SCHEMA,
            render: renderCotRuleResult,
        },
        async execute(args) {
            return executeCotRuleManage(args, deps);
        },
    };
}
//# sourceMappingURL=rule-tool.js.map