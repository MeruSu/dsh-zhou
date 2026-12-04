/**
 * Entry point for the chief coordination tools, shipped inside dsh-zhou.
 *
 * The chief preset gets list_session / chief_send / chief_read / chief_spawn /
 * chief_find; every other preset gets send_leader. Implementation lives in
 * ./lib/chief/ and is adapted from dsh-session-bus 1.0.0 (MIT, donyue7);
 * see chief-NOTICE.md for the attribution.
 *
 * @module dsh-zhou/chief
 */
export { name, inject, apply, DEFAULT_CONFIG } from './lib/chief/index.js';
