/**
 * `dsh-zhou/mcp-host` — root plugin entry for the MCP Streamable HTTP bridge.
 *
 * Disabled by default; activated when `<DSH_HOME>/dsh-zhou/mcp.json` sets
 * `"enabled": true` and provides `localToken` and/or `remoteToken`.
 *
 * @module dsh-zhou/mcp-host
 */

export { apply, DEFAULT_CONFIG, inject, name } from './lib/mcp-bridge/index.js';
