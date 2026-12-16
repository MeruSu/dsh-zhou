const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';
/**
 * Extracts Chain-of-Thought (CoT) and visible output from multiple formats:
 * 1. DSH 0.3.0 native ContentBlock[] (`{ type: 'reasoning', text }` / `{ type: 'text', text }`)
 * 2. OpenAI / DeepSeek style `reasoning_content` field
 * 3. Inline `<think>...</think>` tags (supports multiple segments and unclosed trailing tags)
 *
 * Uses linear indexOf scanning rather than backtracking regexes to stay O(n) and
 * immune to catastrophic backtracking on very long reasoning traces.
 */
export function extractTurnContent(input) {
    const cotParts = [];
    const rawOutputParts = [];
    let hadUnclosedThink = false;
    if (typeof input.reasoning_content === 'string' && input.reasoning_content.length > 0) {
        cotParts.push(input.reasoning_content);
    }
    if (Array.isArray(input.contentBlocks)) {
        for (const block of input.contentBlocks) {
            if (!block || typeof block.text !== 'string' || block.text.length === 0)
                continue;
            if (block.type === 'reasoning' || block.type === 'thinking') {
                cotParts.push(block.text);
            }
            else if (block.type === 'text') {
                rawOutputParts.push(block.text);
            }
        }
    }
    if (typeof input.text === 'string' && input.text.length > 0) {
        rawOutputParts.push(input.text);
    }
    const visibleParts = [];
    for (const raw of rawOutputParts) {
        const parsed = splitThinkTags(raw);
        for (const seg of parsed.thinks) {
            if (seg.length > 0)
                cotParts.push(seg);
        }
        if (parsed.visible.length > 0) {
            visibleParts.push(parsed.visible);
        }
        if (parsed.hadUnclosedThink) {
            hadUnclosedThink = true;
        }
    }
    return {
        cot: cotParts.join('\n\n').trim(),
        output: visibleParts.join('\n\n').trim(),
        cotSegments: cotParts.length,
        hadUnclosedThink,
    };
}
/**
 * Linear-time parser for `<think>...</think>` (case-insensitive tags).
 * Handles multiple blocks and unclosed trailing `<think>` gracefully.
 */
function splitThinkTags(source) {
    const lower = source.toLowerCase();
    const thinks = [];
    const visibleChunks = [];
    let cursor = 0;
    let hadUnclosedThink = false;
    while (cursor < source.length) {
        const openIdx = lower.indexOf(THINK_OPEN, cursor);
        if (openIdx === -1) {
            visibleChunks.push(source.slice(cursor));
            break;
        }
        if (openIdx > cursor) {
            visibleChunks.push(source.slice(cursor, openIdx));
        }
        const bodyStart = openIdx + THINK_OPEN.length;
        const closeIdx = lower.indexOf(THINK_CLOSE, bodyStart);
        if (closeIdx === -1) {
            // Unclosed <think> tag: treat remaining text as CoT
            const body = source.slice(bodyStart).trim();
            if (body.length > 0)
                thinks.push(body);
            hadUnclosedThink = true;
            break;
        }
        const body = source.slice(bodyStart, closeIdx).trim();
        if (body.length > 0)
            thinks.push(body);
        cursor = closeIdx + THINK_CLOSE.length;
    }
    return {
        thinks,
        visible: visibleChunks.join('').trim(),
        hadUnclosedThink,
    };
}
//# sourceMappingURL=extractor.js.map