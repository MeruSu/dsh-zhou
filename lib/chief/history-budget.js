/**
 * Hand-off artifact budget (1.2.6, corrected).
 *
 * One number, hard-coded, no configuration: **500 KB**. `handoff-artifact` and
 * `subagent-history` are the same document and both live under it. Under the
 * cap the card is passed through byte-for-byte — we would rather spend 140k
 * tokens than hand a child a different history than the parent had. Only when
 * the document is larger than the cap does anything get cut, and then the cut
 * follows the hand-off rule: keep the first turn (the goal) and the newest
 * turns (what we are doing now), and replace everything in between with one
 * `[evt a–b]` pointer that `mps_expand` can resolve.
 */

/**
 * The cap for one artifact, in bytes (UTF-8). Hard-coded on purpose: the user
 * accepted "500 KB ≈ 140k tokens per hand-off" as the ceiling, and a knob here
 * would only invite two different ceilings in two code paths.
 * @type {number}
 */
export const ARTIFACT_MAX_BYTES = 500 * 1024;

/** How the cap is spelled in logs and reports. */
export const CAP_LABEL = '500 KB';

/**
 * UTF-8 byte length, the unit the cap is expressed in.
 * @param {string} text - any string.
 * @returns {number} bytes.
 */
export function byteLength(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8');
}

/** A turn heading, as the artifact builder writes it: `### 轮 3  [evt 41–52]`. */
const TURN_HEADING = /^###\s+.*?\[evt\s+(\d+)\s*[–-]\s*(\d+)\]/u;

/**
 * Split the artifact into its head (everything before the first turn) and one
 * block per turn. Anything after the last heading belongs to that last turn, so
 * no trailing text can be lost.
 * @param {string} markdown - the artifact.
 * @returns {{ head: string, blocks: Array<{ heading: string, body: string, from: number, to: number }> }} parts.
 */
export function splitTurnBlocks(markdown) {
  const lines = markdown.split('\n');
  const head = [];
  const blocks = [];
  let current;
  for (const line of lines) {
    const hit = TURN_HEADING.exec(line);
    if (hit !== null) {
      if (current !== undefined) blocks.push(current);
      current = { heading: line, body: [], from: Number(hit[1]), to: Number(hit[2]) };
      continue;
    }
    if (current === undefined) head.push(line);
    else current.body.push(line);
  }
  if (current !== undefined) blocks.push(current);
  return { head: head.join('\n'), blocks };
}

/**
 * The pointer that replaces elided turns.
 * @param {number} from - first elided seq.
 * @param {number} to - last elided seq.
 * @param {number} count - how many turns were elided.
 * @returns {string} one heading-shaped line.
 */
export function elisionPointer(from, to, count) {
  return `### [evt ${from}–${to}] · 已省略 ${count} 轮（超出 ${CAP_LABEL}，原文用 mps_expand 取）`;
}

/** Clip a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
function clipToBytes(text, maxBytes) {
  if (byteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let cut = lo;
  // Do not leave half a surrogate pair behind.
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return text.slice(0, cut);
}

/**
 * Fit the artifact under the cap by eliding middle turns.
 *
 * Contract (1.2.6): under `maxBytes` the text is returned **unchanged**; over
 * it, the first `keepFirst` and the newest `keepLast` blocks survive, the gap
 * becomes one pointer, `keepLast` shrinks (to one) before the head is touched,
 * and as a last resort the newest block is clipped with an explicit marker.
 *
 * @param {string} markdown - the artifact.
 * @param {object} [options] - knobs.
 * @param {number} [options.maxBytes] - byte cap (default `ARTIFACT_MAX_BYTES`).
 * @param {number} [options.keepFirst] - leading turns to keep (default 1).
 * @param {number} [options.keepLast] - trailing turns to keep (default 6).
 * @returns {{ markdown: string, kept: number, elided: number, clipped: boolean, bytes: number, originalBytes: number, over: boolean }} result.
 */
export function elideTurns(markdown, options = {}) {
  const source = typeof markdown === 'string' ? markdown : '';
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : ARTIFACT_MAX_BYTES;
  const keepFirst = Math.max(0, Math.trunc(options.keepFirst ?? 1));
  const keepLastStart = Math.max(1, Math.trunc(options.keepLast ?? 6));
  const originalBytes = byteLength(source);
  const { head, blocks } = splitTurnBlocks(source);
  const total = blocks.length;

  const unchanged = {
    markdown: source,
    kept: total,
    elided: 0,
    clipped: false,
    bytes: originalBytes,
    originalBytes,
    over: false,
  };
  if (total === 0 || originalBytes <= maxBytes) return unchanged;

  const render = (keepLast) => {
    const firstEnd = Math.min(keepFirst, total);
    const lastStart = Math.max(firstEnd, total - keepLast);
    const parts = [];
    if (head.trim() !== '') parts.push(head.replace(/\s+$/u, ''));
    for (let i = 0; i < firstEnd; i += 1) {
      parts.push(`${blocks[i].heading}\n${blocks[i].body.join('\n')}`.replace(/\s+$/u, ''));
    }
    if (lastStart > firstEnd) {
      const gap = blocks.slice(firstEnd, lastStart);
      parts.push(elisionPointer(gap[0].from, gap.at(-1).to, gap.length));
    }
    for (let i = lastStart; i < total; i += 1) {
      parts.push(`${blocks[i].heading}\n${blocks[i].body.join('\n')}`.replace(/\s+$/u, ''));
    }
    const text = parts.join('\n\n');
    const elided = Math.max(0, total - firstEnd - Math.max(0, total - lastStart));
    return { text, kept: total - elided, elided };
  };

  let keepLast = keepLastStart;
  let last = render(keepLast);
  while (byteLength(last.text) > maxBytes && keepLast > 1) {
    keepLast -= 1;
    last = render(keepLast);
  }
  if (byteLength(last.text) <= maxBytes) {
    return { markdown: last.text, kept: last.kept, elided: last.elided, clipped: false, bytes: byteLength(last.text), originalBytes, over: true };
  }

  // Even the shortest form is too long: clip the tail, keep an explicit marker
  // so nobody mistakes a truncated card for a short conversation. A cap smaller
  // than the marker itself still must not be exceeded — the marker is clipped
  // to fit, never appended past the cap.
  const marker = '\n\n…（卡片超过 500 KB，尾部已截断；原文用 mps_expand 取）';
  const fittedMarker = byteLength(marker) <= maxBytes ? marker : clipToBytes(marker, maxBytes);
  const kept = clipToBytes(last.text, Math.max(0, maxBytes - byteLength(fittedMarker)));
  const text = `${kept.replace(/\s+$/u, '')}${fittedMarker}`;
  return { markdown: text, kept: last.kept, elided: last.elided, clipped: true, bytes: byteLength(text), originalBytes, over: true };
}
