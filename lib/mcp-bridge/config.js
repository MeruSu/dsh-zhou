/**
 * Configuration and two-tier authentication for `dsh-zhou/mcp-host`.
 *
 * Like `lib/chief/mail.js`, this module ships **no active port, no domain and no
 * token**. Everything lives outside the repository, resolved in three layers:
 *
 *   1. explicit plugin row `config` (highest priority for non-empty fields)
 *   2. `<DSH_HOME>/dsh-zhou/mcp.json` — where local and remote secrets belong
 *   3. `MERU_MCP_*` environment variables
 *
 * Two token tiers share one Streamable HTTP endpoint:
 *   - `local`  (`localToken`)  : full `mps_*` surface for co-located orchestrators
 *                                (such as Antigravity on `127.0.0.1`).
 *   - `remote` (`remoteToken`) : restricted tool & target surface for public
 *                                gateways (such as Cloudflare Worker + Tunnel
 *                                serving mobile Gemini or ChatGPT).
 *
 * Every virtual caller `sessionId` is validated against `/^session-[a-zA-Z0-9_-]+$/`
 * so `session_projcache` and message archives never see an unsafe path segment.
 *
 * @module dsh-zhou/mcp-bridge/config
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Strict ASCII sessionId rule required by DSH projection caches. */
export const SAFE_SESSION_ID_RE = /^session-[a-zA-Z0-9_-]+$/;

/** Relative path under `<DSH_HOME>` so `backup-exclusions.js` never retypes it. */
export const MCP_CONFIG_RELATIVE = 'dsh-zhou/mcp.json';

/** Safe default tool allowlist for the `remote` (mobile / Cloudflare) tier. */
export const DEFAULT_REMOTE_TOOLS = Object.freeze([
  'mps_list',
  'mps_read',
  'mps_find',
  'mps_task',
  'mps_info',
  'mps_now',
  'mps_send',
  'mps_wait_idle',
  'mps_pos_list',
  'mps_tool_list',
  'mps_tool_stats',
]);

/** Shipped defaults: disabled and unauthenticated until `mcp.json` opts in. */
export const MCP_DEFAULTS = Object.freeze({
  enabled: false,
  host: '127.0.0.1',
  port: 18970,
  path: '/mcp',
  localToken: '',
  remoteToken: '',
  localCaller: Object.freeze({
    sessionId: 'session-antigravity-chief',
    title: 'Antigravity Chief',
  }),
  remoteCaller: Object.freeze({
    sessionId: 'session-remote-mobile',
    title: 'Mobile Remote',
  }),
  remoteAllowedTools: DEFAULT_REMOTE_TOOLS,
  remoteAllowedTargets: Object.freeze([]),
});

/** Resolve `<DSH_HOME>` consistently with `lib/chief/tools.js`. */
export function resolveDshHome(home) {
  const explicit = trimmed(home);
  if (explicit !== '') return explicit;
  const envHome = trimmed(process.env.DSH_HOME);
  if (envHome !== '') return envHome;
  return join(homedir(), '.dsh');
}

/** Where the operator-editable configuration file lives. */
export function mcpConfigPath(home) {
  return join(resolveDshHome(home), 'dsh-zhou', 'mcp.json');
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizePath(value, fallback) {
  const raw = trimmed(value);
  if (raw === '') return fallback;
  const prefixed = raw.startsWith('/') ? raw : `/${raw}`;
  const stripped = prefixed.length > 1 ? prefixed.replace(/\/+$/, '') : prefixed;
  return stripped;
}

function normalizePort(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (Number.isInteger(num) && num >= 0 && num <= 65535) return num;
  return fallback;
}

function normalizeBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return fallback;
}

function normalizeCaller(raw, fallback) {
  const input = raw !== null && typeof raw === 'object' ? raw : {};
  const candidateId = trimmed(input.sessionId);
  const sessionId = SAFE_SESSION_ID_RE.test(candidateId) ? candidateId : fallback.sessionId;
  const title = trimmed(input.title) || fallback.title;
  return { sessionId, title };
}

function normalizeStringList(raw, fallback) {
  if (!Array.isArray(raw)) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const entry = trimmed(item);
    if (entry !== '' && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

/**
 * Merge one partial configuration layer onto a complete fallback object.
 * Empty strings and omitted keys mean "inherit from the lower layer".
 */
export function normalizeMcpConfig(raw, fallback = MCP_DEFAULTS) {
  const input = raw !== null && typeof raw === 'object' ? raw : {};
  return {
    enabled: normalizeBoolean(input.enabled, fallback.enabled),
    host: trimmed(input.host) || fallback.host,
    port: normalizePort(input.port, fallback.port),
    path: normalizePath(input.path, fallback.path),
    localToken: trimmed(input.localToken) || fallback.localToken,
    remoteToken: trimmed(input.remoteToken) || fallback.remoteToken,
    localCaller: normalizeCaller(input.localCaller, fallback.localCaller),
    remoteCaller: normalizeCaller(input.remoteCaller, fallback.remoteCaller),
    remoteAllowedTools: Array.isArray(input.remoteAllowedTools)
      ? normalizeStringList(input.remoteAllowedTools, fallback.remoteAllowedTools)
      : [...fallback.remoteAllowedTools],
    remoteAllowedTargets: Array.isArray(input.remoteAllowedTargets)
      ? normalizeStringList(input.remoteAllowedTargets, fallback.remoteAllowedTargets)
      : [...fallback.remoteAllowedTargets],
  };
}

async function readConfigFile(home) {
  try {
    const text = await readFile(mcpConfigPath(home), 'utf8');
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function envMcp(env) {
  return {
    enabled: env.MERU_MCP_ENABLED,
    host: typeof env.MERU_MCP_HOST === 'string' ? env.MERU_MCP_HOST : '',
    port: env.MERU_MCP_PORT,
    path: typeof env.MERU_MCP_PATH === 'string' ? env.MERU_MCP_PATH : '',
    localToken: typeof env.MERU_MCP_LOCAL_TOKEN === 'string' ? env.MERU_MCP_LOCAL_TOKEN : '',
    remoteToken: typeof env.MERU_MCP_REMOTE_TOKEN === 'string' ? env.MERU_MCP_REMOTE_TOKEN : '',
  };
}

/**
 * Resolve live MCP bridge settings across `env` -> `mcp.json` -> plugin `config`.
 *
 * @param {object} [options]
 * @param {string} [options.home] - `<DSH_HOME>`.
 * @param {object} [options.config] - plugin row config override.
 * @param {NodeJS.ProcessEnv} [options.env] - environment map.
 * @returns {Promise<object>}
 */
export async function readMcpConfig(options = {}) {
  const home = resolveDshHome(options.home);
  const env = options.env ?? process.env;
  const file = await readConfigFile(home);
  const row = options.config !== null && typeof options.config === 'object' ? options.config : {};

  let merged = normalizeMcpConfig(MCP_DEFAULTS, MCP_DEFAULTS);
  merged = normalizeMcpConfig(envMcp(env), merged);
  merged = normalizeMcpConfig(file, merged);
  merged = normalizeMcpConfig(row, merged);
  return { ...merged, home };
}

/** True only when explicitly enabled AND at least one non-empty token exists. */
export function mcpConfigured(settings) {
  if (settings?.enabled !== true) return false;
  return trimmed(settings.localToken) !== '' || trimmed(settings.remoteToken) !== '';
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest();
}

function safeTokenMatch(presented, expected) {
  const a = trimmed(presented);
  const b = trimmed(expected);
  if (a === '' || b === '') return false;
  return timingSafeEqual(sha256(a), sha256(b));
}

/**
 * Extract a bearer or query token from an incoming Node `IncomingMessage`.
 * Supports `Authorization: Bearer <token>`, `X-MCP-Token: <token>`, and `?token=<token>`.
 */
export function extractRequestToken(req) {
  const auth = req?.headers?.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim() !== '') return match[1].trim();
  }
  const headerToken = req?.headers?.['x-mcp-token'];
  if (typeof headerToken === 'string' && headerToken.trim() !== '') {
    return headerToken.trim();
  }
  try {
    const url = new URL(req?.url ?? '/', 'http://localhost');
    const queryToken = url.searchParams.get('token');
    if (typeof queryToken === 'string' && queryToken.trim() !== '') {
      return queryToken.trim();
    }
  } catch {
    /* malformed request URL: treat as unauthenticated */
  }
  return '';
}

/**
 * Authenticate a presented token and return its tier (`'local'` | `'remote'` | `null`).
 */
export function authenticateToken(presented, settings) {
  if (!mcpConfigured(settings)) return null;
  const localMatch = safeTokenMatch(presented, settings.localToken);
  const remoteMatch = safeTokenMatch(presented, settings.remoteToken);
  if (localMatch) return 'local';
  if (remoteMatch) return 'remote';
  return null;
}

/** Scrub configured tokens out of any log or error text. */
export function redactSecrets(text, settings) {
  let out = typeof text === 'string' ? text : String(text);
  for (const secret of [settings?.localToken, settings?.remoteToken]) {
    const clean = trimmed(secret);
    if (clean !== '') out = out.split(clean).join('<token>');
  }
  return out;
}
