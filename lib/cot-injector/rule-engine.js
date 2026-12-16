import { performance } from 'node:perf_hooks';
import { SnippetCache } from './snippet-cache.js';
function compileCondition(node) {
    switch (node.type) {
        case 'keywords': {
            const caseSensitive = Boolean(node.caseSensitive);
            const needles = caseSensitive ? node.values : node.values.map((v) => v.toLowerCase());
            if (node.matchAll) {
                return (text, lowerText) => {
                    const haystack = caseSensitive ? text : lowerText;
                    for (let i = 0; i < needles.length; i += 1) {
                        if (!haystack.includes(needles[i]))
                            return false;
                    }
                    return true;
                };
            }
            return (text, lowerText) => {
                const haystack = caseSensitive ? text : lowerText;
                for (let i = 0; i < needles.length; i += 1) {
                    if (haystack.includes(needles[i]))
                        return true;
                }
                return false;
            };
        }
        case 'regex': {
            // Strip stateful `g` and `y` flags so `.test()` never mutates `lastIndex`.
            const safeFlags = (node.flags ?? '').replace(/[gy]/g, '');
            const re = new RegExp(node.pattern, safeFlags);
            return (text) => re.test(text);
        }
        case 'all': {
            const children = node.conditions.map(compileCondition);
            return (text, lowerText) => {
                for (let i = 0; i < children.length; i += 1) {
                    if (!children[i](text, lowerText))
                        return false;
                }
                return true;
            };
        }
        case 'any': {
            const children = node.conditions.map(compileCondition);
            return (text, lowerText) => {
                for (let i = 0; i < children.length; i += 1) {
                    if (children[i](text, lowerText))
                        return true;
                }
                return false;
            };
        }
        case 'not': {
            const child = compileCondition(node.condition);
            return (text, lowerText) => !child(text, lowerText);
        }
    }
}
function buildRuleMatcher(def) {
    const parts = [];
    if (def.condition)
        parts.push(def.condition);
    if (def.keywords && def.keywords.length > 0) {
        parts.push({
            type: 'keywords',
            values: def.keywords,
            caseSensitive: def.case_sensitive ?? false,
        });
    }
    if (def.regex) {
        parts.push({
            type: 'regex',
            pattern: def.regex,
            flags: def.regex_flags,
        });
    }
    if (parts.length === 1) {
        return compileCondition(parts[0]);
    }
    return compileCondition({ type: 'all', conditions: parts });
}
/**
 * High-performance precompiled rule engine.
 * - Precompiles all regexes & lowercase keyword needles once on config load.
 * - Sorts rules by descending priority once on config load.
 * - Enforces `max_scan_chars` safety window so worst-case turn evaluation stays < 1ms.
 */
export class RuleEngine {
    config;
    compiledRules = [];
    sessions = new Map();
    snippetCache;
    statsStore;
    onSourceError;
    constructor(config, options = {}) {
        this.snippetCache = options.snippetCache ?? new SnippetCache(options.baseDir ?? process.cwd());
        this.statsStore = options.statsStore;
        this.onSourceError = options.onSourceError;
        this.config = config;
        this.compile(config);
        this.statsStore?.syncRules(config, this.snippetCache);
    }
    getConfig() {
        return this.config;
    }
    getSnippetCache() {
        return this.snippetCache;
    }
    getStatsStore() {
        return this.statsStore;
    }
    /** Atomically swaps in a validated config while preserving per-session cooldown state. */
    updateConfig(nextConfig) {
        const compiled = this.buildCompiledList(nextConfig);
        this.config = nextConfig;
        this.compiledRules = compiled;
        this.statsStore?.syncRules(nextConfig, this.snippetCache);
    }
    clearSession(sessionId) {
        this.sessions.delete(sessionId);
    }
    compile(cfg) {
        this.compiledRules = this.buildCompiledList(cfg);
    }
    buildCompiledList(cfg) {
        return [...cfg.rules]
            .sort((a, b) => b.priority - a.priority)
            .map((def) => ({
            def,
            match: buildRuleMatcher(def),
        }));
    }
    getSessionState(sessionId) {
        let state = this.sessions.get(sessionId);
        if (!state) {
            state = {
                lastInjectedTurn: new Map(),
                firedOnce: new Set(),
            };
            this.sessions.set(sessionId, state);
        }
        return state;
    }
    resolveSourceContent(def) {
        if (def.source.type === 'inline') {
            return def.source.content.trim();
        }
        try {
            return this.snippetCache.get(def.source.path);
        }
        catch (err) {
            this.onSourceError?.(def.id, err);
            return '';
        }
    }
    evaluate(extracted, context) {
        const startNs = performance.now();
        const maxScan = this.config.max_scan_chars;
        // Slice tail of very long reasoning/outputs so matching stays strictly bounded & <1ms.
        const cotText = extracted.cot.length > maxScan ? extracted.cot.slice(-maxScan) : extracted.cot;
        const outputText = extracted.output.length > maxScan ? extracted.output.slice(-maxScan) : extracted.output;
        const bothText = cotText && outputText ? `${cotText}\n\n${outputText}` : cotText || outputText;
        const cotLower = cotText.toLowerCase();
        const outputLower = outputText.toLowerCase();
        const bothLower = cotLower && outputLower ? `${cotLower}\n\n${outputLower}` : cotLower || outputLower;
        const state = this.getSessionState(context.sessionId);
        const matched = [];
        const skipped = [];
        const maxChars = this.config.max_inject_chars;
        const sep = this.config.join_separator;
        let remainingBudget = maxChars;
        let truncatedByBudget = false;
        for (let i = 0; i < this.compiledRules.length; i += 1) {
            const { def, match } = this.compiledRules[i];
            if (!def.enabled) {
                continue;
            }
            if (this.statsStore?.isMuted(def.id)) {
                skipped.push({
                    ruleId: def.id,
                    priority: def.priority,
                    reason: 'muted',
                    detail: 'Rule is muted in dashboard',
                });
                continue;
            }
            let target = '';
            let targetLower = '';
            if (def.scope === 'cot_only') {
                target = cotText;
                targetLower = cotLower;
            }
            else if (def.scope === 'output_only') {
                target = outputText;
                targetLower = outputLower;
            }
            else {
                target = bothText;
                targetLower = bothLower;
            }
            if (target.length === 0)
                continue;
            if (!match(target, targetLower))
                continue;
            if (def.once_per_session && state.firedOnce.has(def.id)) {
                skipped.push({
                    ruleId: def.id,
                    priority: def.priority,
                    reason: 'once_per_session',
                    detail: 'Already triggered once in this session',
                });
                continue;
            }
            if (def.cooldown_turns > 0) {
                const lastTurn = state.lastInjectedTurn.get(def.id);
                if (lastTurn !== undefined && context.turn - lastTurn <= def.cooldown_turns) {
                    skipped.push({
                        ruleId: def.id,
                        priority: def.priority,
                        reason: 'cooldown',
                        detail: `Last fired at turn ${lastTurn}, cooldown=${def.cooldown_turns}, current=${context.turn}`,
                    });
                    continue;
                }
            }
            const rawContent = this.resolveSourceContent(def);
            if (!rawContent) {
                skipped.push({
                    ruleId: def.id,
                    priority: def.priority,
                    reason: 'empty_source',
                    detail: def.source.type === 'file' ? `Failed or empty file: ${def.source.path}` : 'Empty inline source',
                });
                continue;
            }
            const sepCost = matched.length > 0 ? sep.length : 0;
            if (remainingBudget <= sepCost) {
                truncatedByBudget = true;
                skipped.push({
                    ruleId: def.id,
                    priority: def.priority,
                    reason: 'budget_exceeded',
                    detail: `Global max_inject_chars (${maxChars}) exhausted`,
                });
                continue;
            }
            const available = remainingBudget - sepCost;
            let finalContent = rawContent;
            let truncated = false;
            if (rawContent.length > available) {
                finalContent = rawContent.slice(0, available);
                truncated = true;
                truncatedByBudget = true;
            }
            remainingBudget -= sepCost + finalContent.length;
            matched.push({
                ruleId: def.id,
                priority: def.priority,
                content: finalContent,
                truncated,
                originalChars: rawContent.length,
                injectedChars: finalContent.length,
            });
            if (!context.dryRun) {
                state.lastInjectedTurn.set(def.id, context.turn);
                if (def.once_per_session) {
                    state.firedOnce.add(def.id);
                }
                this.statsStore?.recordTrigger(def.id);
            }
        }
        const payload = matched.map((m) => m.content).join(sep);
        const durationMs = Number((performance.now() - startNs).toFixed(4));
        return {
            sessionId: context.sessionId,
            turn: context.turn,
            step: context.step,
            durationMs,
            scannedCotChars: cotText.length,
            scannedOutputChars: outputText.length,
            matched,
            skipped,
            payload,
            totalInjectedChars: payload.length,
            truncatedByBudget,
        };
    }
}
//# sourceMappingURL=rule-engine.js.map