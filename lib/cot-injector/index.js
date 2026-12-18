import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTurnContent } from './extractor.js';
import { parseRulesConfig, rulesConfigSchema } from './schema.js';
import { RuleEngine } from './rule-engine.js';
import { RulesHotReloader } from './hot-reload.js';
import { AuditLogger } from './logger.js';
import { RuleStatsStore } from './stats-store.js';
import { COT_HTTP_ROUTE, createCotHttpHandler } from './http-api.js';
import { buildCotRuleToolSpec, COT_RULE_TOOL_NAME } from './rule-tool.js';
import { applyPreStepInjection, createPendingInjection, injectViaAgentApi, } from './injector.js';
/** Cordis plugin identifier */
export const name = 'dsh-cot-injector';
/** Required DSH host services */
export const inject = ['agents'];
function defaultEmptyConfig() {
    return rulesConfigSchema.parse({});
}
function loadInitialConfig(rulesPath, ctx) {
    if (!existsSync(rulesPath)) {
        ctx.logger?.warn?.(`[dsh-cot-injector] Rules file not found at "${rulesPath}", starting with empty rule set.`);
        return defaultEmptyConfig();
    }
    try {
        const raw = readFileSync(rulesPath, 'utf8');
        const ext = extname(rulesPath).toLowerCase();
        const format = ext === '.json' ? 'json' : ext === '.yaml' || ext === '.yml' ? 'yaml' : 'auto';
        const parsed = parseRulesConfig(raw, format);
        if (parsed.ok)
            return parsed.config;
        ctx.logger?.error?.(`[dsh-cot-injector] Invalid initial rules file "${rulesPath}": ${parsed.error}. Starting with empty rule set.`);
    }
    catch (err) {
        ctx.logger?.error?.(`[dsh-cot-injector] Failed to load rules file "${rulesPath}": ${err instanceof Error ? err.message : String(err)}`);
    }
    return defaultEmptyConfig();
}
function assistantInputFromRecord(record) {
    if (record.type !== 'assistant/message')
        return null;
    const data = record.data;
    if (!data || typeof data !== 'object')
        return null;
    const message = (data.message ?? data);
    const content = message.content;
    const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : undefined;
    if (Array.isArray(content)) {
        return {
            contentBlocks: content,
            reasoning_content: reasoning,
        };
    }
    if (typeof content === 'string') {
        return {
            text: content,
            reasoning_content: reasoning,
        };
    }
    if (reasoning) {
        return { reasoning_content: reasoning };
    }
    return null;
}
function mergeAssistantInputs(inputs) {
    const blocks = [];
    const reasonings = [];
    const texts = [];
    for (const item of inputs) {
        if (Array.isArray(item.contentBlocks)) {
            for (const b of item.contentBlocks)
                blocks.push(b);
        }
        if (typeof item.reasoning_content === 'string' && item.reasoning_content.length > 0) {
            reasonings.push(item.reasoning_content);
        }
        if (typeof item.text === 'string' && item.text.length > 0) {
            texts.push(item.text);
        }
    }
    return {
        contentBlocks: blocks.length > 0 ? blocks : undefined,
        reasoning_content: reasonings.length > 0 ? reasonings.join('\n\n') : undefined,
        text: texts.length > 0 ? texts.join('\n\n') : undefined,
    };
}
function defaultDataRoot() {
    const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim()
        ? process.env.DSH_HOME.trim()
        : join(homedir(), '.dsh');
    return join(dshHome, 'dsh-zhou', 'cot-injector');
}
function seedDefaultRulesIfMissing(rulesPath, ctx) {
    if (existsSync(rulesPath))
        return;
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        const candidates = [
            join(here, 'rules.default.yaml'),
            resolve(here, '..', 'rules.yaml'),
            resolve(here, '..', 'rules.example.yaml'),
        ];
        const seedSrc = candidates.find((p) => existsSync(p));
        if (!seedSrc)
            return;
        mkdirSync(dirname(rulesPath), { recursive: true });
        copyFileSync(seedSrc, rulesPath);
        ctx.logger?.info?.(`[dsh-cot-injector] Seeded default rules to "${rulesPath}"`);
    }
    catch (err) {
        ctx.logger?.warn?.(`[dsh-cot-injector] Failed to seed default rules: ${err instanceof Error ? err.message : String(err)}`);
    }
}
/**
 * Main Cordis plugin entry point for DSH 0.3.0.
 */
export function apply(ctx, config = {}) {
    const dataRoot = defaultDataRoot();
    const rulesPath = resolve(config.rulesPath ?? join(dataRoot, 'rules.yaml'));
    if (!config.rulesPath) {
        seedDefaultRulesIfMissing(rulesPath, ctx);
    }
    const statsPath = resolve(config.statsPath ?? join(dirname(rulesPath), 'data', 'rule-stats.json'));
    const logPath = config.logPath !== undefined
        ? (config.logPath ? resolve(config.logPath) : '')
        : join(dirname(rulesPath), 'logs', 'cot-injector.jsonl');
    const triggerBoundary = config.triggerBoundary ?? 'step';
    const injectMode = config.injectMode ?? 'pre-step';
    const hotReloadEnabled = config.hotReload !== false;
    const statsStore = new RuleStatsStore({
        filePath: statsPath,
        logger: ctx.logger,
    });
    const initialConfig = loadInitialConfig(rulesPath, ctx);
    const engine = new RuleEngine(initialConfig, {
        baseDir: dirname(rulesPath),
        statsStore,
        onSourceError: (ruleId, err) => {
            ctx.logger?.warn?.(`[dsh-cot-injector] Failed to load snippet for rule "${ruleId}": ${err instanceof Error ? err.message : String(err)}`);
        },
    });
    const auditLogger = logPath
        ? new AuditLogger({
            logPath,
            maxBytes: config.maxLogBytes,
            logger: ctx.logger,
        })
        : null;
    const reloader = hotReloadEnabled
        ? new RulesHotReloader({
            rulesPath,
            engine,
            logger: ctx.logger,
        })
        : null;
    reloader?.start();
    const buffers = new Map();
    const pendingBySession = new Map();
    const sessionDisposers = new Map();
    const disposers = [];
    const getBuffer = (sessionId) => {
        let buf = buffers.get(sessionId);
        if (!buf) {
            buf = { turn: 0, step: 0, inputs: [] };
            buffers.set(sessionId, buf);
        }
        return buf;
    };
    const flushAndEvaluate = (agent, turn, step) => {
        const buf = buffers.get(agent.id);
        if (!buf || buf.inputs.length === 0)
            return;
        const merged = mergeAssistantInputs(buf.inputs);
        buf.inputs = [];
        const extracted = extractTurnContent(merged);
        const result = engine.evaluate(extracted, {
            sessionId: agent.id,
            turn,
            step,
        });
        auditLogger?.recordEvaluation(result);
        const pending = createPendingInjection(result, engine.getConfig().wrap_tag);
        if (!pending)
            return;
        if (injectMode === 'agent-inject') {
            const ok = injectViaAgentApi(agent, pending);
            if (!ok) {
                pendingBySession.set(agent.id, pending);
            }
        }
        else {
            pendingBySession.set(agent.id, pending);
        }
    };
    const agentOf = (sessionId) => (ctx.get('agents')?.list?.() ?? []).find((entry) => entry?.id === sessionId);
    const handleSessionEvent = (sessionId, record) => {
        if (!sessionId || !record || typeof record.type !== 'string')
            return;
        const buf = getBuffer(sessionId);
        const data = record.data;
        if (record.type === 'turn/start') {
            const turnNum = typeof data?.turn === 'number' ? data.turn : buf.turn + 1;
            buf.turn = turnNum;
            buf.step = 0;
            buf.inputs = [];
            return;
        }
        if (record.type === 'step/start') {
            if (typeof data?.turn === 'number')
                buf.turn = data.turn;
            if (typeof data?.step === 'number')
                buf.step = data.step;
            return;
        }
        if (record.type === 'assistant/message') {
            const input = assistantInputFromRecord(record);
            if (input)
                buf.inputs.push(input);
            return;
        }
        if (record.type === 'step/end' && triggerBoundary === 'step') {
            const turnNum = typeof data?.turn === 'number' ? data.turn : buf.turn;
            const stepNum = typeof data?.step === 'number' ? data.step : buf.step;
            const agent = agentOf(sessionId);
            if (agent)
                flushAndEvaluate(agent, turnNum, stepNum);
            return;
        }
        if (record.type === 'turn/end' && triggerBoundary === 'turn') {
            const turnNum = typeof data?.turn === 'number' ? data.turn : buf.turn;
            const agent = agentOf(sessionId);
            if (agent)
                flushAndEvaluate(agent, turnNum);
        }
    };
    const attachAgent = (agent) => {
        if (!agent?.id)
            return;
        sessionDisposers.set(agent.id, true);
    };
    const d1 = ctx.on('agent/created', (payload) => {
        const p = payload;
        if (p?.agent)
            attachAgent(p.agent);
    });
    if (typeof d1 === 'function')
        disposers.push(d1);
    const d1b = ctx.on('session/event', (session, event) => {
        handleSessionEvent(session?.id, event);
    });
    if (typeof d1b === 'function')
        disposers.push(d1b);
    const d2 = ctx.on('agent/turn-stopping', (payload) => {
        const p = payload;
        if (!p?.agent || triggerBoundary !== 'turn')
            return;
        const buf = buffers.get(p.agent.id);
        if (buf && buf.inputs.length > 0) {
            flushAndEvaluate(p.agent, p.turn ?? buf.turn);
        }
    });
    if (typeof d2 === 'function')
        disposers.push(d2);
    const d3 = ctx.on('agent/pre-step', async (payload, next) => {
        const p = payload;
        const nextFn = next;
        const decision = await nextFn();
        if (!p?.agent?.id || decision.kind !== 'enter')
            return decision;
        const pending = pendingBySession.get(p.agent.id) ?? null;
        if (!pending)
            return decision;
        pendingBySession.delete(p.agent.id);
        return applyPreStepInjection(decision, pending);
    });
    if (typeof d3 === 'function')
        disposers.push(d3);
    const d4 = ctx.on('agent/disposed', (payload) => {
        const p = payload;
        const id = p?.agent?.id;
        if (!id)
            return;
        sessionDisposers.delete(id);
        buffers.delete(id);
        pendingBySession.delete(id);
        engine.clearSession(id);
    });
    if (typeof d4 === 'function')
        disposers.push(d4);
    // Mount optional HTTP endpoint for the titlebar 「提醒」 viewer card
    const httpHandler = createCotHttpHandler({
        engine,
        reloader,
        statsStore,
        rulesPath,
        triggerBoundary,
        injectMode,
    });
    try {
        if (typeof ctx.inject === 'function') {
            ctx.inject(['webServer'], (webCtx) => {
                if (!webCtx.webServer?.register)
                    return;
                const unreg = webCtx.webServer.register({
                    kind: 'prefix',
                    path: COT_HTTP_ROUTE,
                    resource: (request) => httpHandler(request),
                });
                if (typeof unreg === 'function')
                    disposers.push(unreg);
            });
        }
        else if (ctx.webServer?.register) {
            const unreg = ctx.webServer.register({
                kind: 'prefix',
                path: COT_HTTP_ROUTE,
                resource: (request) => httpHandler(request),
            });
            if (typeof unreg === 'function')
                disposers.push(unreg);
        }
    }
    catch (err) {
        ctx.logger?.warn?.(`[dsh-cot-injector] Failed to register HTTP routes: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Register safe single-rule management tool (`cot_rule_manage`)
    const toolSpec = buildCotRuleToolSpec({
        engine,
        statsStore,
        rulesPath,
        logger: ctx.logger,
    });
    try {
        if (typeof ctx.inject === 'function') {
            ctx.inject(['tools'], (tCtx) => {
                if (!tCtx.tools?.register)
                    return;
                const unreg = tCtx.tools.register(toolSpec);
                if (typeof unreg === 'function')
                    disposers.push(unreg);
            });
        }
        else if (ctx.tools?.register) {
            const unreg = ctx.tools.register(toolSpec);
            if (typeof unreg === 'function')
                disposers.push(unreg);
        }
    }
    catch (err) {
        ctx.logger?.warn?.(`[dsh-cot-injector] Failed to register ${COT_RULE_TOOL_NAME}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const disposeAll = () => {
        reloader?.stop();
        for (const unsub of sessionDisposers.values())
            unsub();
        sessionDisposers.clear();
        for (const d of disposers)
            d();
        disposers.length = 0;
        buffers.clear();
        pendingBySession.clear();
    };
    ctx.effect?.(() => disposeAll);
    return disposeAll;
}
// Re-export public building blocks for programmatic usage & testing
export * from './types.js';
export { extractTurnContent } from './extractor.js';
export { parseRulesConfig, rulesConfigSchema } from './schema.js';
export { SnippetCache } from './snippet-cache.js';
export { RuleEngine } from './rule-engine.js';
export { RulesHotReloader } from './hot-reload.js';
export { AuditLogger } from './logger.js';
export { RuleStatsStore, localDateKey } from './stats-store.js';
export { COT_HTTP_ROUTE, createCotHttpHandler, extractRuleTriggers, serializeRulesForUi } from './http-api.js';
export { buildCotRuleToolSpec, COT_RULE_TOOL_NAME, executeCotRuleManage, validateTriggerSafety } from './rule-tool.js';
export { applyPreStepInjection, applyRequestCopyInjection, buildInjectedUserMessage, createPendingInjection, formatInjectedBlock, injectViaAgentApi, stripInjectedMarkers, } from './injector.js';
//# sourceMappingURL=index.js.map