export const COT_HTTP_ROUTE = '/api/dsh-cot-injector';
function collectTriggerBadges(node, negated = false, out = []) {
    switch (node.type) {
        case 'keywords': {
            for (const v of node.values) {
                out.push({ kind: negated ? 'not' : 'keyword', text: v });
            }
            break;
        }
        case 'regex': {
            const display = `/${node.pattern}/${node.flags ?? ''}`;
            out.push({ kind: negated ? 'not' : 'regex', text: display });
            break;
        }
        case 'all':
        case 'any': {
            for (const child of node.conditions) {
                collectTriggerBadges(child, negated, out);
            }
            break;
        }
        case 'not': {
            collectTriggerBadges(node.condition, !negated, out);
            break;
        }
    }
    return out;
}
export function extractRuleTriggers(rule) {
    const badges = [];
    if (rule.condition) {
        collectTriggerBadges(rule.condition, false, badges);
    }
    if (Array.isArray(rule.keywords)) {
        for (const kw of rule.keywords) {
            badges.push({ kind: 'keyword', text: kw });
        }
    }
    if (rule.regex) {
        badges.push({ kind: 'regex', text: `/${rule.regex}/${rule.regex_flags ?? ''}` });
    }
    return badges;
}
export function serializeRulesForUi(engine, meta, statsStore) {
    const cfg = engine.getConfig();
    const cache = engine.getSnippetCache();
    const store = statsStore ?? engine.getStatsStore();
    const sorted = [...cfg.rules].sort((a, b) => b.priority - a.priority);
    const now = new Date();
    const rules = sorted.map((rule) => {
        let content = '';
        let sourceError = null;
        if (rule.source.type === 'inline') {
            content = rule.source.content.trim();
        }
        else {
            try {
                content = cache.get(rule.source.path);
            }
            catch (err) {
                sourceError = err instanceof Error ? err.message : String(err);
            }
        }
        const metrics = store
            ? store.getRuleMetrics(rule.id, now)
            : {
                createdAt: now.toISOString(),
                updatedAt: now.toISOString(),
                totalTriggers: 0,
                last7DaysTriggers: 0,
                muted: false,
            };
        return {
            id: rule.id,
            description: rule.description ?? '',
            enabled: rule.enabled,
            muted: metrics.muted,
            scope: rule.scope,
            priority: rule.priority,
            cooldownTurns: rule.cooldown_turns,
            oncePerSession: rule.once_per_session,
            triggers: extractRuleTriggers(rule),
            sourceType: rule.source.type,
            sourcePath: rule.source.type === 'file' ? rule.source.path : null,
            content,
            sourceError,
            createdAt: metrics.createdAt,
            updatedAt: metrics.updatedAt,
            totalTriggers: metrics.totalTriggers,
            last7DaysTriggers: metrics.last7DaysTriggers,
        };
    });
    const summary = store
        ? store.getSummary(cfg.rules, now)
        : {
            ruleCount: cfg.rules.length,
            activeRuleCount: cfg.rules.filter((r) => r.enabled).length,
            mutedRuleCount: 0,
            totalTriggers: 0,
            todayTriggers: 0,
        };
    return {
        ok: true,
        rulesPath: meta.rulesPath,
        triggerBoundary: meta.triggerBoundary,
        injectMode: meta.injectMode,
        maxInjectChars: cfg.max_inject_chars,
        summary,
        rules,
    };
}
export function createCotHttpHandler(options) {
    const meta = {
        rulesPath: options.rulesPath,
        triggerBoundary: options.triggerBoundary,
        injectMode: options.injectMode,
    };
    return async (request) => {
        try {
            if (request.headers.get('x-cot-injector') !== '1') {
                return Response.json({ ok: false, error: 'missing header' }, { status: 403 });
            }
        }
        catch {
            return Response.json({ ok: false, error: 'bad request' }, { status: 400 });
        }
        let pathname = '';
        try {
            pathname = new URL(request.url).pathname.replace(/\/+$/, '');
        }
        catch {
            pathname = '';
        }
        if (pathname === `${COT_HTTP_ROUTE}/rules`) {
            return Response.json(serializeRulesForUi(options.engine, meta, options.statsStore));
        }
        if (pathname === `${COT_HTTP_ROUTE}/reload`) {
            if (options.reloader) {
                const res = options.reloader.reloadNow();
                if (!res.ok) {
                    return Response.json({
                        ...serializeRulesForUi(options.engine, meta, options.statsStore),
                        ok: false,
                        error: res.error,
                    }, { status: 422 });
                }
            }
            else {
                options.engine.getSnippetCache().invalidate();
                options.statsStore.syncRules(options.engine.getConfig(), options.engine.getSnippetCache());
            }
            return Response.json(serializeRulesForUi(options.engine, meta, options.statsStore));
        }
        if (pathname === `${COT_HTTP_ROUTE}/mute`) {
            let ruleId = '';
            let muted = null;
            try {
                const url = new URL(request.url);
                if (url.searchParams.has('ruleId')) {
                    ruleId = url.searchParams.get('ruleId') ?? '';
                    const m = url.searchParams.get('muted');
                    if (m === '1' || m === 'true')
                        muted = true;
                    else if (m === '0' || m === 'false')
                        muted = false;
                }
                else {
                    const body = (await request.json());
                    if (typeof body?.ruleId === 'string')
                        ruleId = body.ruleId;
                    if (typeof body?.muted === 'boolean')
                        muted = body.muted;
                }
            }
            catch {
                return Response.json({ ok: false, error: 'invalid mute payload' }, { status: 400 });
            }
            if (!ruleId || muted === null) {
                return Response.json({ ok: false, error: 'ruleId and boolean muted are required' }, { status: 400 });
            }
            options.statsStore.setMuted(ruleId, muted);
            return Response.json(serializeRulesForUi(options.engine, meta, options.statsStore));
        }
        return Response.json({ ok: false, error: 'not-found' }, { status: 404 });
    };
}
//# sourceMappingURL=http-api.js.map