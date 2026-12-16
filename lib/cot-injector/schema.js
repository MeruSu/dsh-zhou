import { z } from 'zod';
import { parse as parseYaml } from 'yaml';
const VALID_REGEX_FLAGS = /^[dgimsuvy]*$/;
function validateRegexPattern(pattern, flags) {
    if (flags && !VALID_REGEX_FLAGS.test(flags)) {
        return `Invalid regex flags "${flags}"`;
    }
    try {
        // Strip global/sticky flags at compile time if user passed them; validate syntax here.
        new RegExp(pattern, flags ?? '');
        return null;
    }
    catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}
const keywordConditionSchema = z.object({
    type: z.literal('keywords'),
    values: z.array(z.string().min(1)).min(1),
    caseSensitive: z.boolean().optional(),
    matchAll: z.boolean().optional(),
});
const regexConditionSchema = z
    .object({
    type: z.literal('regex'),
    pattern: z.string().min(1),
    flags: z.string().optional(),
})
    .superRefine((val, ctx) => {
    const err = validateRegexPattern(val.pattern, val.flags);
    if (err) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid regex "${val.pattern}": ${err}`,
            path: ['pattern'],
        });
    }
});
const conditionNodeSchema = z.lazy(() => z.union([
    keywordConditionSchema,
    regexConditionSchema,
    z.object({
        type: z.literal('all'),
        conditions: z.array(conditionNodeSchema).min(1),
    }),
    z.object({
        type: z.literal('any'),
        conditions: z.array(conditionNodeSchema).min(1),
    }),
    z.object({
        type: z.literal('not'),
        condition: conditionNodeSchema,
    }),
]));
const inlineSourceSchema = z.object({
    type: z.literal('inline'),
    content: z.string().min(1),
});
const fileSourceSchema = z.object({
    type: z.literal('file'),
    path: z.string().min(1),
});
const ruleSourceSchema = z.union([inlineSourceSchema, fileSourceSchema]);
const ruleDefinitionSchema = z
    .object({
    id: z
        .string()
        .min(1)
        .regex(/^[a-zA-Z0-9._:-]+$/, 'Rule id must match /^[a-zA-Z0-9._:-]+$/'),
    description: z.string().optional(),
    enabled: z.boolean().default(true),
    scope: z.enum(['cot_only', 'output_only', 'both']).default('cot_only'),
    priority: z.number().int().min(0).max(10_000).default(100),
    cooldown_turns: z.number().int().min(0).max(10_000).default(0),
    once_per_session: z.boolean().default(false),
    keywords: z.array(z.string().min(1)).min(1).optional(),
    case_sensitive: z.boolean().optional(),
    regex: z.string().min(1).optional(),
    regex_flags: z.string().optional(),
    condition: conditionNodeSchema.optional(),
    source: ruleSourceSchema,
})
    .superRefine((rule, ctx) => {
    const hasMatcher = Boolean(rule.condition || rule.keywords?.length || rule.regex);
    if (!hasMatcher) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Rule "${rule.id}" must define at least one of: condition, keywords, or regex`,
        });
    }
    if (rule.regex) {
        const err = validateRegexPattern(rule.regex, rule.regex_flags);
        if (err) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Rule "${rule.id}" has invalid regex "${rule.regex}": ${err}`,
                path: ['regex'],
            });
        }
    }
});
export const rulesConfigSchema = z
    .object({
    version: z.number().int().min(1).default(1),
    max_inject_chars: z.number().int().min(64).max(200_000).default(4_000),
    max_scan_chars: z.number().int().min(512).max(500_000).default(64_000),
    join_separator: z.string().default('\n\n---\n\n'),
    wrap_tag: z.string().min(1).default('dsh-cot-context'),
    rules: z.array(ruleDefinitionSchema).default([]),
})
    .superRefine((cfg, ctx) => {
    const seen = new Set();
    cfg.rules.forEach((rule, index) => {
        if (seen.has(rule.id)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Duplicate rule id "${rule.id}"`,
                path: ['rules', index, 'id'],
            });
        }
        seen.add(rule.id);
    });
});
/**
 * Parses YAML or JSON text and validates it strictly against `rulesConfigSchema`.
 * Never throws; returns a structured result so callers can keep previous valid rules on failure.
 */
export function parseRulesConfig(rawText, format = 'auto') {
    let parsed;
    try {
        if (format === 'json') {
            parsed = JSON.parse(rawText);
        }
        else if (format === 'yaml') {
            parsed = parseYaml(rawText);
        }
        else {
            const trimmed = rawText.trimStart();
            parsed = trimmed.startsWith('{') ? JSON.parse(rawText) : parseYaml(rawText);
        }
    }
    catch (err) {
        return {
            ok: false,
            error: `Syntax error while parsing rules config: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
    const result = rulesConfigSchema.safeParse(parsed);
    if (!result.success) {
        const details = result.error.issues
            .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
            .join('; ');
        return {
            ok: false,
            error: `Schema validation failed: ${details}`,
        };
    }
    return { ok: true, config: result.data };
}
//# sourceMappingURL=schema.js.map