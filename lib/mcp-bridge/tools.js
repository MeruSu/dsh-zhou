/**
 * Tool harvesting, schema normalization and two-tier dispatch for `mcp-host`.
 *
 * Reuses the exact `mps_*` definitions registered by `lib/chief/tools.js` (plus
 * any sibling `mps_*` tools present on `ctx.tools`, such as `mps_pos_*` and
 * `mps_rule_manage`) instead of maintaining a second schema copy. Adds one
 * bridge-specific convenience tool, `mps_wait_idle`, so remote MCP callers
 * (Antigravity, mobile Gemini, mobile ChatGPT) can wait for an asynchronous DSH
 * turn to finish and read its reply in one call without burning LLM tokens in a
 * polling loop.
 *
 * @module dsh-zhou/mcp-bridge/tools
 */

import { registerTools } from '../chief/tools.js';
import { toolDefinitions } from '../chief/tool-registry.js';

const POLL_INTERVAL_MS = 600;
const WAIT_DEFAULT_SECONDS = 30;
const WAIT_MAX_SECONDS = 120;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Convert DSH's internal JSON Schema into a strict, universally accepted MCP
 * `inputSchema` (compatible with OpenAI ChatGPT, Google Gemini Custom MCP, and
 * Antigravity).
 *
 * Specifically flattens `oneOf: [{ type: T }, { type: 'null' }]` into `{ type: T }`
 * while recording which keys accept `null` so `coerceMcpArgs` can restore `null`
 * when a caller passes `"null"` (or `""` on `mps_set_info.leader`).
 */
export function toMcpInputSchema(schema) {
  const nullableKeys = new Set();
  const convertNode = (node, keyName) => {
    if (!isPlainObject(node)) return { type: 'object', properties: {} };
    if (Array.isArray(node.oneOf)) {
      const nonNull = node.oneOf.filter((branch) => isPlainObject(branch) && branch.type !== 'null');
      const hasNull = node.oneOf.some((branch) => isPlainObject(branch) && branch.type === 'null');
      if (hasNull && nonNull.length === 1) {
        if (keyName) nullableKeys.add(keyName);
        const base = { ...nonNull[0] };
        if (typeof node.description === 'string') {
          base.description = `${node.description} (Pass "null" to send JSON null.)`;
        }
        return convertNode(base, undefined);
      }
    }
    const copy = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'additionalProperties') continue;
      if (key === 'properties' && isPlainObject(value)) {
        const props = {};
        for (const [propKey, propSpec] of Object.entries(value)) {
          props[propKey] = convertNode(propSpec, propKey);
        }
        copy.properties = props;
      } else if (key === 'items' && isPlainObject(value)) {
        copy.items = convertNode(value, undefined);
      } else {
        copy[key] = value;
      }
    }
    return copy;
  };

  const cleaned = convertNode(schema, undefined);
  if (cleaned.type !== 'object') cleaned.type = 'object';
  if (!isPlainObject(cleaned.properties)) cleaned.properties = {};
  return { inputSchema: cleaned, nullableKeys };
}

/** Restore `null` on nullable properties when an MCP client sends `"null"`. */
export function coerceMcpArgs(toolName, rawArgs, nullableKeys) {
  if (!isPlainObject(rawArgs)) return {};
  const out = { ...rawArgs };
  for (const key of nullableKeys) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) continue;
    if (out[key] === 'null') {
      out[key] = null;
    } else if (toolName === 'mps_set_info' && key === 'leader' && out[key] === '') {
      out[key] = null;
    }
  }
  return out;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildWaitIdleTool(core, getReadTool) {
  return {
    name: 'mps_wait_idle',
    description:
      'Wait for a target DSH Session to finish its active turn (transition from running to idle) '
      + 'without burning model tokens in a polling loop, and optionally read its latest messages '
      + 'as soon as it settles. Ideal right after mps_send when waiting for mainBrain or a worker.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        to: {
          type: 'string',
          description: 'Target Session: exact sessionId, unique prefix, title substring, "leader", or "latest".',
        },
        wait_seconds: {
          type: 'number',
          description: `Maximum seconds to wait before returning (1..${WAIT_MAX_SECONDS}, default ${WAIT_DEFAULT_SECONDS}).`,
        },
        include_read: {
          type: 'boolean',
          description: 'When true (default), automatically attaches the latest mps_read transcript once idle or timed out.',
        },
        limit: {
          type: 'integer',
          description: 'How many recent transcript items to include when include_read is true (1..20, default 4).',
        },
      },
      required: ['to'],
    },
    output: {
      render(_args, value) {
        const status = value.idle
          ? `idle after ${value.waitedMs} ms`
          : `still running/unknown (${String(value.running)}) after ${value.waitedMs} ms`;
        const head = `mps_wait_idle [${value.sessionId}${value.title ? ` "${value.title}"` : ''}]: ${status}`;
        const body = value.transcriptText ? `\n\n${value.transcriptText}` : '';
        return [{ type: 'text', text: `${head}${body}` }];
      },
    },
    async execute(args, exec) {
      const targetRef = typeof args?.to === 'string' ? args.to.trim() : '';
      if (targetRef === '') throw new Error('mps_wait_idle requires a non-empty `to` target');
      const callerId = exec?.agent?.id;
      const rawSeconds = Number.isFinite(args?.wait_seconds) ? Number(args.wait_seconds) : WAIT_DEFAULT_SECONDS;
      const waitSeconds = Math.min(WAIT_MAX_SECONDS, Math.max(1, rawSeconds));
      const includeRead = args?.include_read !== false;
      const limit = Number.isInteger(args?.limit) ? Math.min(20, Math.max(1, args.limit)) : 4;

      const resolved = await core.resolveRecipient(targetRef, callerId, { signal: exec?.signal });
      const sessionId = resolved?.sessionId ?? resolved?.target?.sessionId ?? targetRef;
      const title = resolved?.title ?? resolved?.target?.title ?? '';

      const startedAt = Date.now();
      const deadlineAt = startedAt + Math.round(waitSeconds * 1000);
      let running = typeof core.isRunning === 'function' ? await core.isRunning(sessionId) : false;

      while (running !== false && Date.now() < deadlineAt && !exec?.signal?.aborted) {
        await sleep(POLL_INTERVAL_MS, exec?.signal);
        if (exec?.signal?.aborted) break;
        running = typeof core.isRunning === 'function' ? await core.isRunning(sessionId) : false;
      }

      const waitedMs = Date.now() - startedAt;
      let transcriptText = '';
      const readTool = getReadTool();
      if (includeRead && readTool) {
        try {
          const readVal = await readTool.execute({ session: sessionId, limit }, exec);
          const blocks = typeof readTool.output?.render === 'function'
            ? readTool.output.render({ session: sessionId, limit }, readVal)
            : [];
          transcriptText = blocks.map((b) => b?.text ?? '').filter(Boolean).join('\n');
        } catch (error) {
          transcriptText = `(mps_read follow-up failed: ${error instanceof Error ? error.message : String(error)})`;
        }
      }

      return {
        ok: true,
        sessionId,
        title,
        idle: running === false,
        running,
        waitedMs,
        transcriptText,
      };
    },
  };
}

/**
 * Build a live MCP tool catalog backed by `core` and optional `hostCtx`.
 *
 * @param {object} options
 * @param {object} options.core - active `ChiefCore` instance.
 * @param {object} [options.hostCtx] - Host Cordis context (for `agentPresets` and sibling `mps_*` tools).
 * @returns {object} catalog with `list(tier, settings)` and `call(...)`.
 */
export function createMcpToolCatalog({ core, hostCtx } = {}) {
  const byName = new Map();

  const collectorCtx = {
    tools: {
      register(definition) {
        if (definition && typeof definition.name === 'string') {
          const { inputSchema, nullableKeys } = toMcpInputSchema(definition.parameters);
          byName.set(definition.name, { definition, inputSchema, nullableKeys });
        }
        return () => {};
      },
    },
    get(serviceName, required) {
      return typeof hostCtx?.get === 'function' ? hostCtx.get(serviceName, required) : undefined;
    },
    logger: hostCtx?.logger ?? { info() {}, warn() {} },
  };

  registerTools(collectorCtx, core);

  const waitTool = buildWaitIdleTool(core, () => byName.get('mps_read')?.definition);
  collectorCtx.tools.register(waitTool);

  const syncSiblingTools = () => {
    const hostTools = hostCtx?.tools;
    if (!hostTools) return;
    const snap = toolDefinitions(hostTools);
    if (!Array.isArray(snap.entries)) return;
    for (const entry of snap.entries) {
      if (
        typeof entry?.name === 'string'
        && entry.name.startsWith('mps_')
        && !byName.has(entry.name)
        && typeof entry.execute === 'function'
      ) {
        const { inputSchema, nullableKeys } = toMcpInputSchema(entry.parameters);
        byName.set(entry.name, { definition: entry, inputSchema, nullableKeys });
      }
    }
  };

  const isAllowedForTier = (name, tier, settings) => {
    if (tier === 'local') return true;
    if (tier === 'remote') {
      const allow = Array.isArray(settings?.remoteAllowedTools) ? settings.remoteAllowedTools : [];
      return allow.includes(name);
    }
    return false;
  };

  const buildVirtualExec = (tier, settings, signal, cwd) => {
    const identity = tier === 'local' ? settings.localCaller : settings.remoteCaller;
    const sessionId = identity.sessionId;
    const title = identity.title;
    return {
      signal,
      agent: {
        id: sessionId,
        externalMcp: true,
        session: {
          id: sessionId,
          header: {
            cwd: cwd || process.cwd(),
            agentPreset: 'standard',
          },
          snapshotEvents: () => [{ type: 'session/title', data: { title } }],
        },
      },
    };
  };

  return {
    list(tier, settings) {
      syncSiblingTools();
      const tools = [];
      for (const [name, item] of byName.entries()) {
        if (!isAllowedForTier(name, tier, settings)) continue;
        tools.push({
          name,
          description: item.definition.description ?? '',
          inputSchema: item.inputSchema,
        });
      }
      return tools;
    },

    async call({ name, args, tier, settings, signal, cwd }) {
      syncSiblingTools();
      const item = byName.get(name);
      if (!item || !isAllowedForTier(name, tier, settings)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Tool "${String(name)}" is not available for tier "${String(tier)}".` }],
        };
      }

      if (
        tier === 'remote'
        && (name === 'mps_send' || name === 'mps_wait_idle')
        && Array.isArray(settings?.remoteAllowedTargets)
        && settings.remoteAllowedTargets.length > 0
      ) {
        const requestedTarget = typeof args?.to === 'string' && args.to.trim() !== '' ? args.to.trim() : 'leader';
        const allowed = settings.remoteAllowedTargets;
        if (!allowed.includes('*') && !allowed.includes(requestedTarget)) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `E_MCP_TARGET_FORBIDDEN: remote tier may only address [${allowed.join(', ')}], got "${requestedTarget}".`,
            }],
          };
        }
      }

      const coerced = coerceMcpArgs(name, args, item.nullableKeys);
      const exec = buildVirtualExec(tier, settings, signal, cwd);
      try {
        const value = await item.definition.execute(coerced, exec);
        let blocks = [];
        if (typeof item.definition.output?.render === 'function') {
          try {
            blocks = item.definition.output.render(coerced, value) ?? [];
          } catch {
            blocks = [];
          }
        }
        const textBlocks = Array.isArray(blocks)
          ? blocks
            .filter((b) => b && typeof b.text === 'string')
            .map((b) => ({ type: 'text', text: b.text }))
          : [];
        if (textBlocks.length === 0) {
          textBlocks.push({ type: 'text', text: JSON.stringify(value, null, 2) });
        }
        return {
          isError: value?.ok === false,
          content: textBlocks,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: 'text', text: `Error executing ${name}: ${message}` }],
        };
      }
    },
  };
}
