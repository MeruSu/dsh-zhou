export const SOURCE_KIND = 'dsh-cot-injector';
export const MARKER_START_PREFIX = '<!-- dsh-cot-injector:start';
export const MARKER_END = '<!-- dsh-cot-injector:end -->';
export function formatInjectedBlock(pending) {
    const tag = pending.wrapTag || 'dsh-cot-context';
    const meta = `rules=${pending.ruleIds.join(',')} turn=${pending.createdAtTurn}`;
    return [
        `${MARKER_START_PREFIX} ${meta} -->`,
        `<${tag} rules="${pending.ruleIds.join(',')}">`,
        pending.payload,
        `</${tag}>`,
        MARKER_END,
    ].join('\n');
}
export function buildInjectedUserMessage(pending) {
    const formatted = formatInjectedBlock(pending);
    return {
        role: 'user',
        content: [{ type: 'text', text: formatted }],
        source: {
            kind: SOURCE_KIND,
            form: 'snapshot',
            sections: [
                {
                    name: `${SOURCE_KIND} (${pending.ruleIds.join(', ')})`,
                    text: pending.payload,
                },
            ],
            ruleIds: pending.ruleIds,
            turn: pending.createdAtTurn,
        },
    };
}
export function createPendingInjection(result, wrapTag) {
    if (!result.payload || result.matched.length === 0)
        return null;
    return {
        ruleIds: result.matched.map((m) => m.ruleId),
        payload: result.payload,
        wrapTag,
        createdAtTurn: result.turn,
        createdAtStep: result.step,
    };
}
/**
 * KV-Cache-friendly tail injection for DSH 0.3.0 `agent/pre-step` waterfall.
 * - Never touches the system prompt or any earlier messages.
 * - Returns a new decision object with the injected context appended strictly at the tail.
 * - Deduplicates if an identical marker block is already present in `decision.messages`.
 */
export function applyPreStepInjection(decision, pending) {
    if (!pending || decision.kind !== 'enter')
        return decision;
    const injected = buildInjectedUserMessage(pending);
    const injectedText = injected.content[0].text;
    const alreadyPresent = decision.messages.some((msg) => msg.source?.kind === SOURCE_KIND &&
        Array.isArray(msg.content) &&
        msg.content.some((block) => block.type === 'text' && block.text === injectedText));
    if (alreadyPresent)
        return decision;
    return {
        ...decision,
        messages: [...decision.messages, injected],
    };
}
/**
 * Ephemeral request-copy tail injection (non-mutating).
 * Produces a shallow copy of the outbound LLM message array with the injected
 * context appended strictly at the end — preserving byte-for-byte identity of
 * the opening System Prompt and every preceding turn for Prefix KV Cache reuse.
 */
export function applyRequestCopyInjection(requestMessages, pending) {
    if (!pending)
        return [...requestMessages];
    const injected = buildInjectedUserMessage(pending);
    return [...requestMessages, injected];
}
/**
 * Native DSH `agent.inject()` fallback channel.
 * Queues the message for the next pre-step without waking an idle agent.
 */
export function injectViaAgentApi(agent, pending) {
    if (!pending || typeof agent.inject !== 'function')
        return false;
    agent.inject(buildInjectedUserMessage(pending));
    return true;
}
/**
 * Strips previously injected `dsh-cot-injector` marker blocks from text if cleanup is needed.
 */
export function stripInjectedMarkers(text) {
    const startIdx = text.indexOf(MARKER_START_PREFIX);
    if (startIdx === -1)
        return text;
    const endIdx = text.indexOf(MARKER_END, startIdx);
    if (endIdx === -1)
        return text;
    const before = text.slice(0, startIdx);
    const after = text.slice(endIdx + MARKER_END.length);
    return `${before}${after}`.trim();
}
//# sourceMappingURL=injector.js.map