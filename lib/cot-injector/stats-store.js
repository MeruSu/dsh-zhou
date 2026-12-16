import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export function localDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}
function recentDateKeys(days, now = new Date()) {
    const keys = [];
    for (let i = 0; i < days; i += 1) {
        const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        keys.push(localDateKey(dt));
    }
    return keys;
}
function computeRuleFingerprint(rule, resolvedContent) {
    const payload = JSON.stringify({
        id: rule.id,
        description: rule.description ?? '',
        enabled: rule.enabled,
        scope: rule.scope,
        priority: rule.priority,
        cooldown_turns: rule.cooldown_turns,
        once_per_session: rule.once_per_session,
        keywords: rule.keywords ?? null,
        case_sensitive: rule.case_sensitive ?? null,
        regex: rule.regex ?? null,
        regex_flags: rule.regex_flags ?? null,
        condition: rule.condition ?? null,
        source: rule.source,
        resolvedContent,
    });
    return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}
/**
 * Persistent store for rule lifecycle timestamps (`createdAt` / `updatedAt`),
 * trigger counters (all-time, today, rolling 7 days), and mute flags.
 */
export class RuleStatsStore {
    filePath;
    logger;
    data = { version: 1, rules: {} };
    constructor(options = {}) {
        this.filePath = options.filePath ?? null;
        this.logger = options.logger;
        this.load();
    }
    load() {
        if (!this.filePath || !existsSync(this.filePath))
            return;
        try {
            const raw = readFileSync(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && parsed.rules && typeof parsed.rules === 'object') {
                this.data = {
                    version: 1,
                    rules: parsed.rules,
                };
            }
        }
        catch (err) {
            this.logger?.warn?.(`[dsh-cot-injector] Failed to load stats store "${this.filePath}": ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    save() {
        if (!this.filePath)
            return;
        try {
            mkdirSync(dirname(this.filePath), { recursive: true });
            const tmp = `${this.filePath}.tmp`;
            writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
            renameSync(tmp, this.filePath);
        }
        catch (err) {
            this.logger?.warn?.(`[dsh-cot-injector] Failed to save stats store "${this.filePath}": ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    /**
     * Synchronizes loaded rules with stored metadata:
     * - First time seeing a rule -> initializes `createdAt` & `updatedAt` to now.
     * - Existing rule with changed fingerprint -> bumps `updatedAt` to now.
     */
    syncRules(config, snippetCache, now = new Date()) {
        const nowIso = now.toISOString();
        let dirty = false;
        for (const rule of config.rules) {
            let resolvedContent = '';
            if (rule.source.type === 'inline') {
                resolvedContent = rule.source.content.trim();
            }
            else if (snippetCache) {
                try {
                    resolvedContent = snippetCache.get(rule.source.path);
                }
                catch {
                    resolvedContent = '';
                }
            }
            const fp = computeRuleFingerprint(rule, resolvedContent);
            const existing = this.data.rules[rule.id];
            if (!existing) {
                this.data.rules[rule.id] = {
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    fingerprint: fp,
                    totalTriggers: 0,
                    dailyTriggers: {},
                    muted: false,
                };
                dirty = true;
            }
            else if (existing.fingerprint !== fp) {
                existing.fingerprint = fp;
                existing.updatedAt = nowIso;
                dirty = true;
            }
        }
        if (dirty)
            this.save();
    }
    isMuted(ruleId) {
        return Boolean(this.data.rules[ruleId]?.muted);
    }
    setMuted(ruleId, muted, now = new Date()) {
        const nowIso = now.toISOString();
        let rec = this.data.rules[ruleId];
        if (!rec) {
            rec = {
                createdAt: nowIso,
                updatedAt: nowIso,
                fingerprint: '',
                totalTriggers: 0,
                dailyTriggers: {},
                muted: Boolean(muted),
            };
            this.data.rules[ruleId] = rec;
        }
        else {
            rec.muted = Boolean(muted);
        }
        this.save();
        return rec;
    }
    recordTrigger(ruleId, now = new Date()) {
        const nowIso = now.toISOString();
        const today = localDateKey(now);
        let rec = this.data.rules[ruleId];
        if (!rec) {
            rec = {
                createdAt: nowIso,
                updatedAt: nowIso,
                fingerprint: '',
                totalTriggers: 0,
                dailyTriggers: {},
                muted: false,
            };
            this.data.rules[ruleId] = rec;
        }
        rec.totalTriggers += 1;
        rec.dailyTriggers[today] = (rec.dailyTriggers[today] ?? 0) + 1;
        // Prune daily buckets older than 30 days to keep stats.json compact
        const keep = new Set(recentDateKeys(30, now));
        for (const dayKey of Object.keys(rec.dailyTriggers)) {
            if (!keep.has(dayKey))
                delete rec.dailyTriggers[dayKey];
        }
        this.save();
    }
    getRuleMetrics(ruleId, now = new Date()) {
        const rec = this.data.rules[ruleId];
        if (!rec) {
            const nowIso = now.toISOString();
            return {
                createdAt: nowIso,
                updatedAt: nowIso,
                totalTriggers: 0,
                last7DaysTriggers: 0,
                muted: false,
            };
        }
        const last7Keys = recentDateKeys(7, now);
        let last7 = 0;
        for (const k of last7Keys) {
            last7 += rec.dailyTriggers[k] ?? 0;
        }
        return {
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
            totalTriggers: rec.totalTriggers,
            last7DaysTriggers: last7,
            muted: Boolean(rec.muted),
        };
    }
    getSummary(rules, now = new Date()) {
        const today = localDateKey(now);
        let activeRuleCount = 0;
        let mutedRuleCount = 0;
        let totalTriggers = 0;
        let todayTriggers = 0;
        for (const rule of rules) {
            const rec = this.data.rules[rule.id];
            const muted = Boolean(rec?.muted);
            if (muted) {
                mutedRuleCount += 1;
            }
            else if (rule.enabled) {
                activeRuleCount += 1;
            }
            if (rec) {
                totalTriggers += rec.totalTriggers;
                todayTriggers += rec.dailyTriggers[today] ?? 0;
            }
        }
        return {
            ruleCount: rules.length,
            activeRuleCount,
            mutedRuleCount,
            totalTriggers,
            todayTriggers,
        };
    }
}
//# sourceMappingURL=stats-store.js.map