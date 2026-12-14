/**
 * Model-facing tools of the chief core.
 *
 * Coordination tools (`mps_*`). Each tool's gate decides who sees it: a few
 * reach every Session, the rest only the six leader presets:
 *   - `mps_list`     discover Sessions that can be reached
 *   - `mps_send`     deliver a message into one inbox, waking it; without `to`,
 *                    report to your own leader (falling back to the main brain)
 *   - `mps_read`     read the recent transcript of one (collect an answer)
 *   - `mps_new`      create a new Session (blank, or a fork) and inject its first message
 *   - `mps_find`     find the Session whose transcript answers a question
 *   - `mps_expand`   expand a compressed range of a Session's transcript
 *
 * Management tools:
 *   - `mps_set_info`    edit a roster row: leader and description
 *
 * The tool bodies are unchanged from dsh-session-core 1.0.0; only the names and
 * the registration visibility differ. See NOTICE.md for the MIT attribution.
 *
 * @module dsh-zhou/chief/tools
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { defineTool } from './toolkit.js';
import { EMOJI_CARRY, EMOJI_MAX_COUNT, EMOJI_ON_SCREEN, expandRequests, notifyEmoji, resolveEmoji } from './emoji.js';
import { MAIL_LIMIT_MAX, mailList, mailRead, readMailConfig } from './mail.js';
import { clockReadings, localOffsetMinutes } from './clock.js';
import { applyPreset } from './preset-apply.js';
import { applySubagentRemoval, planSubagentRemoval, resolveBackupRoot } from './subagent-removal.js';
import { removalCost } from './purge.js';
import { addPending, isPending, pendingPath, readPending, removePending } from './temp-pending.js';
import { projectFields } from './machine-fields.js';
import { lastSelectedPreset } from './preset-read.js';
import { WATCHED_TOOLS, describeRuntime, runtimeLine, visibleToolNames } from './runtime-info.js';
import { describePending, installDriftLine } from './pending.js';
import {
  MEMO_LIMITS,
  byteLength,
  memoPath,
  parseMemo,
  readMemoFile,
  validateMemo,
  writeMemoFile,
} from './memo.js';

/**
 * Reading the install drift means gunzipping the newest tarball, which is fine
 * once but wasteful on every `mps_list`. A minute-old answer is still true: an
 * install cannot change under a running Host, only a repack can.
 */
const PENDING_TTL_MS = 60_000;
let pendingCache = { at: 0, value: undefined };
function cachedPending() {
  const now = Date.now();
  if (now - pendingCache.at < PENDING_TTL_MS) return pendingCache.value;
  let value;
  try {
    value = describePending();
  } catch {
    value = undefined;
  }
  pendingCache = { at: now, value };
  return value;
}
import { openSession, expandEvents, handoverSession } from './handoff.js';

/** How long a sender identity is cached per Session before it is read again. */
const SENDER_CACHE_MS = 60000;

/** `<DSH_HOME>`, the same way core.js resolves it. */
const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');

/**
 * Where byte-level backups land, and whether we can work it out at all.
 *
 * `$DSH_MERU_BACKUP_ROOT` wins outright, then `<DSH_HOME>/dsh-zhou/backup`.
 * There is no third tier: the historical `%USERPROFILE%\...\cangku\backup` is
 * where old releases put backups, not where this one may put a new one, and
 * `cwd` is nobody's home. When neither setting exists the caller must refuse
 * to delete rather than guess.
 */
const backupRootResult = () => resolveBackupRoot();

/**
 * The 15 model-facing tools this module registers, in registration order.
 *
 * Single source for `mps_info`'s `has` map: the schema and the execute value are
 * both generated from this list, so a tool that is added or removed here can
 * never leave `has` disagreeing with what is actually registered.
 */
const TOOL_NAMES = Object.freeze([...WATCHED_TOOLS]);

/**
 * One readable line for `mps_info`'s `pending` block, or '' when it is null.
 *
 * @param {object | null | undefined} pending - the describePending() result.
 * @returns {string} a leading-newline line, or '' when nothing to say.
 */
function pendingLine(pending) {
  if (pending === null || pending === undefined) return '';
  if (pending.ok === false) return `\npending: unavailable — ${pending.reason ?? 'unknown reason'}`;
  const repo = pending.repoVersion === null || pending.repoVersion === undefined ? '?' : pending.repoVersion;
  const installed = pending.installedVersion === null || pending.installedVersion === undefined ? '?' : pending.installedVersion;
  const marks = [`repo ${repo}`, `installed ${installed}`];
  if (pending.versionMismatch) marks.push(`⚠ pack ${pending.repoVersionFromTgz ?? '?'} ≠ source ${repo} (stale tarball)`);
  if (pending.inSync) {
    marks.push('in sync');
  } else {
    if (pending.onlyInRepo?.length) marks.push(`onlyInRepo: ${pending.onlyInRepo.join(', ')}`);
    if (pending.onlyInstalled?.length) marks.push(`onlyInstalled: ${pending.onlyInstalled.join(', ')}`);
  }
  return `\npending: ${marks.join(' · ')}`;
}

/**
 * Register the mps-tools tools on the plugin context.
 * @param {object} ctx - plugin context carrying `tools`.
 * @param {import('./core.js').ChiefCore} core - the core core.
 * @param {object} [options]
 * @param {() => object | undefined} [options.pendingSource] - where the install
 *   drift comes from; defaults to a cached `describePending()`. A seam for
 *   tests, which must not depend on whatever this machine happens to have
 *   installed.
 * @returns {void}
 */
export function registerTools(ctx, core, options = {}) {
  const pendingSource = typeof options.pendingSource === 'function' ? options.pendingSource : cachedPending;
  const cache = new Map();

  /** Describe the Session that is calling a tool. */
  /**
   * Drop keys whose value is `undefined`.
   *
   * 0.3.0-rc.2 refuses a tool result carrying an explicit `undefined`
   * (`value is not lossless JSON`), and `JSON.stringify` hides the problem from
   * every test written against the object. Rows built from optional facts are
   * the usual place it appears, so they are compacted here, at the source.
   */
  const defined = (row) => {
    const out = {};
    for (const [key, value] of Object.entries(row)) if (value !== undefined) out[key] = value;
    return out;
  };

  const senderOf = (exec) => {
    const agent = exec.agent;
    const session = agent?.session;
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : undefined;
    if (id === undefined) return defined({ cwd });
    const cached = cache.get(id);
    if (cached !== undefined && Date.now() - cached.at < SENDER_CACHE_MS) {
      return defined({ id, title: cached.title, cwd, preset: cached.preset });
    }
    const found = scanSessionIdentity(session);
    cache.set(id, { ...found, at: Date.now() });
    if (cache.size > 256) cache.delete(cache.keys().next().value);
    return defined({ id, title: found.title, cwd, preset: found.preset });
  };

  /** Bound one tool call by the configured delivery budget. */
  const deadline = (exec) => withDeadline(exec.signal, core.config.deliveryTimeoutMs);

  /**
   * Is this Session running a turn right now?
   *
   * The roster row carries a `busy` snapshot taken at the last refresh, so a
   * Session that finished a turn minutes ago can still read busy there — every
   * refusal built on it (preset switch, subagent removal) was wrong. Ask the
   * live Agent through the core; fall back to the row only for a core old enough
   * to have no such method (tests build stubs like that).
   *
   * 0.5.0: three-state. `null` means the Host did not answer within the
   * deadline — it is NOT "idle". A caller that only warns may test `=== true`;
   * every caller that would destroy or rewrite something must test `!== false`,
   * so "unknown" reads as "busy".
   * @param {{sessionId: string, busy?: boolean}} row - the roster row.
   * @returns {Promise<boolean|null>} true running, false idle, null unanswered.
   */
  const isRunningNow = async (row) => (typeof core.isRunning === 'function'
    ? await core.isRunning(row.sessionId, row)
    : row.busy === true);

  /**
   * Read the preset a Session is actually composed with.
   *
   * `header.agentPreset` only records the preset a Session was *created* with:
   * a forced switch appends an `agent-preset/selected` event and never rewrites
   * the header, so gating on the header alone hides the leader tools from a
   * Session that is in fact running as a leader preset. Prefer the live composed preset,
   * then the last selected event, then the header.
   */
  const presetOf = (activation) => {
    const agent = activation?.agent;
    try {
      const presets = ctx.get('agentPresets', false);
      if (presets !== undefined && typeof presets?.composedPreset === 'function') {
        const composed = presets.composedPreset(agent?.ctx);
        if (typeof composed === 'string' && composed !== '') return composed;
        if (typeof composed?.id === 'string' && composed.id !== '') return composed.id;
      }
    } catch {
      /* fall through to the event scan */
    }
    try {
      const selected = lastSelectedPreset(agent?.session?.snapshotEvents?.());
      if (selected !== '') return selected;
    } catch {
      /* fall through to the header */
    }
    const header = agent?.session?.header?.agentPreset;
    return typeof header === 'string' ? header : '';
  };

  /**
   * Agent preset gate for the mps_* coordination tools.
   *
   * 3.34.7: the six 六官 presets (`wisteria` / `mutabilis` / `orchid` /
   * `hydrangea` / `begonia` / `prunus`) left this bundle, so no shipped preset
   * carries a role any more - roles are positions (`lib/position/**`), which are
   * data, not presets. The list is kept only as the shape of the gate.
   */
  // 六官预设已在 3.34.7 从本包移除，预设不再承担角色：空数组表示不按预设门控。
  const COORDINATOR_PRESETS = [];
  const coordinatorOnly = (activation) =>
    COORDINATOR_PRESETS.length === 0 || COORDINATOR_PRESETS.includes(presetOf(activation));


  // The machine-fields module keys its table by the tool names the caller sees,
  // so these MUST be the `mps_` names. They used to be built from fragments
  // (`['set','preset'].join('_')`), which kept producing the old names after the
  // rename and made both renders throw `unknown tool "set_preset"` on the real
  // path while the unit test still passed (it called `projectFields` directly).
  const MACHINE_FIELD_KEYS = Object.freeze({
    preset: 'mps_set_preset',
    remove: 'mps_remove',
  });
  const fieldsOf = (tool, value) => projectFields(MACHINE_FIELD_KEYS[tool], value);


  /**
   * Who may re-point reporting lines (`mps_set_info`).
   *
   * A workspace head has to be able to name the leader of the sessions it owns:
   * a Session that can send another one a task must also be able to make that
   * session answer to it instead of routing every re-parenting request upward.
   *
   * 3.0.0: `chief` and `maid` were the original two entries. 3.34.7: the six
   * 六官 presets left the bundle, so no preset is a leader any more — an empty
   * list means the gate does not fire at all, and the tools are open to every
   * Session, with the target-side guardrails doing the work.
   */
  const LEADER_MANAGER_PRESETS = [];
  const leaderManagerOnly = (activation) =>
    LEADER_MANAGER_PRESETS.length === 0 || LEADER_MANAGER_PRESETS.includes(presetOf(activation));
  /**
   * The same rule, asked from inside a handler.
   *
   * 2026-12-02: `mps_set_info`, `mps_set_preset` and `mps_remove` each carried
   * their own `preset !== 'chief' && preset !== 'maid'` check next to the
   * `when:` gate. Fixing only the gate left the tools advertised and then
   * refused at execute time (`E_SETINFO_CALLER_NOT_ALLOWED`), which is worse
   * than not advertising them at all - one rule, one place.
   */
  const leaderManager = (exec) =>
  LEADER_MANAGER_PRESETS.length === 0 || LEADER_MANAGER_PRESETS.includes(callerPresetOf(exec));

  /** The `tools` service, when this Host exposes one. */
  const toolsService = () => {
    try {
      return ctx.get('tools', false) ?? ctx.tools;
    } catch {
      return undefined;
    }
  };

  /**
   * The step's own admission, whichever field this kernel hands the tool body.
   *
   * `ToolExecutionInput` calls it `toolStep` from 0.3.0-rc.2 on; older kernels
   * called it `toolSet`. Both names are read, new first, so `mps_info` keeps
   * reporting the exact step instead of silently falling back to the registered
   * view on one side of the upgrade.
   */
  const stepAdmission = (exec) => exec?.toolStep ?? exec?.toolSet;

  /**
   * Facts about the process answering right now.
   *
   * `toolSet` is the step's own admission, so `has` and `toolsCount` come from
   * the same call that built the model-facing schema — a gate and its report can
   * never disagree.
   */
  const runtimeFacts = (exec) => describeRuntime({
    tools: toolsService(),
    agent: exec?.agent,
    toolSet: stepAdmission(exec),
    cwd: typeof exec?.agent?.session?.header?.cwd === 'string' ? exec.agent.session.header.cwd : '',
    preset: presetOf({ agent: exec?.agent }),
  });

  /**
   * Per-tool visibility for every registered tool, taken from the same step
   * admission `runtimeFacts` uses so `mps_info.has` and `toolsCount` agree.
   */
  const hasMap = (exec) => {
    const visible = visibleToolNames({
      tools: toolsService(),
      agent: exec?.agent,
      toolSet: stepAdmission(exec),
    });
    const has = {};
    for (const name of TOOL_NAMES) has[name] = visible.names.includes(name);
    return has;
  };

  /**
   * Branch gate: `mps_expand` only makes sense inside a Session that inherited a
   * parent's history.
   *
   * A branch is the only Session that can hit an `[evt a–b]` pointer in its own
   * transcript, so every other Session sees no `mps_expand` at all (1.2.7). The
   * check is synchronous because the tool layer evaluates `when` once per model
   * step: it reads the roster row this plugin already keeps in memory
   * (`forkedFrom`, written by both fork paths) and falls back to the in-process
   * set of Sessions this Host itself forked with cards.
   */
  const branchOnly = (activation) => {
    const id = activation?.agent?.id;
    if (typeof id !== 'string' || id === '') return false;
    return typeof core.isBranchSession === 'function' && core.isBranchSession(id) === true;
  };

  /**
   * The hierarchy row shape shared by `mps_list` and its alias.
   */
  const LIST_ROW_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', description: 'The Session title; pass it as `to` in mps_send.' },
      sessionId: { type: 'string' },
      preset: { type: 'string', description: 'Agent preset the Session is composed with.' },
      leader: { type: 'string', description: 'The Session that created this one (createdBy, else the branch parent). An empty string means the row is a tree root: nobody sits above it. Every Session belongs to exactly one tree — there is no "outside the tree" any more (2.4.0). Never the configured mainBrainId by default.' },
      domain: { type: 'string' },
      description: { type: 'string' },
      busy: { type: 'boolean', description: 'True when the Session is running a turn right now. `false` means "not known to be busy": combined with busyStale:true it means the Host did not answer in time (0.5.0).' },
      busyStale: { type: 'boolean', description: 'True when the Host did not answer the busy question for this row within 1.5 s, so `busy: false` here is "unknown", not "idle" (0.5.0).' },
      cwd: { type: 'string' },
      lastActivityAt: { type: 'string' },
      subordinates: { type: 'array', items: { type: 'string' }, description: 'Names of rows whose derived leader is this Session.' },
      subs: {
        type: 'object',
        additionalProperties: false,
        description: 'How many Sessions sit directly under this one, counted over the WHOLE roster (subagents included) and independent of what the caller can see.',
        properties: {
          total: { type: 'integer', description: 'Rows whose derived leader is this Session.' },
          busy: { type: 'integer', description: 'How many of those are running a turn right now.' },
          unknown: { type: 'integer', description: 'How many of those the Host did not answer for in time (0.5.0).' },
        },
        required: ['total', 'busy', 'unknown'],
      },
      parent: { type: 'string', description: 'Blood parent (the conversation that spawned this Session). Empty for a top-level Session. This is NOT `leader`: leader stays the derived superior.' },
      origin: { type: 'string', description: 'session, or subagent for a Session spawned by another one.' },
    },
    // 1.3.4: the row carried nineteen keys; the model only ever used these
    // fourteen. level, state, targetable, lastInvokedAt and addedAt stay inside
    // the core (mps_memo and mps_set_info still report `level` on request).
    required: ['name', 'sessionId', 'preset', 'leader', 'domain', 'description', 'busy', 'busyStale', 'cwd', 'lastActivityAt', 'subordinates', 'subs', 'parent', 'origin'],
  };

  const LIST_OUTPUT = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        total: { type: 'integer', description: 'Rows in the whole roster.' },
        shown: { type: 'integer', description: 'Rows returned by this filter.' },
        note: { type: 'string' },
        runtime: { type: 'string', description: 'One line naming the Host process that answered: pid, start time, preset, this package version, tool count.' },
        installDrift: { type: 'string', description: 'Empty normally; set to a one-line warning when the installed package is behind the working copy the Host process would pick up after a restart.' },
        full: { type: 'boolean', description: 'Set when the caller asked for the multi-line block layout.' },
        activityScope: { type: 'string', description: 'Which rows had their busy state resolved: "all" (the whole roster, 0.5.0). Busy is answered for every row, not just the page, so subs.busy stays whole-roster.' },
        busyUnknown: { type: 'integer', description: 'Rows whose busy question the Host did not answer within 1.5 s. Their `busy` is false but not a fact (0.5.0).' },
        entries: { type: 'array', description: 'Hierarchy rows, active first and newest invocation first.', items: LIST_ROW_SCHEMA },
      },
      required: ['total', 'shown', 'entries', 'note', 'activityScope', 'busyUnknown'],
    },
  };

  /** The fourteen keys a `mps_list` row publishes, in schema order. */
  const LIST_ROW_KEYS = Object.freeze([
    'name', 'sessionId', 'preset', 'leader', 'domain', 'description',
    'busy', 'busyStale', 'cwd', 'lastActivityAt', 'subordinates', 'subs', 'parent', 'origin',
  ]);

  /**
   * Trim a core row down to the published shape. The core computes more than
   * this (level, state, targetable, lastInvokedAt, addedAt) and the output schema
   * is `additionalProperties: false`, so the projection is what keeps the two
   * honest: a field added in the core never leaks into the tool reply by accident.
   */
  const projectListRow = (row) => {
    const out = {};
    for (const key of LIST_ROW_KEYS) out[key] = row[key];
    return out;
  };

  const listSessionOf = async (args, viewer) => {
    const listed = await core.listSessions({
      includeArchived: args.include_archived === true,
      includeSubagents: args.include_subagents === true,
      workspace: args.workspace,
      preset: args.preset,
      limit: args.limit,
      viewer,
    });
    return { ...listed, entries: listed.entries.map(projectListRow) };
  };

  const LIST_PARAMETERS = {
    type: 'object',
    additionalProperties: false,
    properties: {
      workspace: { type: 'string', description: 'Optional filter: only rows whose cwd contains this text (case-insensitive).' },
      preset: { type: 'string', description: 'Optional filter: only rows running exactly this preset id.' },
      limit: { type: 'integer', description: 'Maximum rows returned, newest activity first. Defaults to 50; the reply always reports the total.' },
      include_archived: { type: 'boolean', description: 'Include archived rows too. These stay on record for audit but are not addressable. Defaults to false.' },
      include_subagents: { type: 'boolean', description: 'Include subagent rows, indented under the conversation that spawned them. Defaults to FALSE: a subagent is not a conversation the user can open, so it is left out unless you ask for it. Pass true to list the top-level Sessions and their subagents.' },
      full: { type: 'boolean', description: 'Print each Session as its own small multi-line block instead of one long line, so a long cwd or description is not clipped. Defaults to false (one row per line).' },
    },
  };

  ctx.tools.register(defineTool({
    name: 'mps_list',
    description:
      'This is the tool for seeing every Session the user can open: all workspace Sessions (not archived, with a working directory), as a hierarchy, available to every preset. Each row carries name, sessionId, preset, leader, domain, description, busy, cwd, lastActivityAt, subordinates, subs, parent and origin. Subagent rows are left out by default (a subagent is not a conversation the user can open, so it is noise in the list) and internal probe Sessions are excluded; pass include_subagents:true to add them, indented under the conversation that spawned them with `parent` set to that conversation. Visibility: a caller sees its own subtree and every Session above it - its own row plus everyone with a smaller level. The level is `rootLevel` (`<DSH_HOME>/storages/session-layout.json`, then the preset config, then 3; 0-9) plus the number of authors above the Session: the tree comes from who created whom, never from a preset name, and there is no management tier that sees everything. A Session whose own row is not in the table sees only its own subtree (fail-closed). `subs` is a whole-roster count - how many Sessions sit directly under a row, subagents included and independent of what you can see - plus how many of those are running. `leader` is the derived superior (who created whom), never the blood parent and never the configured mainBrainId; an empty leader means the row is a tree root. A row name, or a unique substring of it, works as `to` in mps_send. Filter with workspace / preset, page with limit (default 50, and the reply always reports the total). Your own row, including your level, is `mps_memo`.',
    parameters: LIST_PARAMETERS,
    output: {
      ...LIST_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: renderList(value) }],
    },
    async execute(args, exec) {
      const sender = senderOf(exec);
      const value = await listSessionOf(args, {
        sessionId: sender.id,
      });
      // The footer names the process that answered: a listing is how a caller
      // discovers "the Host I am talking to never loaded the new tools". The
      // install-drift line is the same idea one step earlier: a listing is also
      // where a lead notices "I am editing a tree the app never picked up".
      const reply = {
        ...value,
        runtime: runtimeLine(runtimeFacts(exec)),
        installDrift: installDriftLine(pendingSource()),
      };
      if (args.full === true) reply.full = true;
      return reply;
    },
  }), { when: () => true });


  ctx.tools.register(defineTool({
    name: 'mps_info',
    description:
      'Read-only diagnosis: which Host process is answering this call, and what does it hold? Returns a flat record with hostPid, hostStartedAt (ISO 8601, local offset), uptimeSeconds, dshVersion, pluginVersion (this package as LOADED, not as installed on disk), toolsCount (tools admitted for this very step), has (whether each of these tools — mps_list / mps_info / mps_send / mps_read / mps_new / mps_find / mps_task / mps_expand / mps_set_info / mps_set_preset / mps_remove / mps_now / mps_memo — is visible to you right now), cwd and preset. Use it whenever a tool you expect is missing, or after installing a new version: a Host process loads plugin code once at startup, so an old pid means "restart the app", while the same pid with the new pluginVersion means "the new code is already live". A field that cannot be read is null, and note says which.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'Always true: the record is a successful reading.' },
          hostPid: { type: 'integer', description: 'Process id of the Host that answered.' },
          hostStartedAt: { type: 'string', description: 'Host start time, ISO 8601 with the machine\'s offset (e.g. 2026-11-28T20:30:40+08:00).' },
          uptimeSeconds: { type: 'integer', description: 'Seconds this Host process has been alive.' },
          dshVersion: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'DSH kernel version, or null when it cannot be read from this process.' },
          pluginVersion: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'dsh-zhou version whose code is running, from the loaded package.json.' },
          toolsCount: { type: 'integer', description: 'Tools this Agent was admitted with for this step.' },
          has: {
            type: 'object',
            additionalProperties: false,
            description: 'Per-tool visibility, taken from the same admission as toolsCount.',
            properties: Object.fromEntries(TOOL_NAMES.map((name) => [name, { type: 'boolean' }])),
            required: [...TOOL_NAMES],
          },
          cwd: { type: 'string', description: 'This Session\'s working directory, empty when unknown.' },
          preset: { type: 'string', description: 'The preset this Session is composed with, empty when unreadable.' },
          admission: { type: 'string', description: 'step when the kernel handed this call its step admission, registered when only the scope view was available, unavailable when the tools service was unreachable.' },
          pending: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  repo: { type: 'string', description: 'Working-copy root compared against.' },
                  repoTarball: { type: 'string', description: 'Newest tarball in the repo dist/ (relative to repo).' },
                  repoVersion: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Version in the working-copy root package.json (null when unreadable).' },
                  repoVersionFromTgz: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Version baked into the newest tarball (its own package.json); null when unreadable.' },
                  versionMismatch: { type: 'boolean', description: 'True when the root package.json and the tarball disagree — the pack is stale compared to source.' },
                  installedVersion: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Version of the installed package (null when unreadable).' },
                  onlyInRepo: { type: 'array', items: { type: 'string' }, description: 'Tools the repo tarball registers but the installed copy does not (edited, not yet installed).' },
                  onlyInstalled: { type: 'array', items: { type: 'string' }, description: 'Tools the installed copy registers but the repo tarball does not (installed newer than the tree, e.g. a rollback).' },
                  inSync: { type: 'boolean', description: 'True when the two tool sets are identical.' },
                  reason: { type: 'string', description: 'Why the comparison is unavailable, when ok is false.' },
                  ok: { type: 'boolean' },
                },
                required: ['ok'],
              },
              { type: 'null' },
            ],
            description: 'Working-copy vs installed tool diff (repo tarball vs the package the desktop app loaded). Null when it cannot be computed; reason says why.',
          },
          note: { type: 'string', description: 'What could not be read, if anything.' },
          interruptTurns: { type: 'integer', description: 'Turns this Host process really cancelled to insert a message (3.20.14). Counts up for the life of the process.' },
          boundarySkips: { type: 'integer', description: 'Deliveries that skipped the cancel because the target had started a turn and finished no step yet (3.20.14). Kept apart from `interruptTurns` so "how often do we abort a turn" stays answerable.' },
          rosterSavesSkipped: { type: 'integer', description: 'Roster saves this Host process skipped because the file on disk already held exactly the bytes it would have written (3.20.9). Counts up for the life of the process; a skip is not a failure, the content was already there.' },
          lastIdleSettle: {
            type: 'object',
            properties: {
              settledMs: { type: 'integer', description: 'How long whenIdle() took to resolve after cancel().' },
              lastTurnEndAgoMs: { oneOf: [{ type: 'integer' }, { type: 'null' }], description: 'Gap back to the last turn/end when the sample was taken; null when no turn/end was in view.' },
              sampledAt: { type: 'string', description: 'ISO time of the sample (Host clock).' },
            },
            description: 'The latest measured gap between whenIdle() resolving and the cancelled turn really ending (3.20.15). Absent until this Host process has interrupted someone once.',
          },
        },
        required: ['ok', 'hostPid', 'hostStartedAt', 'uptimeSeconds', 'dshVersion', 'pluginVersion', 'toolsCount', 'has', 'cwd', 'preset', 'admission', 'pending', 'note', 'rosterSavesSkipped', 'interruptTurns', 'boundarySkips'],
      },
      render: (_args, value) => [{ type: 'text', text: `${runtimeLine(value)}${pendingLine(value.pending)}\n${JSON.stringify(value)}` }],
    },
    async execute(_args, exec) {
      const result = describePending();
      // A null report carries its `reason`; surface the diff otherwise. Anything
      // that throws internally is treated as "unavailable", never thrown on.
      let pending = null;
      if (result !== null && result !== undefined) {
        if (result.ok === false) {
          pending = { ok: false, reason: result.reason };
        } else {
          pending = result;
        }
      }
      return {
        ...runtimeFacts(exec),
        has: hasMap(exec),
        pending,
        rosterSavesSkipped: Number.isInteger(core?.rosterSaveSkipped) ? core.rosterSaveSkipped : 0,
        interruptTurns: Number.isInteger(core?.interruptStats?.turns) ? core.interruptStats.turns : 0,
        boundarySkips: Number.isInteger(core?.interruptStats?.boundarySkipped) ? core.interruptStats.boundarySkipped : 0,
        ...(core?.lastIdleSettle === undefined ? {} : { lastIdleSettle: core.lastIdleSettle }),
      };
    },
  }), { when: () => true });

  /**
   * Create a new Session (blank, or a hand-off fork) and inject its first message.
   *
   * The heavy lifting lives in ./handoff.js: `openSession` creates or forks the
   * Session, waits for it to go live, then injects the first message as an
   * agent-message card (never a local bubble). This tool only validates the
   * arguments and relays the result onto its declared output schema.
   */
  ctx.tools.register(defineTool({
    name: 'mps_new',
    description:
      'This creates a Session: either a blank one, or a hand-off fork of an existing one. Without `from` it creates a blank Session (sessionsApi.create) in the given cwd at the given preset (default standard); with `from` it forks that Session and hands the fork a hand-off notice (source id, boundary at the last completed turn, the files it touched, the trigger) - a hand-off, never a full copy. The first message is injected only after the Session is live, always as an agent-message card, never typed as a local bubble. The new Session runs at whatever preset the Host gives it, and the fork boundary is the source last completed turn. taskId binds the Session to a requirement and doubles as the idempotency key task:<id>, so a retried call adopts the Session the first attempt created instead of leaving a second one behind. is_temp:true opens a temporary Session reaped by the existing 3-hour reclamation. To ask one thing and leave no trace, use mps_new({ message, is_temp: true }): it starts a temp Session, asks, and archives it when done. Batching rule: send to the fewest Sessions that can actually do the work, never more than three at a time, and wait for their replies before starting the next batch. Do not fan the same request out to everyone.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message: {
          type: 'string',
          description: 'The first message for the new Session. Self-contained: the new Session shares no context with you.',
        },
        from: {
          type: 'string',
          description: 'Session id or name to inherit from (fork, hand-off notice only). Omit for a blank new Session.',
        },
        sessionId: {
          type: 'string',
          description: 'Custom session id for the new Session; omit to derive one. Ignored when from is given.',
        },
        name: {
          type: 'string',
          description: 'Display name for the new Session.',
        },
        preset: {
          type: 'string',
          description: 'Agent preset for the new Session (one of the shipped presets). Defaults to "standard", this plugin\'s developer seat.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the new Session. Ignored when from is given (the fork inherits the source workspace).',
        },
        taskId: {
          type: 'string',
          description: 'Bind the new Session to this requirement. Also the idempotency key "task:<id>": a retried call adopts the Session the first attempt created.',
        },
        is_temp: {
          type: 'boolean',
          description: 'Open a temporary Session, reaped by the existing 3-hour reclamation.',
        },
      },
      required: ['message'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when the Session was created and the first message injected.' },
          code: { type: 'string', description: 'Error code when ok is false.' },
          sessionId: { type: 'string', description: 'The new Session id.' },
          path: { type: 'string', description: 'How it was created: "blank" (create) or "fork" (hand-off from a source Session).' },
          noticeInjected: { type: 'boolean', description: 'True when the hand-off notice was injected into a fork.' },
          messageInjected: { type: 'boolean', description: 'True when the first message was injected.' },
          is_temp: { type: 'boolean', description: 'True when a temporary Session was opened.' },
          warnings: { type: 'array', items: { type: 'string' }, description: 'Non-fatal notes from the open.' },
          message: { type: 'string', description: 'Error message when ok is false.' },
          note: { type: 'string', description: 'One-line human summary.' },
        },
        required: ['ok', 'sessionId', 'path', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok === false
          ? `mps_new failed (${value.code ?? 'E_NEW_FAILED'}): ${value.message ?? value.note}`
          : [
              `Opened ${value.sessionId} via ${value.path}${value.is_temp === true ? ' temp' : ''}: noticeInjected=${value.noticeInjected === true} messageInjected=${value.messageInjected === true}.`,
              value.note,
              ...(value.warnings ?? []).length === 0 ? [] : [`warnings:\n- ${(value.warnings ?? []).join('\n- ')}`],
            ].join('\n'),
      }],
    },
    async execute(args, exec) {
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      if (message === '') {
        return { ok: false, code: 'E_NEW_ARGS', sessionId: '', path: '', noticeInjected: false, messageInjected: false, warnings: [], message: 'message is required', note: '创建会话失败：缺少首条消息。' };
      }
      // A new Session belongs where its caller works, and it reports to the
      // caller: the controller's create cannot express either, so both travel
      // into openSession as explicit inputs.
      const sender = senderOf(exec);
      const callerCwd = typeof exec?.agent?.session?.header?.cwd === 'string' ? exec.agent.session.header.cwd : undefined;
      try {
        return await openSession(core, {
          message,
          from: args.from,
          sessionId: args.sessionId,
          name: args.name,
          preset: args.preset ?? 'standard',
          cwd: args.cwd,
          callerCwd,
          callerId: sender.id,
          taskId: args.taskId,
          is_temp: args.is_temp === true,
        });
      } catch (error) {
        return { ok: false, code: 'E_NEW_FAILED', sessionId: '', path: '', noticeInjected: false, messageInjected: false, warnings: [], message: String((error && error.message) || error), note: '创建会话失败。' };
      }
    },
  }), { when: () => true });

  /**
   * Move an ongoing project from one existing Session to another.
   *
   * This is not a fork: nothing is created and no ledger is copied. The source
   * Session's hand-off artifact is delivered as one card into the receiver's
   * next turn, through the same delivery path `mps_new` uses (`handoff.js`
   * `deliver`), so the receiver sees a card rather than a typed bubble.
   */
  ctx.tools.register(defineTool({
    name: 'mps_handover',
    description:
      'Hand an ongoing project over from one existing Session to another: this does NOT fork and creates no Session. The source Session\'s hand-off artifact is built from its ledger (read-only), wrapped in a 【项目移交】card, and delivered into the receiver\'s next turn — so the receiver becomes the successor and the source stays on as the archive. Use it when two Sessions already exist and B\'s work must continue in A; use `mps_new` with `from` when a new branch is wanted instead. Refuses when from equals to, when the source is running (its ledger is being written), when the receiver is a subagent Session, and when either reference does not resolve. The card is delivered as source kind `handoff-artifact`; the receiver decides when to start and does not begin automatically.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: { type: 'string', description: 'Session id or title of the source: the Session whose project moves.' },
        to: { type: 'string', description: 'Session id or title of the receiver: the Session that takes the project over.' },
        budget: { type: 'number', description: 'Token budget for the hand-off artifact. Defaults to the hand-off default (85000).' },
        dryRun: { type: 'boolean', description: 'Build the artifact and report its size without delivering anything.' },
      },
      required: ['from', 'to'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when the card was delivered (or the dry run succeeded).' },
          code: { type: 'string', description: 'Error code when ok is false.' },
          dryRun: { type: 'boolean', description: 'True when this was a dry run: the artifact was built, nothing was delivered.' },
          from: { type: 'string', description: 'Resolved source Session id.' },
          to: { type: 'string', description: 'Resolved receiver Session id.' },
          artifactBytes: { type: 'number', description: 'UTF-8 byte size of the hand-off artifact.' },
          artifactTokens: { type: 'number', description: 'Estimated token count of the artifact.' },
          truncated: { type: 'boolean', description: 'True when the artifact was elided to fit the budget.' },
          messageId: { type: 'string', description: 'Id of the delivered card message; empty on a dry run.' },
          message: { type: 'string', description: 'Error message when ok is false.' },
          note: { type: 'string', description: 'One-line human summary.' },
        },
        required: ['ok', 'from', 'to', 'artifactBytes', 'artifactTokens', 'truncated', 'messageId', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok === false
          ? `mps_handover failed (${value.code ?? 'E_HANDOVER_FAILED'}): ${value.message ?? value.note}`
          : `mps_handover${value.dryRun === true ? ' (dry run)' : ''} ${value.from} => ${value.to}: ${value.artifactBytes} bytes / ~${value.artifactTokens} tok${value.truncated === true ? ' (elided)' : ''}${value.messageId === '' ? '' : `, message ${value.messageId}`}.\n${value.note}`,
      }],
    },
    async execute(args) {
      try {
        return await handoverSession(core, {
          from: args.from,
          to: args.to,
          budget: args.budget,
          dryRun: args.dryRun === true,
        });
      } catch (error) {
        return { ok: false, code: 'E_HANDOVER_FAILED', from: String(args.from ?? ''), to: String(args.to ?? ''), artifactBytes: 0, artifactTokens: 0, truncated: false, messageId: '', message: String((error && error.message) || error), note: '移交失败。' };
      }
    },
  }));


  ctx.tools.register(defineTool({
    name: 'mps_send',
    description:
      'Push one message into another Session\'s inbox and wake it.\n\n`to` omitted → your own leader; if you have none, the main brain.\n`to: "latest"` → the Session you last exchanged messages with.\nOtherwise an exact sessionId, a unique prefix, or a unique title / cwd substring.\nAny target that resolves to yourself is refused (`self_send_disabled`).\n\nA cold target is resumed. An idle target simply starts a turn with this message.\nA busy target is waited for; if it is already 3+ messages behind, its turn is\ninterrupted at once and the batch carried — queuing presumes the target will\nread, and a backlog turns that presumption into burial\n(`deliveredAtHead` in the receipt says where the message landed, and why not).\nThe message must be self-contained: the other Session does not share your\ncontext, and its answer arrives as a new core message — or read it with `mps_read`.\n\nBatching: send to the fewest Sessions that can do the work, at most three at a\ntime, and wait for their replies before the next batch.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        to: {
          type: 'string',
          description: 'Session to reach: id, unique prefix, or unique title/cwd. Omit = your leader; "latest" = last peer. Never yourself.',
        },
        message: {
          type: 'string',
          description: 'The message. Self-contained: the goal, the relevant paths, and how to report back.',
        },
        kind: {
          type: 'string',
          enum: ['task', 'conclusion', 'correction', 'question', 'notice', 'ack'],
          description: 'What it is, for the envelope and the card. Does not change delivery.',
        },
        just_ask: {
          type: 'boolean',
          description: 'Answer a busy target without touching it: a stand-in Session (preset temp, sandbox locked to read-only) answers. Mutually exclusive with wait_seconds.',
        },
        wait_seconds: {
          type: 'integer',
          description: 'Seconds to wait for a busy target (0-60; omit = config, 0 = now). On expiry: E_TARGET_BUSY, nothing written, retryable.',
        },
        on_timeout: {
          type: 'string',
          enum: ['refuse', 'interrupt'],
          description: 'Only used when wait_seconds opens a wait: "refuse" (default) gives up with E_TARGET_BUSY and writes nothing, "interrupt" sends now and cuts the target\'s turn short. Omit = config.sendAfterWait (refuse).',
        },
        max_hops: {
          type: 'integer',
          description: "Raise this thread's hop budget to at least N (1-64).",
        },
        task_id: {
          type: 'string',
          description: 'The requirement this belongs to, e.g. "t-abc123". Inherited from the thread or your active task.',
        },
        new_thread: {
          type: 'boolean',
          description: 'Start a new conversation instead of continuing the current one.',
        },
        closing: {
          type: 'boolean',
          description: 'Close the conversation: the peer is told not to answer, and the thread stops counting as pending.',
        },
        thread: {
          type: 'string',
          description: 'Conversation id to continue, from a receipt or envelope. Omit = the core picks it.',
        },
        reply_to: {
          type: 'string',
          description: 'Message id this answers (the "msg=" value of the envelope).',
        },
        dry_run: {
          type: 'boolean',
          description: 'Preview only: who it would reach. Nothing is sent.',
        },
      },
      required: ['message'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          delivered: { type: 'boolean' },
          code: { type: 'string', description: 'Stable refusal code when `delivered` is false and no target could be resolved (leaderless_self, leaderless_no_leader).' },
          resolved: {
            type: 'object',
            additionalProperties: false,
            properties: {
              source: { type: 'string', description: 'How the recipient was chosen: leader, mainbrain or latest.' },
              via: { type: 'string', description: 'Set when a reserved word fell back to another rule, e.g. latest→leader.' },
              messageId: { type: 'string', description: 'The ledger message `latest` resolved from.' },
              at: { type: 'string' },
              from: { type: 'string' },
              to: { type: 'string' },
              direction: { type: 'string', description: 'inbound when the peer wrote to you, outbound when you wrote to it.' },
            },
            required: ['source'],
            description: 'Present when `to` was omitted, "leader" or "latest": which rule chose the recipient.',
          },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          cwd: { type: 'string' },
          kind: { type: 'string', description: 'Message kind, when one was given.' },
          task: {
            type: 'object',
            additionalProperties: false,
            properties: {
              taskId: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string' },
            },
            required: ['taskId'],
            description: 'The requirement this message was stamped with, when it belongs to one.',
          },
          waitedMs: { type: 'integer', description: 'How long this send waited for the target to finish on its own, in milliseconds. Always present; 0 when the wait window is off, the target was idle, or the wait was skipped.' },
          waitSkipped: { type: 'string', enum: ['backlog', 'sleeping'], description: 'Present only when the wait was skipped: "backlog" means the target already had `sendWaitBypassCount` unread messages, "sleeping" means the target was parked in a sleep-style tool call (`interruptOnSleep`) and the interrupt carried the batch instead of waiting.' },
          standIn: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sessionId: { type: 'string' },
              target: { type: 'string' },
            },
            required: ['sessionId', 'target'],
            description: 'Present only for a just_ask send to a busy target: the read-only Session that will answer, and the busy target it answers for. The target was not interrupted and did not receive the message.',
          },
          closing: { type: 'boolean', description: 'True when this delivery closed the thread.' },
          injected: { type: 'string', description: 'How the target took the message: followup (queued for its next turn) or duplicate.' },
          interrupted: { type: 'boolean', description: 'True when this delivery cancelled the target\'s running turn. It happens on purpose when the target is 3+ messages behind — queuing would bury the message, not deliver it sooner. Says what was done to the target, not where the message landed — use `deliveredAtHead` for that.' },
          deliveredAtHead: { type: 'boolean', description: 'True when this message really is the first thing the target reads on its next turn: either the target was idle, or its running turn was cancelled and this message was appended after the cancel. False means the message was delivered but queues behind the target\'s current work.' },
          deliveredAtHeadReason: { type: 'string', description: 'Present only when `deliveredAtHead` is false: interrupts-off (the target is running and interrupts are switched off), cooldown or ping-pong (the rate limiter refused the interrupt), pre-cancel (the snapshot or the cancel failed before anything was touched), turn-boundary (the target had started a turn and finished no step yet, so nothing was interrupted), followup-failed (the batch could not be handed over; the target\'s inbox still holds the unread entries and the new message was queued behind them), duplicate, lost, or unknown.' },
          merged: {
            type: 'array',
            items: { type: 'string' },
            description: 'Bus message ids whose text was folded into this delivery because it replaced them. Their own words are kept under a marked section of the body.',
          },
          repeats: {
            type: 'integer',
            description: 'Present only when a batch held entries back because an earlier interrupt already carried them into the target\'s conversation. Their text is in the inbox, not in this delivery, so the reader sees it once instead of once per interruption.',
          },
          repeatedIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Up to twenty inbox entry ids counted in `repeats`.',
          },
          deferred: {
            type: 'integer',
            description: 'Present only when the batch hit `sendBatchLimit` (default 8): how many queued entries it did not carry. They stay in the target\'s inbox and are delivered normally, so nothing is lost — they just are not part of this delivery.',
          },
          duplicate: {
            type: 'boolean',
            description: 'Present only when this delivery could not drop a source it had already carried: the target will read that text twice. True is allowed (repetition is not loss), but it is never silent (3.20.14).',
          },
          duplicated: {
            type: 'array',
            items: { type: 'string' },
            description: 'Up to twenty bus message ids counted by `duplicate`: carried in this delivery and still in the inbox, so they will be read again.',
          },
          degraded: {            type: 'string',
            description: 'Why the interrupt was not attempted (cooldown, ping-pong) or was abandoned after the turn was already cancelled (pre-cancel, post-cancel-restored). The message was still delivered.',
          },
          failed: { type: 'string', description: 'Set only when the message could not be delivered at all after the turn was cancelled: lost.' },
          lost: { type: 'array', items: { type: 'string' }, description: 'Bus message ids that were lost in that failure, so the caller knows what to resend.' },
          duplicate: { type: 'boolean', description: 'True when the core recognised this exact message as already delivered.' },
          messageId: { type: 'string' },
          threadId: { type: 'string', description: 'Conversation id; pass it back when answering so the sender can match the reply.' },
          replyTo: { type: 'string', description: 'Message id this delivery answers, when it continued a thread.' },
          hop: { type: 'integer' },
          hopBudget: { type: 'integer' },
          hopRemaining: { type: 'integer', description: 'Hop budget left in this conversation.' },
          targetRunning: { type: 'boolean', description: 'True when the target was running a turn when the message reached its inbox. When interrupts are on it was cut short and the message starts the next turn; when they are off the message waits in the inbox.' },
          targetRunningUnknown: { type: 'boolean', description: 'Dry run only (0.5.0): the Host did not answer whether the target is running within 1.5 s, so targetRunning:false below is "unknown", not "idle".' },
          targetRunningStale: { type: 'boolean', description: '3.20.2 — present only when the delivery never reached the Agent, so `targetRunning` is the roster snapshot rather than a live answer.' },
          crossWorkspace: { type: 'boolean' },
          spooled: { type: 'boolean', description: 'True when the body was too long and was written to a spool file instead.' },
          dryRun: { type: 'boolean', description: 'True when this was a dry run: nothing was delivered.' },
          sourceKind: { type: 'string', description: 'Dry run only: the source kind the delivery would carry.' },
          preambleLines: { type: 'integer', description: 'Dry run only: how many lines this Host prepends to the delivered body (the sender attribution line, plus the clock line when enabled).' },
          target: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sessionId: { type: 'string' },
              title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
              preset: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            },
            required: ['sessionId'],
            description: 'Dry run only: who the message would reach.',
          },
          note: { type: 'string' },
        },
        required: ['delivered', 'sessionId', 'targetRunning', 'crossWorkspace', 'waitedMs', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.dryRun === true
          ? [
            `DRY RUN — nothing was delivered.`,
            `target: ${value.target?.sessionId ?? value.sessionId}${value.target?.title === undefined || value.target?.title === null ? '' : ` "${value.target.title}"`}${value.target?.preset === undefined || value.target?.preset === null ? '' : ` preset=${value.target.preset}`}`,
            `source=${value.sourceKind ?? 'agent-message'} preambleLines=${value.preambleLines ?? 0}${value.crossWorkspace ? ' cross-workspace' : ''}${value.targetRunning === true ? ' target-running (the message would wait in its inbox)' : ''}`,
            ...value.resolved === undefined ? [] : [`resolved via ${value.resolved.source}${value.resolved.via === undefined ? '' : ` (${value.resolved.via})`}${value.resolved.messageId === undefined ? '' : ` from ${value.resolved.direction} message ${value.resolved.messageId} at ${value.resolved.at}`}`],
            value.note,
          ].join('\n')
          : value.delivered === false && typeof value.code === 'string'
            ? `mps_send refused (${value.code}): ${value.note}`
            : [
            `Delivered to ${value.sessionId}${value.title === undefined ? '' : ` "${value.title}"`}${value.cwd === undefined ? '' : ` @ ${value.cwd}`}.`,
            ...value.resolved === undefined ? [] : [`resolved via ${value.resolved.source}${value.resolved.via === undefined ? '' : ` (${value.resolved.via})`}${value.resolved.messageId === undefined ? '' : ` from ${value.resolved.direction} message ${value.resolved.messageId} at ${value.resolved.at}`}`],
            `${value.kind === null || value.kind === undefined ? '' : `kind=${value.kind} `}${value.closing === true ? 'closing ' : ''}${value.injected === undefined ? '' : `injected=${value.injected} `}thread=${value.threadId} hop=${value.hop}/${value.hopBudget} (${value.hopRemaining ?? 0} left) msg=${value.messageId}${value.replyTo === undefined ? '' : ` re=${value.replyTo}`}${value.crossWorkspace ? ' cross-workspace' : ''}${value.spooled === true ? ' body-spooled' : ''}${value.payload === true ? ' payload' : ''}${value.attachments > 0 ? ` attachments=${value.attachments}` : ''}`,
            ...value.waitedMs > 0 ? [`waited ${Math.round(value.waitedMs / 1000)}s for the target to finish on its own.`] : [],
            ...value.waitSkipped === 'backlog' ? ['the target already had a backlog of unread messages, so the wait was skipped and this interrupt carried the batch.'] : [],
            ...value.waitSkipped === 'sleeping' ? ['the target was parked in a sleep-style tool call, so the wait was skipped and this interrupt carried the batch.'] : [],
            ...value.deliveredAtHead === true
              ? [`this message leads the target's next turn${value.interrupted === true ? ' — its running turn was cancelled first, then this one was appended' : ''}${value.merged === undefined || value.merged.length === 0 ? '' : `; replaced and folded in ${value.merged.length} earlier message(s): ${value.merged.join(', ')}`}.`]
              : value.delivered === true
                ? [`delivered, but queued behind the target's current work (${value.deliveredAtHeadReason ?? 'unknown'}).`]
                : [],
            ...value.degraded === undefined ? [] : [`interrupt not attempted (${value.degraded}); delivered as a plain queued message.`],
            ...value.repeats === undefined ? [] : [`held back ${value.repeats} notice(s) an earlier interrupt already carried (${(value.repeatedIds ?? []).join(', ')}): their text is in the inbox, not repeated here.`],
            ...value.deferred === undefined ? [] : [`batch full: ${value.deferred} queued message(s) were NOT carried — they stay in the target's inbox and will be delivered normally.`],
            ...value.failed === undefined ? [] : [`DELIVERY LOST (${value.failed}): resend, these ids are gone: ${(value.lost ?? []).join(', ')}`],
            value.note,
            ...value.task === undefined ? [] : [`Task ${value.task.taskId} "${value.task.title ?? ''}" (${value.task.status ?? 'unknown'}).`],
            ...value.standIn === undefined
              ? []
              : [`Answered through a read-only stand-in ${value.standIn.sessionId} (target ${value.standIn.target} was busy and was not interrupted).`],
          ].join('\n'),
      }],
    },
    async execute(args, exec) {
      const sender = senderOf(exec);
      // Delivery only: the message enters the target inbox and the target reads
      // it at its next interruptible point. There is no caller-visible mode.
      const body = args.message;
      // `to` has three forms — omitted/"leader", "latest", or an explicit
      // reference — and one resolver answers the first two. A refusal is an
      // answer (code + note naming reachable Sessions), never a bare "nowhere".
      const recipient = await core.resolveRecipient(args.to, sender.id, { signal: deadline(exec) });
      if (recipient.ok !== true) {
        return {
          delivered: false,
          code: String(recipient.code ?? 'leaderless_no_leader'),
          sessionId: '',
          targetRunning: false,
          crossWorkspace: false,
          // Required on every receipt (3.7.0): a refusal never reaches the wait
          // window, so the honest value is 0 — but the key must be present or the
          // Host rejects the whole output as INVALID_TOOL_OUTPUT.
          waitedMs: 0,
          note: String(recipient.note ?? ''),
        };
      }
      const to = recipient.sessionId;
      // Report how a rule-derived target was chosen (`latest` names its message),
      // so a surprising recipient is traceable instead of re-guessed.
      const resolved = recipient.source === 'explicit'
        ? undefined
        : {
          source: recipient.source,
          ...recipient.via === undefined ? {} : { via: recipient.via },
          ...recipient.evidence === undefined ? {} : recipient.evidence,
        };
      // Dry run answers "what would this do" and returns before the delivery
      // path is entered: nothing is admitted, recorded, saved, or pushed back.
      if (args.dry_run === true) {
        const preview = await core.previewSend({
          to,
          message: body,
          kind: args.kind,
          justAsk: args.just_ask === true,
          maxHops: args.max_hops,
          taskId: args.task_id,
          newThread: args.new_thread === true,
          closing: args.closing === true,
          threadId: args.thread,
          replyTo: args.reply_to,
          sender,
          signal: deadline(exec),
        });
        return {
          delivered: false,
          sessionId: preview.target.sessionId,
          // 0.5.0: preview.targetRunning is true / false / null. A null is not a
          // "false" the caller may act on, so it is reported as a flag.
          targetRunning: preview.targetRunning === true,
          ...preview.targetRunning === null ? { targetRunningUnknown: true } : {},
          crossWorkspace: preview.crossWorkspace,
          dryRun: true,
          // A dry run stops before the wait window, so nothing was waited for.
          waitedMs: 0,
          sourceKind: preview.sourceKind,
          preambleLines: preview.preambleLines,
          target: preview.target,
          note: preview.note,
          ...resolved === undefined ? {} : { resolved },
        };
      }
      const receipt = await core.send({
        to,
        message: body,
        kind: args.kind,
        justAsk: args.just_ask === true,
        waitSeconds: args.wait_seconds,
        onTimeout: args.on_timeout,
        maxHops: args.max_hops,
        taskId: args.task_id,
        newThread: args.new_thread === true,
        closing: args.closing === true,
        threadId: args.thread,
        replyTo: args.reply_to,
        sender,
        signal: deadline(exec),
      });
      if (receipt && typeof receipt === 'object') {
        if (resolved !== undefined) receipt.resolved = resolved;
      }
      // The roster is fed only by successful lead actions. A receipt from the
      // core's own replies never passes through this tool, so an agent answering
      // cannot enroll itself. Best-effort: a roster write must not undo a send.
      if (receipt?.delivered === true && typeof receipt.sessionId === 'string' && typeof core.rosterTouch === 'function') {
        await core.rosterTouch({
          sessionId: receipt.sessionId,
          title: receipt.title,
          invoked: true,
          addedBy: sender.id,
        });
      }
      return receipt;
    },
    // 2.2.0: everyone, like the merged report tool was — a non-coordinator reports
    // upward by omitting `to`, and that must not be a tool it cannot see.
  }), { when: () => true });

  ctx.tools.register(defineTool({
    name: 'mps_read',
    description:
      'Read the tail of another DSH Session transcript: its latest user and assistant messages, with core messages marked. '
      + 'Kept for one version: `mps_task action:"context"` now does the same job with a full mode; the name itself stays. '
      + 'Reading never wakes the target Session.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: {
          type: 'string',
          description: 'Target Session: an exact sessionId, a unique prefix, a unique title or working-directory substring, or "this" for the calling Session.',
        },
        limit: { type: 'integer', description: 'Maximum number of messages to return, counted from the end. Defaults to 12. With full:true the limit counts entries, and a turn that only called tools is an entry of its own, so the same limit covers fewer rounds.' },
        max_chars: { type: 'integer', description: 'Approximate character budget for the returned text. Defaults to 8000. Pass 0 for no limit (return the whole tail as asked by limit).' },
        full: {
          type: 'boolean',
          description: 'Include the reasoning and tool calls each message carried: one line per call (arguments cut at 300 characters), thinking cut at 400, failed results as one ✗ line. Each message is longer, so the same limit shows fewer turns. Defaults to false.',
        },
        since: {
          type: 'string',
          description: 'Return only messages newer than this: a core message id from an earlier receipt or envelope, or an ISO-8601 timestamp. Use it to poll for an answer without re-reading what you already saw.',
        },
        task: {
          type: 'string',
          description: 'Return only the messages stamped with this requirement id (a requirement id). Turns a transcript into the story of one task, which is how you review what happened for a requirement.',
        },
      },
      required: ['session'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string' },
          cwd: { type: 'string' },
          running: { type: 'boolean' },
          runningStale: { type: 'boolean', description: '3.20.2 — true when the Host did not answer "is it running" within 1.5 s, so `running:false` means unknown, not idle.' },
          since: { type: 'string', description: 'Resolved lower bound of this incremental read, or absent for a full tail read.' },
          returned: { type: 'integer' },
          totalEvents: { type: 'integer' },
          task: { type: 'string', description: 'The requirement filter this read applied, when one was given.' },
          truncated: { type: 'boolean' },
          chars: { type: 'integer', description: 'Characters of message text returned.' },
          budget: { type: 'integer', description: 'The character budget this read was held to; 0 means no limit.' },
          note: { type: 'string', description: 'Present only when this Host cannot expose a transcript reader and no messages could be read.' },
          messages: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                role: { type: 'string' },
                at: { type: 'string' },
                viaBus: { type: 'boolean' },
                taskId: { type: 'string', description: 'Requirement this core message was stamped with.' },
                text: { type: 'string' },
              },
              required: ['role', 'at', 'viaBus', 'text'],
            },
          },
        },
        required: ['sessionId', 'running', 'returned', 'totalEvents', 'truncated', 'messages'],
      },
      render: (_args, value) => [{ type: 'text', text: renderTranscript(value) }],
    },
    async execute(args, exec) {
      const sender = senderOf(exec);
      const result = await core.read({
        session: args.session,
        limit: args.limit,
        maxChars: args.max_chars,
        since: args.since,
        task: args.task,
        full: args.full === true,
        sender,
        signal: deadline(exec),
      });
      return result;
    },
  }), { when: () => true });

  ctx.tools.register(defineTool({
    name: 'mps_wait',
    description:
      'Wait inside your own turn for another Session to do something next: its next message (default), or, with `until: "idle"`, the moment it stops running. '
      + 'This is the alternative to sending a message and re-reading its transcript turn after turn — you stay in one turn, and the wait ends as soon as the target moves or the window runs out. '
      + 'It sends nothing, wakes nobody and cancels nothing: the target is only observed, so a busy Session is never interrupted. '
      + 'A timeout is a normal result, not an error: `{moved:false, reason:"timeout"}` carries the `since` baseline back so the next call can resume exactly where this one stopped. '
      + '`timeoutSeconds` defaults to 30 and is clamped to 1–300 (the receipt then says `clamped: true`); `since` takes an ISO stamp or epoch milliseconds and defaults to the moment of this call. '
      + 'Waiting on yourself is refused (`E_WAIT_SELF`): that would deadlock your own turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        to: {
          type: 'string',
          description: 'Target Session: its title, a unique title/working-directory substring, a unique prefix, or the full sessionId. A subagent Session is allowed.',
        },
        timeoutSeconds: {
          type: 'integer',
          description: 'How long to wait, in seconds. Defaults to 30; anything outside 1–300 is clamped (and reported as `clamped: true`) rather than refused.',
        },
        until: {
          type: 'string',
          enum: ['message', 'idle'],
          description: '"message" (default) returns when the target emits a new message after the baseline; "idle" returns when the target stops running, or at once if it already is idle.',
        },
        since: {
          type: 'string',
          description: 'ISO-8601 timestamp (or epoch milliseconds) to count new messages from. Omit to count from the moment of this call; the receipt echoes the baseline back.',
        },
      },
      required: ['to'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          moved: { type: 'boolean', description: 'Whether the target did the thing that was being waited for.' },
          reason: {
            type: 'string',
            enum: ['message', 'idle', 'already-idle', 'timeout', 'gone'],
            description: 'Why the wait ended: a new message, the target going idle, a timeout, or the target disappearing while waiting.',
          },
          waitedMs: { type: 'integer', description: 'How long this call actually waited, in milliseconds.' },
          since: { type: 'string', description: 'The baseline this wait counted from, echoed back so a later call can resume after a timeout.' },
          latestAt: { type: 'string', description: 'When the newest message was stamped, when the wait ended on one.' },
          lastMessageId: { type: 'string', description: 'Id of the newest message seen, when the wait ended on one.' },
          clamped: { type: 'boolean', description: 'Present and true when `timeoutSeconds` was outside 1–300 and was clamped.' },
          clampedTo: { type: 'integer', description: 'The bound that was used instead: 1 when `timeoutSeconds` was zero or negative, 300 when it was above the ceiling.' },
        },
        required: ['moved', 'reason', 'waitedMs', 'since'],
      },
      render: (_args, value) => {
        const lines = [];
        if (value.moved === true) {
          if (value.reason === 'message') {
            lines.push(`the target spoke at ${value.latestAt ?? '?'}${value.lastMessageId ? ` (${value.lastMessageId})` : ''} after ${value.waitedMs} ms.`);
          } else if (value.reason === 'already-idle') {
            lines.push('the target was already idle.');
          } else {
            lines.push(`the target went idle after ${value.waitedMs} ms.`);
          }
        } else if (value.reason === 'gone') {
          lines.push('the target disappeared while you were waiting (deleted or archived).');
        } else {
          lines.push(`nothing moved within ${value.waitedMs} ms. Resume with since: ${value.since}.`);
        }
        if (value.clamped === true) lines.push(`timeoutSeconds was clamped to ${value.clampedTo ?? 300} s.`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const sender = senderOf(exec);
      return core.waitFor({
        to: args.to,
        timeoutSeconds: args.timeoutSeconds,
        until: args.until,
        since: args.since,
        caller: sender,
        signal: deadline(exec),
      });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'mps_speak',
    description:
      'Say one short sentence out loud on the machine the user is sitting at, through the voice configured in '
      + '`<DSH_HOME>/dsh-zhou/speech.json`. '
      + 'The text is capped at 300 characters counted in code points (a Chinese character is one, an emoji is one) and is never truncated: a longer text is refused with `E_SPEAK_TOO_LONG` and the actual count. '
      + '`urgent: true` jumps the whole queue (priority 1); a plain call sits above background auto-play but below a message the user asked for by hand (priority 2). '
      + '`wait: true` keeps the turn open until the clip finishes and reports `played` / `playedMs`; an interrupted clip counts as finished (`played:false`, `interrupted:true`) and is never re-queued. '
      + 'Nothing is spoken when the config has `enabled:false` or no key — both are refused with a code that says which, and the key itself is never returned or logged. '
      + 'A clip that is accepted also brings the Session that asked for it to the front of the GUI (takes effect while the page is open).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: {
          type: 'string',
          description: 'The sentence to speak. At most 300 code points; longer text is refused rather than cut.',
        },
        urgent: { type: 'boolean', description: 'Jump to the front of the queue (priority 1). Use for something the user must hear now.' },
        wait: { type: 'boolean', description: 'Wait until the clip finishes and report whether it played, instead of returning as soon as it is queued.' },
        voice: {
          type: 'string',
          description: 'Override the configured voice for this one sentence. With the fish.audio provider a name from '
            + '`SPEECH_FISH_VOICES` works directly (e.g. `蒋介石`), and so does a fish model id; other providers take '
            + 'their own voice names.',
        },
      },
      required: ['text'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'Whether the sentence was accepted (queued, or queued and played when waiting).' },
          code: { type: 'string', description: 'When ok is false: E_SPEAK_TEXT, E_SPEAK_TOO_LONG, E_SPEAK_NO_KEY, E_SPEAK_DISABLED, E_SPEAK_CONFIG.' },
          message: { type: 'string', description: 'One sentence saying what to fix, when ok is false.' },
          id: { type: 'string', description: 'Id of the queued clip, when it was accepted.' },
          priority: { type: 'number', description: 'The queue priority this sentence was given: 1 urgent, 2 normal.' },
          played: { type: 'boolean', description: 'With wait: true, whether the clip finished playing to its end.' },
          interrupted: { type: 'boolean', description: 'With wait: true, whether the clip was cut short by something more important.' },
          queuedMs: { type: 'integer', description: 'With wait: true, how long the clip sat in the queue before starting.' },
          playedMs: { type: 'integer', description: 'With wait: true, how long it actually played.' },
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        if (value.ok !== true) {
          return [{ type: 'text', text: `${value.code ?? 'E_SPEAK'}: ${value.message ?? 'nothing was queued'}` }];
        }
        if (value.played === undefined) {
          return [{ type: 'text', text: `queued ${value.id ?? ''} (priority ${value.priority ?? '?'}).` }];
        }
        const head = value.played === true
          ? `played in ${value.playedMs ?? 0} ms (queued for ${value.queuedMs ?? 0} ms).`
          : value.interrupted === true
            ? `cut short after ${value.playedMs ?? 0} ms by something more important; it will not be replayed.`
            : `did not play (queued for ${value.queuedMs ?? 0} ms).`;
        return [{ type: 'text', text: head }];
      },
    },
    async execute(args, exec) {
      const value = await core.speak({
        text: args.text,
        urgent: args.urgent,
        wait: args.wait,
        voice: args.voice,
      });
      // 3.31.1: a clip that was accepted also brings the Session that asked for it
      // to the front. The reader is this package's own browser half
      // (`client.js`, polling `GET /dsh-zhou/focus`, served by `lib/chief/focus.js`);
      // this file is the only thing the two halves share, so when no page is open
      // nobody reads it and nothing happens.
      if (value?.ok === true) {
        const speaker = senderOf(exec)?.id;
        if (typeof speaker === 'string' && speaker !== '') writeFocusRequest(core.home ?? process.env.DSH_HOME, speaker);
      }
      return value;
    },
  }));

  /* 3.34.8 — 弹一个 emoji。
     真正的渲染在浏览器那半边（`client.js` 轮询 `GET /dsh-zhou/emoji`，
     路由由 `lib/chief/emoji.js` 挂在 Host 上）。这里只决定三件事：用哪个
     emoji、弹给谁、这一批有多少真的进了邮箱。 */
  ctx.tools.register(defineTool({
    name: 'mps_emoji',
    description:
      'Throw an emoji onto the user\'s screen. One pop per emoji: no sound, no dialog, no canvas, and the layer never eats a click. '
      + 'With no arguments it throws the calling Session\'s own emoji. '
      + 'The emoji comes from, in this order: an explicit `emoji`; otherwise the first emoji in the target Session\'s title (one whole cluster, so 👨‍👩‍👧 stays a family); '
      + 'otherwise a random face from a fixed set of twelve. '
      + `One call may ask for at most ${EMOJI_MAX_COUNT} pops — more is refused with \`E_EMOJI_COUNT\` and the limit in the message. `
      + `At most ${EMOJI_ON_SCREEN} pops are on screen at the same time; the rest wait their turn, and at most ${EMOJI_CARRY} (three screens' worth) may be waiting. `
      + 'Anything past that is dropped, and the receipt reports exactly how many pops were queued and how many were dropped. '
      + 'Clicking a pop opens the Session it stands for, and throws it again; a pop standing for the Session already open only throws it again. '
      + '`batch` sends several targets in one call.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Session whose emoji to throw. Omit for the caller\'s own Session.' },
        emoji: { type: 'string', description: 'Throw exactly this emoji instead of the Session\'s own.' },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: EMOJI_MAX_COUNT,
          description: `How many pops, 1 to ${EMOJI_MAX_COUNT}. Defaults to 1.`,
        },
        batch: {
          type: 'array',
          description: 'Several targets in one call; each item takes the same three fields. When batch is present, a top-level sessionId / emoji / count is ignored.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sessionId: { type: 'string', description: 'Session whose emoji to throw; omit for the caller.' },
              emoji: { type: 'string', description: 'Explicit emoji for this target.' },
              count: { type: 'integer', minimum: 1, maximum: EMOJI_MAX_COUNT, description: `Pops for this target, 1 to ${EMOJI_MAX_COUNT}.` },
            },
            required: [],
          },
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'Whether at least one pop was queued.' },
          code: { type: 'string', description: 'When ok is false: E_EMOJI_COUNT, E_EMOJI_BATCH or E_EMOJI_TARGET.' },
          message: { type: 'string', description: 'One sentence saying what to fix, when ok is false.' },
          emoji: { type: 'string', description: 'The emoji used, when exactly one target was asked for.' },
          count: { type: 'integer', description: 'The pops asked for, when exactly one target was asked for.' },
          onScreen: { type: 'integer', description: `Pops the page shows at the same time (${EMOJI_ON_SCREEN}).` },
          carry: { type: 'integer', description: `Pops that may wait for the page (${EMOJI_CARRY}).` },
          queued: { type: 'integer', description: 'Pops accepted into the Host mailbox across the whole call.' },
          dropped: { type: 'integer', description: 'Pops dropped because the mailbox was already full.' },
          targets: {
            type: 'array',
            description: 'One row per target that was resolved.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', description: 'The target Session id (empty when the caller has no id).' },
                title: { type: 'string', description: 'The title the emoji was taken from, empty when unknown.' },
                emoji: { type: 'string', description: 'The emoji thrown for this target.' },
                count: { type: 'integer', description: 'Pops asked for this target.' },
                queued: { type: 'integer', description: 'Pops accepted for this target.' },
                dropped: { type: 'integer', description: 'Pops dropped for this target.' },
              },
              required: ['emoji', 'count'],
            },
          },
          skipped: {
            type: 'array',
            description: 'Targets that resolved to no Session, and why.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', description: 'The reference as it was given.' },
                reason: { type: 'string', description: 'Why nothing was thrown for it.' },
              },
              required: ['reason'],
            },
          },
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        if (value.ok !== true) {
          return [{ type: 'text', text: `${value.code ?? 'E_EMOJI'}: ${value.message ?? 'nothing was thrown'}` }];
        }
        const one = Array.isArray(value.targets) && value.targets.length === 1 ? value.targets[0] : undefined;
        const parts = [];
        if (one !== undefined) parts.push(`${one.emoji} ×${one.count}`);
        else parts.push(`${value.targets?.length ?? 0} target(s)`);
        parts.push(`${value.queued ?? 0} queued`);
        if ((value.dropped ?? 0) > 0) parts.push(`${value.dropped} dropped (${value.carry ?? EMOJI_CARRY} waiting pops were already held)`);
        const skipped = Array.isArray(value.skipped) ? value.skipped.length : 0;
        if (skipped > 0) parts.push(`${skipped} target(s) skipped`);
        return [{ type: 'text', text: `threw ${parts.join(' · ')}.` }];
      },
    },
    async execute(args, exec) {
      const self = senderOf(exec);
      const selfId = typeof self.id === 'string' ? self.id : '';
      const expanded = expandRequests(args);
      if (expanded.ok !== true) {
        return { ok: false, code: expanded.code, message: expanded.message, queued: 0, dropped: 0, onScreen: EMOJI_ON_SCREEN, carry: EMOJI_CARRY };
      }
      /* The title is only worth a Host question when the caller did not say
         which emoji to use: an explicit emoji never needs a Session looked up. */
      const lookup = async (sessionId) => {
        if (sessionId === selfId) return { found: true, title: typeof self.title === 'string' ? self.title : '' };
        if (typeof core.resolveTarget !== 'function') return { found: false, title: '' };
        try {
          const row = await core.resolveTarget(sessionId, { selfId, allowSelf: true });
          return { found: true, title: typeof row?.title === 'string' ? row.title : '' };
        } catch (error) {
          return { found: false, title: '', reason: error instanceof Error ? error.message : String(error) };
        }
      };
      const targets = [];
      const skipped = [];
      let queued = 0;
      let dropped = 0;
      for (const request of expanded.requests) {
        const wanted = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
        const sessionId = wanted === '' ? selfId : wanted;
        let title = '';
        if (wanted !== '' || selfId !== '') {
          const looked = await lookup(sessionId);
          if (looked.found !== true) {
            skipped.push({ sessionId: wanted, reason: looked.reason ?? 'no Session with that id or name' });
            continue;
          }
          title = looked.title;
        }
        const emoji = resolveEmoji({ emoji: request.emoji, title });
        const thrown = notifyEmoji({ sessionId, emoji, count: request.count });
        if (thrown.ok !== true) {
          skipped.push({ sessionId, reason: thrown.message ?? 'nothing was thrown' });
          continue;
        }
        queued += thrown.queued ?? 0;
        dropped += thrown.dropped ?? 0;
        targets.push({
          sessionId,
          title,
          emoji: thrown.emoji ?? emoji,
          count: request.count,
          queued: thrown.queued ?? 0,
          dropped: thrown.dropped ?? 0,
        });
      }
      const one = targets.length === 1 ? targets[0] : undefined;
      return {
        ok: targets.length > 0,
        code: targets.length > 0 ? undefined : 'E_EMOJI_TARGET',
        message: targets.length > 0
          ? undefined
          : 'No target Session resolved, so nothing was thrown; pass a sessionId that exists or drop the emoji and let the caller\'s own Session stand for it.',
        emoji: one?.emoji,
        count: one?.count,
        onScreen: EMOJI_ON_SCREEN,
        carry: EMOJI_CARRY,
        queued,
        dropped,
        targets,
        skipped,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'mps_find',
    description:
      'Where something happened: search every Session ledger (subagents included) for a phrase and report who did it and when. '
      + '`mode: "text"` searches message bodies, `"actions"` searches tool-call names and arguments (who edited that file, who ran that command, who sent that message), `"both"` does one pass over both. '
      + 'The window defaults to the last 7 days; the receipt always states how many ledgers were read, how many were skipped, and whether a budget or the hit cap stopped the scan. '
      + 'The older card-scoped modes `mentions` / `interrupted` still work; `question` without a mode is exactly `mode: "text"`.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: {
          type: 'string',
          enum: ['text', 'actions', 'both', 'mentions', 'interrupted'],
          description: 'text — message bodies; actions — tool-call names and arguments; both — one pass, both kinds. mentions/interrupted are the older card modes. Defaults to text.',
        },
        task_id: { type: 'string', description: 'For mentions: the card whose messages to list. Required for that mode.' },
        question: {
          type: 'string',
          description: 'What to look for, case-insensitive. Old parameter name: it is exactly `mode: "text"` — there is no second kind of search behind it.',
        },
        since: { type: 'string', description: 'Start of the window, ISO 8601 or epoch ms. Defaults to 7 days back.' },
        until: { type: 'string', description: 'End of the window, ISO 8601 or epoch ms. Defaults to now.' },
        limit: { type: 'integer', description: 'Hits returned. Defaults to 20; `found` still counts every match, and `withheld` says how many were not returned.' },
        task: {
          type: 'string',
          description: 'Legacy corpus search only (mode "corpus"): restrict candidates to the Sessions that worked on this requirement.',
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', description: 'mentions or interrupted, when one was asked for.' },
          question: { type: 'string', description: '3.16.0 — what was searched for.' },
          found: { type: 'integer', description: '3.16.0 — every match, including the ones the limit kept out.' },
          withheld: { type: 'integer', description: '3.16.0 — matches found but not returned because of the limit.' },
          truncated: { type: 'boolean', description: '3.16.0 — true when the scan stopped early or skipped ledgers.' },
          stopReason: { type: 'string', description: '3.16.0 — bytes, time or hits; absent when the scan finished.' },
          scanned: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sessions: { type: 'integer', description: 'Sessions that contributed at least one hit.' },
              files: { type: 'integer', description: 'Ledgers actually read.' },
              skipped: { type: 'integer', description: 'Ledgers skipped without being read.' },
              total: { type: 'integer', description: 'Ledgers found under sessions/.' },
              bytes: { type: 'integer', description: 'Decompressed bytes read — the cost of this call.' },
              tooLarge: { type: 'integer', description: 'Ledgers over the per-file cap.' },
              unreadable: { type: 'integer', description: 'Ledgers that could not be read.' },
            },
            required: ['sessions', 'files', 'skipped', 'total', 'bytes', 'tooLarge', 'unreadable'],
          },
          window: {
            type: 'object',
            additionalProperties: false,
            properties: {
              from: { type: 'string', description: '3.16.0 — the window start actually used, always present.' },
              since: { type: 'string' },
              until: { type: 'string' },
            },
            required: ['from', 'since'],
          },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', description: 'text or action.' },
                sessionId: { type: 'string' },
                at: { type: 'integer', description: 'Event time, epoch ms.' },
                snippet: { type: 'string' },
                messageId: { type: 'string' },
                callId: { type: 'string' },
                name: { type: 'string', description: 'For an action hit: the tool name.' },
                session: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    sessionId: { type: 'string' },
                    title: { type: 'string' },
                    preset: { type: 'string' },
                    cwd: { type: 'string' },
                    leader: { type: 'string' },
                    missing: { type: 'string' },
                  },
                  required: ['sessionId', 'title', 'preset', 'cwd', 'leader'],
                },
              },
              required: ['kind', 'sessionId', 'snippet', 'session'],
            },
          },
          taskId: { type: 'string', description: 'For mentions: the card that was read.' },
          total: { type: 'integer', description: 'Rows found before the page limit.' },
          mentions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                threadId: { type: 'string' },
                direction: { type: 'string', description: 'sent (you wrote it) or received (it was sent to you).' },
                messageId: { type: 'string' },
                from: { type: 'string' },
                to: { type: 'string' },
                at: { type: 'string' },
                preview: { type: 'string' },
                closed: { type: 'boolean' },
              },
              required: ['threadId', 'direction', 'from', 'to', 'at'],
            },
          },
          tasks: {
            type: 'array',
            description: 'For interrupted: open cards where you spoke last.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                taskId: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string' },
                peer: { type: 'string', description: 'Who still owes the reply.' },
                threadId: { type: 'string' },
                lastAt: { type: 'string' },
                waitingMs: { type: 'integer' },
              },
              required: ['taskId', 'title', 'status', 'peer', 'threadId', 'lastAt', 'waitingMs'],
            },
          },
          query: { type: 'string', description: 'Legacy search: the question as searched.' },
          task: {
            type: 'object',
            additionalProperties: false,
            properties: {
              taskId: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string' },
            },
            required: ['taskId'],
            description: 'Legacy search: the requirement filter this search applied, when one was given.',
          },
          indexed: {
            type: 'boolean',
            description: 'Legacy search: true when the Host full-text index answered the query.',
          },
          searched: { type: 'integer', description: 'Legacy search: number of Sessions considered.' },
          searchNote: { type: 'string', description: 'Legacy search: why the content index was unusable.' },
          returned: { type: 'integer', description: 'Legacy search: candidates in this result.' },
          ambiguous: { type: 'boolean', description: 'Legacy search: true when the routing is NOT clear.' },
          nextStep: { type: 'string', description: 'Legacy search: what to do with this result.' },
          candidates: {
            type: 'array',
            description: 'Legacy search: best Sessions to ask, strongest match first.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string' },
                title: { type: 'string' },
                cwd: { type: 'string' },
                busy: { type: 'boolean' },
                live: { type: 'boolean' },
                sameWorkspace: { type: 'boolean' },
                hasThread: { type: 'boolean' },
                snippet: { type: 'string' },
                matchedAt: { type: 'string' },
                matchedType: { type: 'string' },
                why: { type: 'string' },
              },
              required: ['sessionId', 'busy', 'live', 'sameWorkspace', 'hasThread', 'why'],
            },
          },
          note: { type: 'string', description: 'How to use the result.' },
        },
        required: ['note'],
      },
      render: (_args, value) => [{ type: 'text', text: renderFind(value) }],
    },
    async execute(args, exec) {
      return core.find({
        question: args.question,
        task: args.task,
        taskId: args.task_id,
        mode: args.mode,
        limit: args.limit,
        sender: senderOf(exec),
        signal: deadline(exec),
      });
    },
  }), { when: () => true });

  /**
   * Expand a compressed range of a Session's transcript back to original text.
   *
   * Long transcripts are folded into summaries; this replays the events behind
   * one folded range so a reader can recover the exact detail that compression
   * dropped. Delegated to ./handoff.js `expandEvents`.
   */
  ctx.tools.register(defineTool({
    name: 'mps_task',
    description:
      'The requirement ledger: who is doing what, where a card is stuck, and who has to approve it. '
      + 'See history with `list`, one card with `list` plus task_id or `report`, your own place in the tree with `where: true`, and the messages around one message with `action: "context"`.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'report', 'open', 'demand', 'group', 'drop', 'context', 'create', 'get', 'claim', 'update', 'set_timeout'],
          description:
            'list — open cards, newest first; report — progress, evidence, close it, claim it, or reset its clock; open — start a card; demand — hand it to its owner for approval; group — who holds what across the tree; drop — void it with a reason; context — the messages around one id. Defaults to list. The 2.x names create/get/claim/update/set_timeout still work.',
        },
        task_id: { type: 'string', description: 'The card. For list, returns just that one. For report, demand, drop and group it is required.' },
        title: { type: 'string', description: 'For open: one line naming the requirement.' },
        timeout_minutes: {
          type: 'integer',
          description: 'Total time limit in minutes. For open: defaults to config.taskTimeoutMinutes (15). For report with nothing else: the new limit, counted from now.',
        },
        acceptance: {
          type: 'array',
          items: { type: 'string' },
          description: 'For open and report: how the result is judged done, one criterion per line.',
        },
        constraints: {
          type: 'array',
          items: { type: 'string' },
          description: 'For open and report: red lines the executor must keep.',
        },
        assignee: { type: 'string', description: 'The Session expected to do the work. Accepted on open and on report (reassigning an open card).' },
        session_id: { type: 'string', description: 'For open: the Session that owns this requirement. For group: the sub-tree to start from.' },
        status: {
          type: 'string',
          enum: ['open', 'in_progress', 'blocked', 'ready', 'done', 'dropped', 'all', 'closed'],
          description: 'For report: the next status. For list: filter by it ("all" returns every card, "closed" returns done + dropped).',
        },
        evidence: {
          type: 'array',
          items: { type: 'string' },
          description: 'For report: proof of work — a command and its output, a commit, a file, a URL.',
        },
        note: { type: 'string', description: 'A short note appended to the card; for drop it is the reason, and it is required.' },
        limit: { type: 'integer', description: 'For list and context: maximum rows. Defaults to 30 / 20. With context full:true the limit counts entries, and a turn that only called tools is an entry of its own, so the same limit covers fewer rounds.' },
        mine: { type: 'boolean', description: 'For list: only cards this Session owns or is assigned to. Defaults to false.' },
        where: { type: 'boolean', description: 'Also return your position in the tree — you, your leader, everything below you, and your peers — before the action runs. Defaults to false.' },
        session: { type: 'string', description: 'For context: whose transcript to read. Defaults to this Session.' },
        message_id: { type: 'string', description: 'For context: the message whose neighbourhood to show; omit for the newest messages.' },
        full: {
          type: 'boolean',
          description: 'For context: include the reasoning and tool calls each message carried (calls cut at 300 characters, thinking at 400, failures as one ✗ line). The limit then counts entries, not rounds: a turn that only called tools becomes an entry of its own, so the same limit shows fewer turns. Defaults to false.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task: TASK_VIEW_SCHEMA,
          tasks: { type: 'array', items: TASK_VIEW_SCHEMA },
          total: { type: 'integer', description: 'Rows matching the filter, before the page limit.' },
          note: { type: 'string' },
          where: POSITION_SCHEMA,
          awaitingApprovalBy: { oneOf: [{ type: 'null' }, { type: 'string' }], description: 'Who now decides a card that was handed up; null when the card records no owner.' },
          anchor: { type: 'string', description: 'For group: the Session the sub-tree starts at.' },
          groups: { type: 'array', items: TASK_GROUP_SCHEMA },
          sessionId: { type: 'string', description: 'For context: the Session whose transcript was read.' },
          messageId: { oneOf: [{ type: 'null' }, { type: 'string' }] },
          returned: { type: 'integer', description: 'For context: how many messages came back.' },
          messages: { type: 'array', items: CONTEXT_MESSAGE_SCHEMA },
        },
        required: ['note'],
      },
      render: (_args, value) => [{ type: 'text', text: renderTasks(value) }],
    },
    async execute(args, exec) {
      const result = await core.task({
        action: args.action,
        taskId: args.task_id,
        title: args.title,
        timeoutMinutes: args.timeout_minutes,
        acceptance: args.acceptance,
        constraints: args.constraints,
        assignee: args.assignee,
        sessionId: args.session_id,
        status: args.status,
        evidence: args.evidence,
        note: args.note,
        limit: args.limit,
        mine: args.mine === true,
        where: args.where === true,
        full: args.full === true,
        session: args.session,
        messageId: args.message_id,
        sender: senderOf(exec),
      });
      // The ledger view carries more than the tool declares (thread ids, raw
      // notes, the task card's copy of it); normalizing here keeps the two
      // shapes — ledger and tool — from drifting apart.
      const common = {
        ...result?.where === undefined ? {} : { where: result.where },
        ...result?.awaitingApprovalBy === undefined ? {} : { awaitingApprovalBy: result.awaitingApprovalBy },
        ...result?.anchor === undefined ? {} : { anchor: result.anchor },
        ...result?.groups === undefined ? {} : { groups: result.groups },
        ...result?.messages === undefined ? {} : {
          sessionId: result.sessionId ?? '',
          messageId: result.messageId ?? null,
          returned: result.returned ?? 0,
          messages: result.messages,
        },
      };
      if (result?.task !== undefined) return { task: taskRow(result.task), note: result.note, ...common };
      if (result?.messages !== undefined) return { note: result.note ?? '', ...common };
      if (result?.groups !== undefined) return { note: result.note ?? '', ...common };
      return {
        tasks: (result?.tasks ?? []).map(taskRow),
        total: typeof result?.total === 'number' ? result.total : (result?.tasks ?? []).length,
        note: result?.note ?? '',
        ...common,
      };
    },
  }), { when: () => true });

  ctx.tools.register(defineTool({
    name: 'mps_expand',
    description:
      'Expand a compressed range of a Session\'s transcript back to its original text. Long transcripts fold older turns into summaries; when a summary is not enough, pass the range id it shows (for example "[evt 12\u201340]") and this replays the underlying events. '
      + 'sessionId is required, range is required, and limit caps how many events come back (1\u2013500, default 60) \u2014 when the range is larger than limit the result says so through \'exact: false\' and \'count\'. '
      + 'Read-only: it never wakes the target.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'The Session whose transcript to expand.' },
        range: { type: 'string', description: 'The folded range to expand, e.g. "[evt 12\u201340]" (as a summary shows it).' },
        limit: { type: 'integer', description: 'Maximum events to return, 1\u2013500. Defaults to 60.' },
      },
      required: ['sessionId', 'range'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when the range was expanded.' },
          code: { type: 'string', description: 'Error code when ok is false (E_SESSION, E_RANGE, E_NO_HOME, E_EXPAND).' },
          message: { type: 'string', description: 'Error message when ok is false.' },
          sessionId: { type: 'string' },
          range: { type: 'string', description: 'The range actually returned, e.g. "[evt 12\u201340]".' },
          count: { type: 'integer', description: 'Number of events returned.' },
          exact: { type: 'boolean', description: 'False when the range was larger than limit and truncated.' },
          turn: { type: 'integer', description: 'Turn index the range belongs to, when known.' },
          text: { type: 'string', description: 'The expanded original text.' },
          warnings: { type: 'array', items: { type: 'string' }, description: 'Non-fatal notes.' },
        },
        required: ['ok', 'sessionId'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok === false
          ? `mps_expand failed (${value.code ?? 'E_EXPAND'}): ${value.message ?? ''}`
          : [
              `Expanded ${value.sessionId} ${value.range ?? ''} \u2014 ${value.count ?? 0} events${value.exact === false ? ' (truncated)' : ''}${value.turn === undefined ? '' : ` turn=${value.turn}`}.`,
              value.text ?? '',
              ...(value.warnings ?? []).length === 0 ? [] : [`warnings:\n- ${(value.warnings ?? []).join('\n- ')}`],
            ].join('\n'),
      }],
    },
    async execute(args) {
      try {
        return await expandEvents(core, {
          sessionId: args.sessionId,
          range: args.range,
          limit: args.limit,
        });
      } catch (error) {
        return { ok: false, code: 'E_EXPAND', sessionId: args.sessionId ?? '', message: String((error && error.message) || error) };
      }
    },
  }), { when: () => true });


  /** Longest title the Host accepts, in UTF-8 bytes (`maxTitleBytes`). */
  const MAX_TITLE_BYTES = 200;

  /**
   * Rename one LIVE Session through the Host's title service.
   *
   * The source of truth for a title is the `session/title` event; the projection
   * cache under `storages/session_projcache` only mirrors it. So the body calls
   * the Host's `sessionTitle` service — which appends the event with
   * `source:{kind:'user'}`, refreshing the projection — and then reads the mirror
   * back as evidence. It never rewrites the transcript or the cache file.
   *
   * `sessionTitle` is resolved lazily and is NOT injected: a Host without
   * `@deepseek-ai/dsh-session-title` installed would otherwise fail to load the
   * whole plugin, taking every other mps_* tool down with it. Missing service
   * degrades to one clear error instead.
   *
   * A cold Session cannot be renamed here: `rename()` asserts that the instance
   * it is handed is the live one (`ctx.sessions.get(id) === session`). This
   * helper reports that honestly rather than pretending to have renamed it, and
   * never wakes a Session just to rename it.
   */
  const renameLiveSession = async (sessionId, rawTitle) => {
    const fail = (code, note) => ({ ok: false, code, note, previousTitle: '', title: '', eventSeq: 0, source: '', mirrorTitle: '' });
    if (sessionId === '') return fail('E_SESSION_RENAME_ARGS', 'sessionId 不能为空，请用 mps_list 里看到的完整 sessionId。');
    if (rawTitle.trim() === '') return fail('E_SESSION_RENAME_ARGS', 'name 不能为空或全空白：Host 归一化后会拒绝并抛 SessionTitleInvalidError。');
    if (Buffer.byteLength(rawTitle, 'utf8') > MAX_TITLE_BYTES) {
      return fail('E_SESSION_RENAME_ARGS', `name 超过 ${MAX_TITLE_BYTES} 字节（当前 ${Buffer.byteLength(rawTitle, 'utf8')}），Host 会按 maxTitleBytes 截断或拒绝。`);
    }

    const sessions = core.sessionStore;
    if (sessions === undefined || typeof sessions.get !== 'function') {
      return fail('E_SESSION_RENAME_UNAVAILABLE', '本 Host 没有可用的 sessions 服务，无法解析活会话。');
    }
    const live = sessions.get(sessionId);
    if (live === undefined || live === null) {
      return fail('E_SESSION_RENAME_NOT_LIVE', `会话 ${sessionId} 不在活运行时（冷 / 已归档 / 已 detach）。本工具不会为了改名而唤醒它；先 mps_send 一条消息把它唤醒，再改名。`);
    }

    const titles = ctx.get('sessionTitle', false);
    if (titles === undefined || typeof titles?.rename !== 'function') {
      return fail('E_SESSION_RENAME_UNAVAILABLE', '本 Host 未安装或未启用 @deepseek-ai/dsh-session-title，sessionTitle 服务不可用。');
    }

    let previousTitle = '';
    try {
      previousTitle = titles.get(live)?.title ?? '';
    } catch {
      /* a missing previous snapshot is not a reason to refuse the rename */
    }

    let renamed;
    try {
      renamed = await titles.rename(live, rawTitle);
    } catch (error) {
      return fail('E_SESSION_RENAME_FAILED', `sessionTitle.rename 失败：${error instanceof Error ? error.message : String(error)}`);
    }

    // Read the state back from the service instead of trusting the return value:
    // `rename()` returns the snapshot it computed for the caller, whose
    // `eventSeq` can lag the event it just appended. `get()` is authoritative.
    let afterTitle = renamed?.title ?? '';
    let afterSeq = typeof renamed?.eventSeq === 'number' ? renamed.eventSeq : 0;
    let afterSource = renamed?.source?.kind ?? '';
    try {
      const after = titles.get(live);
      if (after !== undefined && after !== null) {
        afterTitle = after.title ?? afterTitle;
        if (typeof after.eventSeq === 'number') afterSeq = after.eventSeq;
        afterSource = after.source?.kind ?? afterSource;
      }
    } catch {
      /* keep the rename() snapshot when the read-back fails */
    }

    let mirrorTitle = '';
    try {
      const projections = ctx.get('sessionProjections', false);
      if (projections !== undefined && typeof projections?.snapshot === 'function') {
        const snapshot = projections.snapshot(live, ['title']);
        mirrorTitle = snapshot?.values?.title ?? '';
      }
    } catch {
      /* the mirror is evidence, not the source of truth; a miss is reported as empty */
    }

    return {
      ok: true,
      code: '',
      previousTitle,
      title: afterTitle,
      eventSeq: afterSeq,
      source: afterSource,
      mirrorTitle,
      note: mirrorTitle === '' ? '标题事件已写入；projection 镜像尚未读到（缓存是写后异步落盘，稍后重读即可）。' : '标题事件已写入，projection 镜像一致。',
    };
  };

  /**
   * Edit one Session's roster row: who it reports to, and what it is for.
   *
   * `mps_set_leader` (now `mps_set_info`) used to do half of this. The other half — `description` —
   * looked like a plain data field, but `agent-roster.json` is only the Host's
   * snapshot of an in-memory table: a hand edit survives until the next save and
   * is then overwritten wholesale (measured 2026-11-30: four descriptions typed
   * straight into the file were gone two minutes later). So every write goes
   * through the plugin, and there is exactly one writer: this tool.
   *
   * `leader` is not re-implemented here: it goes through `core.setLeader`, so the
   * self-lead refusal, the cycle refusal, the live/addressable resolution and the
   * `dry_run` semantics are the same rules rather than a second copy.
   */
  ctx.tools.register(defineTool({
    name: 'mps_set_info',
    description:
      'Edit a Session\'s roster row: `name` (its display title), `leader` (who it reports to), `positions` (the seat it holds, one string) and/or `description` (what it is for). Any Session may call this — the tool is registered for every preset; the guardrails are about the target, not the caller: a Session cannot be made its own leader and a change may not close a reporting loop, while an archived Session is not addressable, so it cannot be resolved at all. '
      + 'Give at least one of `name`, `leader`, `positions` and `description`, otherwise the call is refused as empty. '
      + '`name` is rewritten through the Host\'s title service — the transcript is not re-compacted and the projection cache is not hand-edited. Only a Session that is live in this Host right now can be renamed: a cold, archived or detached Session is reported as NOT_LIVE and is NOT woken just to be renamed. '
      + 'In this plugin a leader is derived, never stored: `createdBy`, then the branch parent — and nothing in the Host writes `createdBy`, so this tool is the supported way to re-point it. `leader: null` clears the author and makes the Session a root of its own tree (level `rootLevel`, default 3) instead of inventing a parent; a Session cannot lead itself and a change may not close a loop. '
      + '`description` is 1..200 characters after trimming, or the empty string to clear it. Never guessed: write one only when you were told exactly what it should say — a wrong description is more expensive than an empty one. '
      + '`positions` is one string for now (not a list), stored on the roster row and shown in the `mps_memo` header; the empty string clears it. '
      + '`dry_run` defaults to true and rehearses the whole call: every refusal is checked exactly as in a real call, only the write is skipped. '
      + 'The reply carries `persisted`: `true` means the roster write landed and read back as written; `false` means it was refused or scheduled, so the file may still hold the old value.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'The Session to edit: its current title (a unique substring is enough) or an exact sessionId. See mps_list.' },
        name: {
          type: 'string',
          description: 'New display title, 1..200 UTF-8 bytes after the Host normalizes it (control characters are stripped, whitespace is collapsed). Needs the target Session to be live in this Host.',
        },
        leader: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'New leader: title or exact sessionId. Pass null to clear it and make the Session a root.',
        },
        positions: {
          type: 'string',
          description: 'The seat this Session holds, as ONE string (not a list), at most 64 characters; "" clears it.',
        },
        description: {
          type: 'string',
          description: 'One line saying what this Session is for, 1..200 characters, or "" to clear it.',
        },
        dry_run: { type: 'boolean', description: 'Defaults to true: a full rehearsal — every refusal is checked exactly as in a real call, only the write is skipped. Pass false to write.' },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True unless the call was refused.' },
          code: { type: 'string', description: 'Failure code when ok is false: E_SETINFO_CALLER_NOT_ALLOWED, E_SETINFO_ARGS, E_SETINFO_EMPTY, E_SETINFO_UNKNOWN_SESSION, E_SETINFO_DESCRIPTION, E_SETINFO_POSITIONS, E_SETINFO_NOT_LIVE, E_SETINFO_NOT_SAVED, or E_SETINFO_REFUSED.' },
          sessionId: { type: 'string', description: 'The Session this call edited — never the caller, unless the caller is the target.' },
          title: { type: 'string', description: 'That Session\'s title after the call, so the row being edited is unambiguous.' },
          previousTitle: { type: 'string', description: 'The title before the call (empty when it had none).' },
          changed: { type: 'array', items: { type: 'string' }, description: 'Fields actually written: name, positions, leader, description. Empty for a dry run or when nothing changed.' },
          before: { type: 'string', description: 'Leader recorded before the call (empty when it had none).' },
          leader: { type: 'string', description: 'Leader recorded after the call (empty when cleared).' },
          leaderTitle: { type: 'string', description: 'Title of the leader now recorded, when it could be resolved.' },
          level: { type: 'integer', description: 'Depth in the target\'s own tree after the change, whose root is 1; there is no 0.' },
          positions: { type: 'string', description: 'The seat recorded after the call; empty means none.' },
          description: { type: 'string', description: 'Description after the call; empty means none.' },
          persisted: { type: 'boolean', description: 'Whether the change reached the disk. False means the write was scheduled or refused, so the file may still hold the old value — the reply says so too.' },
          dryRun: { type: 'boolean', description: 'Whether this call was a dry run (nothing written).' },
          note: { type: 'string' },
        },
        required: ['ok', 'sessionId', 'title', 'previousTitle', 'changed', 'before', 'leader', 'leaderTitle', 'level', 'positions', 'description', 'persisted', 'dryRun', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.ok ? '' : `${value.code ?? 'refused'}: `}${value.title || value.sessionId || ''}`
          + `${value.previousTitle && value.previousTitle !== value.title ? ` (was "${value.previousTitle}")` : ''}`
          + `\nleader: ${value.before || '—'} → ${value.leader || '—'}${value.leaderTitle ? ` (${value.leaderTitle})` : ''} · level ${value.level}`
          + `\npositions: ${value.positions || '—'}`
          + `\ndescription: ${value.description || '—'}`
          + `${value.changed.length > 0 ? `\nwrote: ${value.changed.join(', ')}` : ''}${value.dryRun ? '\ndry run, nothing written' : ''}`
          + `${value.dryRun || value.changed.length === 0 ? '' : value.persisted ? '\npersisted: yes' : '\npersisted: no'}`
          + `\n${value.note}`,
      }],
    },
    async execute(args, exec) {
      const caller = senderOf(exec);
      // The roster hands back plain strings; keep the reply schema-shaped.
      const str = (value) => (typeof value === 'string' ? value.trim() : '');
      const dryRun = args.dry_run !== false;
      const empty = {
        ok: false, code: '', sessionId: '', title: '', previousTitle: '', changed: [], before: '', leader: '', leaderTitle: '', level: 1, positions: '', description: '', persisted: false, dryRun, note: '',
      };
      const fail = (code, note) => ({ ...empty, code, note });
      if (!leaderManager(exec)) {
        return fail('E_SETINFO_CALLER_NOT_ALLOWED', '只有领导会话（leader）能改会话的信息。');
      }
      const target = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
      if (target === '') return fail('E_SETINFO_ARGS', 'sessionId 不能为空：请用 mps_list 里看到的名字或完整 sessionId。');
      const hasName = typeof args.name === 'string';
      const hasPositions = typeof args.positions === 'string';
      const hasLeader = Object.prototype.hasOwnProperty.call(args, 'leader');
      const hasDescription = typeof args.description === 'string';
      if (!hasName && !hasPositions && !hasLeader && !hasDescription) {
        return fail('E_SETINFO_EMPTY', '没有要改的字段：给 name / leader / positions / description 之一（description 传空串表示清除）。');
      }
      let entry;
      try {
        entry = await lookupRow(target, caller.id);
      } catch (error) {
        return fail('E_SETINFO_UNKNOWN_SESSION', String((error && error.message) || error));
      }
      if (entry === undefined) {
        return fail('E_SETINFO_UNKNOWN_SESSION', `找不到会话 "${target}"：请用 mps_list 里看到的名字或完整 sessionId。`);
      }
      const sessionId = entry.sessionId;
      const beforeTitle = entry.title ?? entry.name ?? '';
      const base = {
        ...empty,
        ok: true,
        sessionId,
        title: beforeTitle,
        previousTitle: beforeTitle,
        before: str(entry.leader),
        leader: str(entry.leader),
        level: Number.isFinite(entry.level) ? entry.level : 1,
        positions: entry.positions ?? '',
        description: entry.description ?? '',
      };
      const changed = [];
      const notes = [];
      // 3.6.3: the reply says whether the change reached the disk. `persistNow()`
      // returns a real boolean now, so "scheduled" is a fact rather than a guess.
      let persisted = false;
      if (hasName) {
        const wantedTitle = args.name.trim();
        if (wantedTitle === beforeTitle) {
          notes.push('name 没有变化。');
        } else if (dryRun) {
          // A rehearsal still has to know whether the rename would be refused:
          // a cold Session is exactly the case this tool must not paper over.
          const probe = core.sessionStore?.get(sessionId);
          notes.push(probe === undefined || probe === null
            ? `name 将改为「${wantedTitle}」，但该会话不在活运行时 —— 真跑会以 NOT_LIVE 拒绝（不会为了改名唤醒它）。`
            : `name 将改为「${wantedTitle}」（dry run），未写入。`);
        } else {
          const renamed = await renameLiveSession(sessionId, wantedTitle);
          if (renamed.ok !== true) {
            const code = renamed.code === 'E_SESSION_RENAME_NOT_LIVE'
              ? 'E_SETINFO_NOT_LIVE'
              : (renamed.code === 'E_SESSION_RENAME_ARGS' ? 'E_SETINFO_ARGS' : 'E_SETINFO_REFUSED');
            // A refused rename is not a success: `ok` must follow the code.
            return { ...base, ok: false, code, note: `改名失败：${renamed.note}` };
          }
          base.title = renamed.title || wantedTitle;
          changed.push('name');
          // A live rename is a lead-side action: keep the roster row's title in
          // step, so `mps_list` shows the new name without waiting for a touch.
          if (typeof core.rosterTouch === 'function') {
            await core.rosterTouch({ sessionId, title: base.title, addedBy: caller.id });
          }
          notes.push(`name 已改为「${base.title}」（${renamed.note}）`);
        }
      }
      if (hasPositions) {
        const wanted = args.positions.trim();
        if ([...wanted].length > 64) {
          return fail('E_SETINFO_POSITIONS', `positions 最多 64 个字符，现在 ${[...wanted].length} 个（先用单值字符串，不是列表）。`);
        }
        if (wanted === base.positions) {
          notes.push('positions 没有变化。');
        } else if (dryRun) {
          notes.push(`positions 将改为「${wanted || '（空）'}」（dry run），未写入。`);
        } else {
          try {
            await core.rosterTouch({ sessionId, positions: wanted });
            persisted = (await core.persistNow()) === true;
          } catch (error) {
            return fail('E_SETINFO_POSITIONS', `写 positions 失败：${String((error && error.message) || error)}`);
          }
          const after = await lookupRow(sessionId, caller.id).catch(() => undefined);
          if ((after?.positions ?? '') !== wanted) {
            return fail('E_SETINFO_NOT_SAVED', '写完之后回读不到刚写的 positions：花名册没有落盘，什么都没生效。');
          }
          base.positions = wanted;
          changed.push('positions');
          notes.push(wanted === '' ? 'positions 已清除并落盘。' : 'positions 已写并落盘。');
        }
      }
      if (hasDescription) {
        const wanted = args.description.trim();
        if ([...wanted].length > 200) {
          return fail('E_SETINFO_DESCRIPTION', `description 最多 200 个字符，现在 ${[...wanted].length} 个。`);
        }
        if (wanted === base.description) {
          notes.push('description 没有变化。');
        } else if (dryRun) {
          notes.push(`description 将改为「${wanted || '（空）'}」（dry run），未写入。`);
        } else {
          try {
            await core.rosterTouch({ sessionId, description: wanted });
            persisted = (await core.persistNow()) === true;
          } catch (error) {
            return fail('E_SETINFO_DESCRIPTION', `写 description 失败：${String((error && error.message) || error)}`);
          }
          const after = await lookupRow(sessionId, caller.id).catch(() => undefined);
          if ((after?.description ?? '') !== wanted) {
            return fail('E_SETINFO_NOT_SAVED', '写完之后回读不到刚写的 description：花名册没有落盘，什么都没生效。');
          }
          base.description = wanted;
          changed.push('description');
          notes.push(wanted === '' ? 'description 已清除并落盘。' : 'description 已写并落盘。');
        }
      }
      if (hasLeader) {
        try {
          // `dryRun` keeps every refusal (self-lead, loop, unaddressable target)
          // and only skips the write, so a rehearsal never advertises a change the
          // real call would reject.
          const result = await core.setLeader({
            to: sessionId,
            leader: args.leader === undefined ? null : args.leader,
            sender: caller,
            signal: deadline(exec),
            dryRun,
          });
          base.leader = str(result.leader);
          base.leaderTitle = str(result.leaderTitle);
          if (dryRun) {
            notes.push(`leader 将改为「${base.leader || base.leaderTitle || '—'}」，校验已通过（自指 / 成环 / 可寻址三条都过了），未写入。`);
          } else {
            base.level = Number.isFinite(result.level) ? result.level : base.level;
            persisted = result.persisted === true;
            // The roster the write landed in is a snapshot the Host rewrites
            // wholesale; a write that did not survive it must not be reported as
            // done. Re-read the row and compare the leader it actually carries.
            const afterLeader = await lookupRow(sessionId, caller.id).catch(() => undefined);
            if (str(afterLeader?.leader) !== base.leader) {
              return fail(
                'E_SETINFO_NOT_SAVED',
                `写 leader 之后回读不到这次改动：期望「${base.leader || '—'}」，回读到「${str(afterLeader?.leader) || '—'}」，花名册没有落盘。`,
              );
            }
            changed.push('leader');
            notes.push(`leader 已写并落盘（${str(result.before) || '—'} → ${base.leader || '—'}）。`);
          }
        } catch (error) {
          return fail('E_SETINFO_REFUSED', String((error && error.message) || error));
        }
      }
      if (changed.length > 0 && dryRun === false && persisted === false) {
        // 3.12.0 — the lock refusal names itself. "Not saved" alone leaves the
        // caller guessing whether to retry, and the 12-03 lesson was exactly
        // that a silent "wrote" hides a lost write.
        const blocked = core.rosterWriteBlocked;
        notes.push(typeof blocked?.code === 'string'
          ? `落盘被拒绝：花名册仍是旧值（${blocked.code}：${str(blocked.message)}）。`
          : '落盘未确认：花名册可能仍是旧值（回执 persisted: false）。');
      }
      return { ...base, persisted, changed, note: notes.length === 0 ? '没有可改的地方。' : notes.join(' ') };
    },
  }), { when: () => true });


  /**
   * Exact wall-clock readings, on demand.
   *
   * The per-turn line already answers "when is it now" for ordinary work, so
   * this tool exists for the cases that need seconds, an ISO stamp, or the
   * offset itself: cross-day arithmetic, log correlation, scheduling. It reads
   * the same pure formatter the injected line uses, so the two can never
   * disagree about the zone.
   */
  /**
   * The one place both write tools look a Session up: the full table (viewer-less,
   * archived included) plus the resolution the messaging tools already use.
   *
   * `includeSubagents: true` is explicit on purpose: a write tool must see the whole
   * table, or a subagent could never be renamed, re-led or removed again once the
   * listing defaulted to top-level rows only.
   */
  const lookupRow = async (reference, selfId) => {
    // 3.20.2: one listing, and no "is it running" question per row. The write
    // tools need the row (its title, level, leader, subs), not its activity —
    // `skipBusy` is what turns 326 host questions into zero, while the row shape
    // the five callers depend on stays exactly the same.
    const listed = await core.listSessions({ includeArchived: true, includeSubagents: true, limit: 500, skipBusy: true });
    const wanted = typeof reference === 'string' ? reference.trim() : '';
    const byId = wanted === '' ? undefined : listed.entries.find((entry) => entry.sessionId === wanted);
    if (byId !== undefined) return byId;
    const row = await core.resolveTarget(reference, { selfId, allowSelf: true });
    return listed.entries.find((entry) => entry.sessionId === row.sessionId);
  };

  const callerPresetOf = (exec) => presetOf({ agent: exec?.agent });

  ctx.tools.register(defineTool({
    name: 'mps_set_preset',
    description:
      'Change the preset a Session is recorded as running. Any Session may call this, but never on itself, never on an archived Session, and never on a Session whose turn is running. '
      + 'The ledger is append-only: this appends one `agent-preset/selected` event and touches nothing else — the header, the other '
      + 'events and the projection cache stay as they are. '
      + 'A Session that is live in this Host is written through the Host\'s own Session object (it owns the sequence counter), so the '
      + 'record changes immediately; a cold Session is written by appending one zstd frame to its ledger after a full frame scan and a byte backup. '
      + 'EFFECT: appending an event changes the RECORD, not the Agent that is running right now. A live Session keeps its current '
      + 'composition for the turn in progress — it takes effect the next time that Session is opened or the Host restarts; a cold Session '
      + 'takes effect when it is next opened. The reply states all three facts separately (recordChanged, liveNow, effective). '
      + 'If the cross-process lock fails to keep a third party out, that shows up as a warning from the post-write check plus '
      + '`recordChanged: false` — not as a failure: the reply reports the ledger honestly, but it does not tell the caller that '
      + 'someone else wrote to that file. '
      + 'Refused when: the target is the caller, the target is archived, the target is running a turn, or the '
      + 'ledger fails its frame check (nothing is written in that case). dry_run defaults to true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'Name (a unique substring is enough) or exact sessionId of the target Session.' },
        preset: { type: 'string', description: 'Target preset id, such as standard, cordis, temp.' },
        dry_run: { type: 'boolean', description: 'Defaults to true: report what would happen without writing. Pass false to write.' },
      },
      required: ['session', 'preset'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when the record was changed (or when a dry run found nothing in the way).' },
          code: { type: 'string', description: 'Failure code when ok is false.' },
          sessionId: { type: 'string' },
          title: { type: 'string', description: 'Session title as mps_list shows it.' },
          name: { type: 'string' },
          from: { type: 'string', description: 'Preset recorded before the call.' },
          to: { type: 'string', description: 'Preset requested.' },
          channel: { type: 'string', description: 'live (Host Session.append) or file (cold ledger frame) or none.' },
          applied: { type: 'boolean', description: 'False for a dry run, a no-change, or a failure.' },
          dryRun: { type: 'boolean', description: 'Echo of the dry_run argument. True means nothing was written.' },
          noChange: { type: 'boolean' },
          effective: { type: 'string', description: 'When the new preset takes effect: next-open.' },
          liveNow: { type: 'string', description: 'When the target is live and running, the preset it is still running this turn; empty otherwise.' },
          recordChanged: { type: 'boolean', description: 'The ledger record changed. Separate from whether the running Agent changed.' },
          seqBefore: { type: 'integer' },
          seqAfter: { type: 'integer' },
          maxSeq: { type: 'integer' },
          bytesAfter: { type: 'integer' },
          backupPath: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          tried: { type: 'array', items: { type: 'string' }, description: 'Where we looked for a backup root, when none was usable (3.20.6).' },
          warnings: { type: 'array', items: { type: 'string' } },
          message: { type: 'string', description: 'The human sentence. Everything machine-readable is a separate field above.' },
          note: { type: 'string' },
        },
        required: ['ok', 'sessionId', 'title', 'from', 'to', 'channel', 'applied', 'dryRun', 'noChange', 'effective', 'liveNow', 'recordChanged', 'seqBefore', 'seqAfter', 'steps', 'warnings', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok === false
          ? `mps_set_preset -> refused${value.code ? ` [${value.code}]` : ''}: ${value.message || value.note}`
            + '\n' + JSON.stringify(fieldsOf('preset', value))
          : `mps_set_preset -> ${value.title || value.name || value.sessionId}: ${value.from} => ${value.to} via ${value.channel}`
            + ` (applied=${value.applied}, recordChanged=${value.recordChanged}, seq ${value.seqBefore} -> ${value.seqAfter}, dryRun=${value.dryRun}).`
            + ` ${value.message || value.note}`
            + '\n' + JSON.stringify(fieldsOf('preset', value)),
      }],
    },
    async execute(args, exec) {
      const caller = senderOf(exec);
      const target = typeof args.session === 'string' ? args.session.trim() : '';
      const to = typeof args.preset === 'string' ? args.preset.trim() : '';
      const dryRun = args.dry_run !== false;
      const empty = { sessionId: '', title: '', name: '', from: '', to, channel: 'none', applied: false, dryRun, noChange: false, effective: 'next-open', liveNow: '', recordChanged: false, seqBefore: -1, seqAfter: -1, steps: [], warnings: [] };
      const fail = (code, note) => ({ ...empty, ok: false, code, note });

      if (!leaderManager(exec)) {
        return fail('E_PRESET_CALLER_NOT_ALLOWED', '只有领导会话（leader）能改别的会话的预设。');
      }
      if (target === '' || to === '') return fail('E_PRESET_UNKNOWN_SESSION', 'session 与 preset 都不能为空。');

      let entry;
      try {
        entry = await lookupRow(target, caller.id);
      } catch (error) {
        return fail('E_PRESET_UNKNOWN_SESSION', String(error && error.message || error));
      }
      if (entry === undefined) return fail('E_PRESET_UNKNOWN_SESSION', `找不到会话 "${target}"：请用 mps_list 里看到的名字或完整 sessionId。`);
      const sessionId = entry.sessionId;
      const base = { ...empty, sessionId, title: entry.title ?? entry.name ?? '', name: entry.name ?? '', from: entry.preset ?? '' };
      if (caller.id !== undefined && caller.id === sessionId) return { ...base, ok: false, code: 'E_PRESET_SELF', note: '不能改自己的预设：那会让本轮的工具面与 persona 不一致。' };
      if (entry.state === 'archived') return { ...base, ok: false, code: 'E_PRESET_ARCHIVED', note: '目标是已归档会话；归档行不可寻址，先取消归档。' };
      // The row's `busy` is a roster snapshot and goes stale the moment a turn
      // ends, so ask the live Agent instead. Refusing on a finished Session was
      // the whole reason a preset could not be switched for ten minutes.
      const running = await isRunningNow(entry);
      if (running !== false) {
        return {
          ...base,
          ok: false,
          code: 'E_PRESET_RUNNING',
          note: running === null
            ? '无法确认目标是否在跑（宿主 1.5 s 内没有答复）：按在跑处理，未写入任何字节，稍后重试。'
            : '目标正在跑一轮：中途换 persona 会让它在同一轮里精神分裂，等它空闲再改。',
        };
      }
      if (base.from === to) return { ...base, ok: true, noChange: true, applied: false, channel: 'none', steps: ['no-change'], note: `记录里本来就是 ${to}，未写入任何字节。` };

      // From here on the write path is shared with the Host route that serves
      // the user's click in the conversation header (see preset-apply.js): one
      // implementation, so the ledger cannot behave differently by entry point.
      return applyPreset({
        core,
        ctx,
        entry,
        sessionId,
        from: base.from,
        to,
        dryRun,
        callerLabel: caller.name ?? caller.id ?? '',
        home: dshHome(),
        warnings: [],
        running,
      });
    },
  }), { when: () => true });

  ctx.tools.register(defineTool({
    name: 'mps_remove',
    description:
      'Remove a subagent Session from its parent conversation, the way the `subagent-removal` skill does it: the child\'s '
      + '`subagent/catalog` event in the parent ledger is replaced IN PLACE with `plugin:x-removed/subagent-catalog` plus '
      + '`ignorable: true` (deleting the event would open a seq hole and the whole ledger would be refused), the child session '
      + 'directory is moved out, and the child id is cleared from workspace.json and the projection cache. '
      + 'The child\'s own ledger header (`origin: "subagent"` with a non-empty `parentSession`) is proof enough: when the '
      + 'parent has no `subagent/catalog` row for it, the removal still proceeds and the parent ledger is not rewritten at all. '
      + 'dry_run defaults to true and writes nothing. Refused when: the target is not a subagent, the target or its parent is '
      + 'running, the parent ledger fails its frame check, or the id is unknown. A second call reports alreadyRemoved instead '
      + 'of doing the work twice. Any failure rolls every step back byte-exactly. Any Session may call this — the gate is the target and its parent, never the caller. '
      + 'Backups land under `$DSH_MERU_BACKUP_ROOT`, else `<DSH_HOME>/dsh-zhou/backup`; with neither set the call is refused '
      + '(`E_BACKUP_ROOT_UNKNOWN`) and nothing is deleted, because a deletion without a rollback point is worse than a refusal. '
      + 'Backups written by releases up to 3.20.5 (573.8 MB at the time of writing) stay where they are, at '
      + '`%USERPROFILE%\\Meru\\WorkSpace\\Seek\\Plugins\\cangku\\backup`: not migrated, not deleted — that tree also holds, '
      + 'inside the `*_subagent-purge` directories, the only surviving copy of every subagent directory a removal moved out. '
      + 'Any future cleanup must decide from the `SHA256SUMS.txt` / `REPORT.txt` contents of each directory, never from its name.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        subagent_id: { type: 'string', description: 'Exact sessionId of the subagent Session (from mps_list, origin=subagent).' },
        dry_run: { type: 'boolean', description: 'Defaults to true: report the plan without touching anything.' },
      },
      required: ['subagent_id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          code: { type: 'string' },
          sessionId: { type: 'string' },
          parentSessionId: { type: 'string' },
          dryRun: { type: 'boolean', description: 'Echo of the dry_run argument. True means nothing was written.' },
          alreadyRemoved: { type: 'boolean' },
          applied: { type: 'boolean' },
          catalogEntries: { type: 'integer' },
          neutralized: { type: 'integer' },
          frames: { type: 'integer' },
          events: { type: 'integer' },
          ledgerBytes: { type: 'integer', description: 'Size of the parent ledger on disk (3.20.4). Reported even when nothing is written.' },
          estimatedPeakBytes: { type: 'integer', description: 'Rough peak memory of the rebuild, ledgerBytes x 20 (3.20.4). An estimate for the sentence, not a budget.' },
          backupPath: { type: 'string' },
          dirMovedTo: { type: 'string' },
          verified: { type: 'boolean' },
          steps: { type: 'array', items: { type: 'string' } },
          tried: { type: 'array', items: { type: 'string' }, description: 'Where we looked for a backup root, when none was usable (3.20.6).' },
          warnings: { type: 'array', items: { type: 'string' } },
          message: { type: 'string', description: 'The human sentence. Everything machine-readable is a separate field above.' },
          note: { type: 'string' },
        },
        required: ['ok', 'sessionId', 'parentSessionId', 'dryRun', 'alreadyRemoved', 'applied', 'catalogEntries', 'neutralized', 'ledgerBytes', 'estimatedPeakBytes', 'steps', 'warnings', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: (value.ok === false
          ? `mps_remove -> refused${value.code ? ` [${value.code}]` : ''}: ${value.message || value.note}`
          : `mps_remove -> ${value.sessionId} (parent ${value.parentSessionId || '?'}): dryRun=${value.dryRun}, applied=${value.applied}, `
            + `alreadyRemoved=${value.alreadyRemoved}, neutralized=${value.neutralized}${value.backupPath ? `, backup=${value.backupPath}` : ''}. ${value.message || value.note}`)
          + '\n' + JSON.stringify(fieldsOf('remove', value)),
      }],
    },
    async execute(args, exec) {
      const caller = senderOf(exec);
      const childId = typeof args.subagent_id === 'string' ? args.subagent_id.trim() : '';
      const dryRun = args.dry_run !== false;
      const empty = { sessionId: childId, parentSessionId: '', dryRun, alreadyRemoved: false, applied: false, catalogEntries: 0, neutralized: 0, ledgerBytes: 0, estimatedPeakBytes: 0, steps: [], warnings: [] };
      const fail = (code, note) => ({ ...empty, ok: false, code, note });

      if (!leaderManager(exec)) {
        return fail('E_RM_CALLER_NOT_ALLOWED', '只有领导会话（leader）能移除子智能体。');
      }
      if (childId === '') return fail('E_RM_SESSION_MISSING', 'subagent_id 不能为空：给一个 mps_list 里 origin=subagent 的完整 sessionId。');

      // 3.20.2: no `skipBusy` here means 163 host questions just to find two rows;
      // the two that matter get asked directly, right below.
      const listed = await core.listSessions({ includeArchived: true, includeSubagents: true, limit: 500, skipBusy: true });
      const child = listed.entries.find((entry) => entry.sessionId === childId);
      if (child === undefined) return fail('E_RM_SESSION_MISSING', `找不到会话 ${childId}：id 打错，或它已经被移除。`);
      if (child.origin !== 'subagent' && (child.parent ?? '') === '') {
        return fail('E_RM_NOT_SUBAGENT', `${childId} 不是子智能体（origin=${child.origin}, parent 为空）；本工具只处理子智能体会话。`);
      }
      const parentId = child.parent !== '' ? child.parent : child.leader;
      if (typeof parentId !== 'string' || parentId === '') return fail('E_RM_NOT_SUBAGENT', `${childId} 找不到父会话。`);
      // 0.5.0: destructive branches treat "unknown" as busy — refusing a
      // removal is cheap, deleting a Session mid-turn is not.
      const childRunning = await isRunningNow({ sessionId: childId, busy: child.busy });
      if (childRunning !== false) {
        return fail('E_RM_RUNNING', childRunning === null
          ? '无法确认目标是否在跑（宿主 1.5 s 内没有答复）：按在跑处理，未改动任何字节，稍后重试。'
          : '目标正在跑：先等它这一轮结束。');
      }
      const parent = listed.entries.find((entry) => entry.sessionId === parentId);
      const parentRunning = await isRunningNow({ sessionId: parentId, busy: parent?.busy });
      if (parentRunning !== false) {
        return fail('E_RM_PARENT_RUNNING', parentRunning === null
          ? '无法确认父会话是否在跑（宿主 1.5 s 内没有答复）：它可能在写这份账本，按在跑处理，未改动任何字节。'
          : '父会话正在跑：它可能还在写这份账本，先等它空闲。');
      }

      const home = dshHome();
      const parentCwd = typeof parent?.cwd === 'string' ? parent.cwd : '';
      const planned = planSubagentRemoval({ home, childId, parentId, parentCwd });
      if (planned.ok !== true) {
        return { ...empty, parentSessionId: parentId, ok: false, code: planned.code, note: planned.reason };
      }
      const plan = planned.plan;
      if (plan.ok !== true) return { ...empty, parentSessionId: parentId, ok: false, code: plan.code, note: plan.reason };

      // 3.20.4: say what the rebuild costs before it happens. The numbers are
      // always reported; the sentence only appears once the ledger is big
      // enough to be worth a warning. Nothing is blocked at any size — a user
      // who cannot delete what they asked to delete is a worse failure.
      const cost = removalCost(plan.ledgerBytes ?? 0);
      const costFields = { ledgerBytes: cost.ledgerBytes, estimatedPeakBytes: cost.estimatedPeakBytes };
      const costSentence = cost.sentence;
      const base = {
        ...empty,
        sessionId: childId,
        parentSessionId: plan.parentSessionId ?? parentId,
        alreadyRemoved: plan.alreadyRemoved === true,
        catalogEntries: plan.catalogEntries ?? 0,
        frames: plan.frames ?? 0,
        events: plan.events ?? 0,
        ...costFields,
      };
      if (plan.alreadyRemoved === true) {
        return { ...base, ok: true, applied: false, steps: ['plan'], note: '这个子智能体已经被移除过（catalog 里只剩已中和的那条），不会再动它。' };
      }
      if (dryRun) {
        return { ...base, ok: true, applied: false, steps: ['plan', 'dry-run'], note: `预演：父账本 ${plan.frames} 帧 / ${plan.events} 条事件，将把 ${plan.catalogEntries} 条 catalog 记录中和成 x-removed、移走子目录、清掉 registry 引用（workspace ${plan.registryHits?.workspace ?? 0} 处、projcache ${plan.registryHits?.projcache ?? 0} 个文件）。${costSentence}` };
      }
      const backupHome = backupRootResult();
      if (backupHome.ok !== true) {
        return { ...base, ok: false, code: backupHome.code, tried: backupHome.tried, steps: ['plan', 'backup-root'], note: backupHome.message };
      }
      const removal = applySubagentRemoval({ plan, childId, home, backupRoot: backupHome.root });
      const outcome = removal.ok === true ? removal.outcome : removal;
      if (outcome.ok !== true) {
        return { ...base, ok: false, code: outcome.code, backupPath: outcome.backupPath ?? '', steps: ['plan', 'backup', 'neutralize', 'move-dir', 'registry', 'rollback'], note: outcome.reason ?? '失败并已回滚。' };
      }
      return {
        ...base,
        ok: true,
        applied: true,
        neutralized: outcome.catalogNeutralized ?? 0,
        backupPath: outcome.backupPath ?? '',
        dirMovedTo: outcome.dirMovedTo ?? '',
        verified: outcome.verified === true,
        steps: ['plan', 'backup', 'neutralize', 'move-dir', 'registry', 'verify'],
        note: `已移除：catalog 中和 ${outcome.catalogNeutralized ?? 0} 条，子目录移到 ${outcome.dirMovedTo ?? '(已移走)'}，registry 引用已清（${outcome.verified === true ? '复核通过' : '复核有警告'}）。回滚用备份 ${outcome.backupPath ?? ''}。${costSentence}`,
      };
    },
  }), { when: () => true });

  // ---- the way out of the cleanup table -----------------------------------
  // The sweep only touches Sessions that are in `storages/temp-pending.json`.
  // This tool is how a Session takes itself out of it: no deletion, no
  // archiving, just "do not clean me up".
  ctx.tools.register(defineTool({
    name: 'mps_keep',
    description:
      'Take a Session out of the automatic cleanup table (`storages/temp-pending.json`). '
      + 'Only Sessions in that table are ever cleaned up, so this is the way to say "keep this one": '
      + 'it removes the entry — nothing is deleted and nothing is archived. '
      + 'Being absent from the table is not an error: the answer then is listed=false with a note.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Session id (完整 id, not a title fragment).' },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'The table could be read and rewritten.' },
          sessionId: { type: 'string', description: 'The Session that was asked about.' },
          removed: { type: 'boolean', description: 'An entry was removed by this call.' },
          listed: { type: 'boolean', description: 'The Session was in the table before the call.' },
          note: { type: 'string' },
        },
        required: ['ok', 'sessionId', 'removed', 'listed', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.sessionId}: ${value.listed ? (value.removed ? '已移出待清理表。' : '在表里，但没能移出。') : '不在待清理表里。'}`,
      }],
    },
    async execute(args) {
      const file = pendingPath(dshHome());
      const before = await readPending(file);
      const listed = isPending(before.entries, args.sessionId);
      if (!listed) {
        return {
          ok: before.ok === true,
          sessionId: args.sessionId,
          removed: false,
          listed: false,
          note: before.ok === true
            ? '不在待清理表里：这个会话本来就不会被自动清理。'
            : `待清理表无法读取（${before.reason}），什么都做不了。`,
        };
      }
      const outcome = await removePending(file, args.sessionId);
      return {
        ok: outcome.ok === true,
        sessionId: args.sessionId,
        removed: outcome.removed === true,
        listed: true,
        note: outcome.ok === true
          ? '已移出待清理表：这个会话不会被自动清理或归档。'
          : `写待清理表失败：${outcome.error ?? outcome.reason ?? 'unknown'}`,
      };
    },
  }));

  // ---- the way into the cleanup table --------------------------------------
  // The counterpart of `mps_keep`: put a Session in `storages/temp-pending.json`
  // so the sweep may archive it once it has been idle long enough. Nothing else
  // about the Session changes — the preset stays, the history stays.
  ctx.tools.register(defineTool({
    name: 'mps_temp',
    description:
      'Put a Session into the automatic cleanup table (`storages/temp-pending.json`) with reason `manual`, '
      + 'optionally with its own idle threshold in minutes. Only the table is written: the Session keeps its '
      + 'preset and its history, and nothing is archived by this call. Listing an already listed Session is '
      + 'not an error (action=already_listed) and does not move its deadline. Use `mps_keep` to undo it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Session id (完整 id, not a title fragment).' },
        minutes: {
          type: 'number',
          description: 'Optional idle threshold for this one Session, in minutes; overrides `temp-sweep.json` idleHours (which is in hours).',
        },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'The table could be read and rewritten.' },
          code: { type: 'string', description: 'Failure code when ok is false: E_TEMP_ARGS, E_TEMP_UNKNOWN_SESSION, or E_TEMP_NOT_SAVED.' },
          sessionId: { type: 'string', description: 'The Session that was asked about.' },
          action: { type: 'string', description: 'listed, already_listed, or none when the call failed.' },
          pending: {
            type: 'object',
            additionalProperties: false,
            properties: {
              addedAt: { type: 'number', description: 'Epoch ms the entry was first created.' },
              reason: { type: 'string', description: 'preset-temp, is-temp, manual, or subagent.' },
              minutes: { type: 'number', description: 'Per-entry idle threshold, when one was given.' },
            },
            required: ['addedAt', 'reason'],
          },
          note: { type: 'string' },
        },
        required: ['ok', 'sessionId', 'action', 'note'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok === true
          ? `${value.sessionId}: ${value.action === 'listed' ? '已加入待清理表' : '本来就在待清理表里'}`
            + `（${value.pending?.reason ?? 'manual'}${value.pending?.minutes === undefined ? '' : `，${value.pending.minutes} 分钟`}）。`
          : `${value.sessionId}: 没能加入待清理表（${value.code ?? 'unknown'}）。${value.note}`,
      }],
    },
    async execute(args, exec) {
      const caller = senderOf(exec);
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
      const empty = { ok: false, code: '', sessionId, action: 'none', note: '' };
      if (sessionId === '') return { ...empty, code: 'E_TEMP_ARGS', note: 'sessionId 不能为空：请用 mps_list 里看到的完整 sessionId。' };
      let minutes;
      if (args.minutes !== undefined) {
        if (typeof args.minutes !== 'number' || !Number.isFinite(args.minutes) || args.minutes <= 0) {
          return { ...empty, code: 'E_TEMP_ARGS', note: 'minutes 必须是正数（单位：分钟）；不传就沿用 temp-sweep.json 的 idleHours。' };
        }
        minutes = Math.round(args.minutes);
      }
      let entry;
      try {
        entry = await lookupRow(sessionId, caller.id);
      } catch (error) {
        return { ...empty, code: 'E_TEMP_UNKNOWN_SESSION', note: String((error && error.message) || error) };
      }
      if (entry === undefined) {
        return { ...empty, code: 'E_TEMP_UNKNOWN_SESSION', note: `找不到会话 "${sessionId}"：请用 mps_list 里看到的完整 sessionId。` };
      }
      const target = entry.sessionId;
      // A subagent keeps its own reason: the sweep removes subagents and
      // archives everything else, and that difference must not be lost because
      // somebody also called `mps_temp` on it.
      const reason = entry.origin === 'subagent' ? 'subagent' : 'manual';
      const file = pendingPath(dshHome());
      const before = await readPending(file);
      const listed = isPending(before.entries, target);
      const outcome = await addPending(file, { sessionId: target, reason, minutes });
      if (outcome.ok !== true) {
        return { ok: false, code: 'E_TEMP_NOT_SAVED', sessionId: target, action: 'none', note: `写待清理表失败：${outcome.error ?? outcome.reason ?? 'unknown'}` };
      }
      const kept = outcome.entry ?? { addedAt: Date.now(), reason, minutes };
      const pending = { addedAt: kept.addedAt, reason: kept.reason };
      if (kept.minutes !== undefined) pending.minutes = kept.minutes;
      return {
        ok: true,
        code: '',
        sessionId: target,
        action: listed ? 'already_listed' : 'listed',
        pending,
        note: listed
          ? '本来就在待清理表里：没有移动截止时间，只更新了这一次给出的阈值。'
          : '已加入待清理表：闲置超过阈值后会被自动清理（子智能体会被移除，其它会话会被归档）。',
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'mps_now',
    description:
      'Read the exact current time: local wall clock, UTC offset, ISO 8601 stamp, weekday, and epoch milliseconds. '
      + 'Call it when you need an exact time or a cross-day calculation. In ordinary conversation the context already '
      + 'carries one line with the current local time, so you do not need to call it for that.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          local: { type: 'string', description: 'Local wall clock, YYYY-MM-DD HH:mm:ss.' },
          offset: { type: 'string', description: 'UTC offset of that clock, such as +08:00.' },
          iso: { type: 'string', description: 'The same instant as ISO 8601 with its offset.' },
          weekday: { type: 'string', description: 'Weekday in Chinese, such as 周六.' },
          epochMs: { type: 'integer', description: 'Milliseconds since the Unix epoch.' },
        },
        required: ['local', 'offset', 'iso', 'weekday', 'epochMs'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `mps_now: ${value.local} ${value.offset} (${value.weekday}), ISO ${value.iso}, epoch ${value.epochMs}`,
      }],
    },
    execute() {
      const instant = new Date();
      return clockReadings(instant.getTime(), localOffsetMinutes(instant));
    },
  }), { when: () => true });

  // ---- mailbox -----------------------------------------------------------
  // A generic reader for whatever mailbox the deployment configured: this
  // plugin ships no endpoint, no credential and no service name. The contract
  // and the layering live in `chief/mail.js`; the tool is only the surface.
  ctx.tools.register(defineTool({
    name: 'mps_mail',
    description:
      'Read the configured mailbox. Call it with no arguments to list the newest messages, '
      + 'with `unread: true` for only the ones never opened, and with `id` to read one message in full '
      + '(reading it is what marks it read on the mailbox side). '
      + 'Where the mailbox lives is configuration, not code: the plugin row config, then '
      + '<DSH_HOME>/dsh-zhou/mail.json ({"base":"https://…","token":"…"}), then MERU_MAIL_BASE / MERU_MAIL_TOKEN. '
      + 'With nothing configured the call fails with E_MAIL_NOT_CONFIGURED and touches nothing. '
      + 'It only reads: it cannot send, delete, or change a message.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Message id to read in full. Omit to list.' },
        unread: { type: 'boolean', description: 'List only messages never read. Defaults to false.' },
        limit: { type: 'integer', description: `How many messages to list, 1-${MAIL_LIMIT_MAX}. Defaults to 10.` },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'False when the mailbox refused or could not be reached.' },
          code: { type: 'string', description: 'Stable refusal code on failure; empty on success.' },
          message: { type: 'string', description: 'One sentence: what failed, or empty.' },
          count: { type: 'integer', description: 'How many messages the listing carries.' },
          retentionDays: { type: 'integer', description: 'How long the mailbox keeps a message.' },
          messages: {
            type: 'array',
            description: 'Listing, newest first.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                from: { type: 'string', description: 'The real sender, taken from the From header when there is one.' },
                forwardedFrom: { type: 'string', description: 'Which mailbox forwarded this copy, when the envelope names it; empty otherwise.' },
                envelopeFrom: { type: 'string', description: 'Envelope sender as received; a forwarder rewrites this.' },
                to: { type: 'string' },
                subject: { type: 'string' },
                receivedAt: { type: 'string' },
                snippet: { type: 'string' },
                size: { type: 'integer' },
                readAt: { type: 'string' },
              },
              required: ['id', 'from', 'forwardedFrom', 'envelopeFrom', 'to', 'subject', 'receivedAt', 'snippet', 'size', 'readAt'],
            },
          },
          mail: {
            type: 'object',
            additionalProperties: false,
            description: 'The one message, on a read.',
            properties: {
              id: { type: 'string' },
              from: { type: 'string', description: 'The real sender, taken from the From header when there is one.' },
              forwardedFrom: { type: 'string', description: 'Which mailbox forwarded this copy, when the envelope names it; empty otherwise.' },
              envelopeFrom: { type: 'string', description: 'Envelope sender as received; a forwarder rewrites this.' },
              to: { type: 'string' },
              subject: { type: 'string' },
              receivedAt: { type: 'string' },
              text: { type: 'string' },
              html: { type: 'string' },
              readAt: { type: 'string' },
              attachments: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    filename: { type: 'string' },
                    type: { type: 'string' },
                    size: { type: 'integer' },
                  },
                  required: ['filename', 'type', 'size'],
                },
              },
            },
            required: ['id', 'from', 'forwardedFrom', 'envelopeFrom', 'to', 'subject', 'receivedAt', 'text', 'html', 'readAt', 'attachments'],
          },
        },
        required: ['ok', 'code', 'message'],
      },
      render: (_args, value) => {
        if (value.ok !== true) return [{ type: 'text', text: `mps_mail: ${value.code} — ${value.message}` }];
        if (value.mail !== undefined) {
          const one = value.mail;
          const attachments = one.attachments.length === 0
            ? ''
            : `\n附件：${one.attachments.map((item) => `${item.filename} (${item.size} B)`).join(', ')}`;
          const forward = one.forwardedFrom === ''
            ? ''
            : `\n转自: ${one.forwardedFrom}`;
          return [{
            type: 'text',
            text: `主题: ${one.subject}\n发件人: ${one.from}${forward}\n收件人: ${one.to}\n时间: ${one.receivedAt}\n\n${one.text}${attachments}`,
          }];
        }
        if (value.count === 0) return [{ type: 'text', text: 'mps_mail: 没有邮件' }];
        const lines = value.messages.map((row) => {
          const forward = row.forwardedFrom === '' ? '' : `（转自 ${row.forwardedFrom}）`;
          return `● ${row.receivedAt}  ${row.readAt === '' ? '未读 ' : ''}${row.subject}\n  ${row.from}${forward}  id=${row.id}\n  ${row.snippet.replace(/\s+/g, ' ').slice(0, 120)}`;
        });
        return [{ type: 'text', text: `${value.count} 封（保留 ${value.retentionDays} 天）\n\n${lines.join('\n')}` }];
      },
    },
    async execute(args) {
      const settings = await readMailConfig({ home: dshHome(), config: core.config.mail });
      const outcome = typeof args.id === 'string' && args.id.trim() !== ''
        ? await mailRead(settings, args.id)
        : await mailList(settings, { limit: args.limit, unread: args.unread === true });
      if (outcome.ok !== true) {
        return { ok: false, code: outcome.code, message: outcome.message };
      }
      if (outcome.message !== undefined) {
        const one = outcome.message;
        return { ok: true, code: '', message: '', mail: { ...one, id: one.id } };
      }
      return {
        ok: true,
        code: '',
        message: '',
        count: outcome.count,
        retentionDays: outcome.retentionDays,
        messages: outcome.messages,
      };
    },
  }), { when: () => true });

  // ---- session memo ------------------------------------------------------
  // One small file per Session, injected at the front of that Session's own
  // system prompt. This tool is the only way to write it, and it replaces the
  // whole file every time: a partial edit would let a stale line survive a
  // decision the Session has already made.
  ctx.tools.register(defineTool({
    name: 'mps_memo',
    description:
      'Read or replace your own session memo: the small Markdown file '
      + '(\\<DSH_HOME>/memo/\\<your sessionId>.md) that is injected into your system prompt at the front of every turn. '
      + 'Every reply (read or write) starts with a WHOLE-REPLY HEADER block, in this fixed order: `sessionId`, `name` (your title), '
      + '`description`, `leader`, `subs`, `positions` — this is where "who am I" lives now, so you do not need a separate tool for it. '
      + 'Call it with no argument to read the current file. Call it with `content` to replace the WHOLE file. '
      + '`name` / `description` / `leader` / `positions` edit your own roster row in the same call (see `mps_set_info` for the rules on each: '
      + '`name` goes through the Host title service and needs this Session to be live; `leader` is derived and may not point at yourself or close a loop; '
      + '`positions` is ONE string for now, at most 64 characters). Giving only those and no `content` changes the row and leaves the memo file alone. '
      + 'The file has exactly four sections, in this order and with these headings: `## 我是谁` (<=260 B), '
      + '`## 我在做什么` (<=360 B), `## 固定流程` (<=1150 B), `## 常联系` (<=350 B). The whole file is <=2000 B, '
      + '<=32 lines, <=160 B per line; past 1700 B it still writes but the injected block carries a warning. '
      + 'The write is validated BEFORE anything is saved: an over-budget or wrongly-shaped memo is refused with a code '
      + '(E_MEMO_TOO_LONG / E_MEMO_TOO_MANY_LINES / E_MEMO_LINE_TOO_LONG / E_MEMO_BAD_SHAPE) and the file on disk is '
      + 'left exactly as it was - nothing is trimmed for you, so delete what you no longer need and write again. '
      + '`dry_run: true` validates without writing. Status words on a `## 我在做什么` line are [进行] [等谁] [卡住] [待验]; '
      + 'the plugin itself only ever edits one of those words to [完成] when the matching task is closed. '
      + 'A read returns `hash`; pass it back as `expected_hash` on the write to make the write conditional — if the file '
      + 'changed in between (another Session or another process edited it) the write is refused with E_MEMO_CONFLICT, '
      + 'nothing is replaced, and `currentText` carries the version that won so you can merge the two instead of guessing. '
      + 'Omitting it keeps the write unconditional.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: { type: 'string', description: 'The complete new file, including all four headings. Omit to read the current memo.' },
        name: { type: 'string', description: 'Also rename this Session (its own row): the new display title. Goes through the Host title service; needs this Session live.' },
        description: { type: 'string', description: 'Also rewrite this Session\'s roster description: 1..200 characters, or "" to clear it.' },
        leader: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Also re-point this Session\'s leader (title or exact sessionId; null clears it and makes this row a root).',
        },
        positions: { type: 'string', description: 'Also set this Session\'s seat: ONE string, at most 64 characters; "" clears it.' },
        dry_run: { type: 'boolean', description: 'Validate only; write nothing. Defaults to false.' },
        expected_hash: {
          // Nullable, spelled the only way the DSH value-schema compiler takes it
          // (an array `type` makes the whole preset fail to register).
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'The `hash` a previous read returned. When given, the write is refused with E_MEMO_CONFLICT if the file changed since that read (null means "I read it as absent"); nothing is written. Two Sessions editing one memo must not silently overwrite each other.',
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when the memo is valid (and, without dry_run, was written).' },
          written: { type: 'boolean', description: 'True when the file was replaced by this call.' },
          dryRun: { type: 'boolean' },
          sessionId: { type: 'string' },
          path: { type: 'string', description: 'Absolute path of the memo file.' },
          bytes: { type: 'integer', description: 'UTF-8 bytes of the memo (of the candidate text on a dry run).' },
          soft: { type: 'boolean', description: 'True when the memo is at or past the 1700 B soft limit.' },
          code: { type: 'string', description: 'Empty on success; otherwise the stable refusal code.' },
          message: { type: 'string', description: 'One sentence: what was written, or why it was refused.' },
          content: { type: 'string', description: 'On a read (no `content` given), the whole current file; empty otherwise.' },
          hash: { type: 'string', description: 'sha256 of the file as it is now (on a read), or as it was written (on a write). Empty when there is no file. Pass it back as `expected_hash` to make the next write conditional.' },
          currentText: { type: 'string', description: 'On E_MEMO_CONFLICT only: the text that is on disk now — the version that won. Merge your change into it and write again with `hash` passed as `expected_hash`; empty otherwise.' },
          header: { type: 'string', description: 'The reply header block: sessionId, name, description, leader, subs, positions, one per line, in that order.' },
          row: { type: 'array', items: { type: 'string' }, description: 'Roster fields this call also wrote on the caller\'s own row: name, description, leader, positions.' },
          sections: {
            type: 'array',
            description: 'Bytes used (and the budget) of each of the four sections.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                heading: { type: 'string' },
                bytes: { type: 'integer' },
                budget: { type: 'integer' },
              },
              required: ['heading', 'bytes', 'budget'],
            },
          },
        },
        required: ['ok', 'written', 'dryRun', 'sessionId', 'path', 'bytes', 'soft', 'code', 'message', 'content', 'sections', 'hash', 'currentText', 'header', 'row'],
      },
      render: (_args, value) => [{ type: 'text', text: renderMemo(value) }],
    },
    // Async since 3.27.0: the same call may rewrite the caller's own roster row.
    async execute(args, exec) {
      const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
      const target = sessionId === '' ? '' : memoPath(sessionId);
      const base = {
        ok: false,
        written: false,
        dryRun: args.dry_run === true,
        sessionId,
        path: target,
        bytes: 0,
        soft: false,
        code: '',
        message: '',
        content: '',
        sections: [],
        hash: '',
        currentText: '',
        header: '',
        row: [],
      };
      if (sessionId === '') {
        return { ...base, code: 'E_MEMO_NO_SESSION', message: 'mps_memo needs the calling Session; this Host did not report one.' };
      }
      const wants = (key) => (key === 'leader'
        ? Object.prototype.hasOwnProperty.call(args, 'leader')
        : typeof args[key] === 'string');
      const rowChanged = [];
      const rowNotes = [];
      // Row edits run before any early return, in both modes: the leader asked
      // for one tool that reads the memo AND edits the caller's own row.
      for (const key of ['name', 'description', 'leader', 'positions']) {
        if (!wants(key)) continue;
        const outcome = await editOwnRow({ core, ctx, sessionId, key, value: args[key], dryRun: base.dryRun, lookupRow, rename: renameLiveSession });
        if (outcome.ok !== true) {
          base.header = memoHeaderText(sessionId, outcome.row);
          return { ...base, code: outcome.code, message: outcome.message };
        }
        if (outcome.changed === true) rowChanged.push(key);
        if (typeof outcome.note === 'string' && outcome.note !== '') rowNotes.push(outcome.note);
        base.header = memoHeaderText(sessionId, outcome.row);
      }
      if (base.header === '') {
        const self = await lookupRow(sessionId, sessionId).catch(() => undefined);
        base.header = memoHeaderText(sessionId, self);
      }
      base.row = rowChanged;
      if (typeof args.content !== 'string' && rowChanged.length > 0) {
        // Row-only call: the memo file is not read, not validated and not touched.
        return {
          ...base,
          ok: true,
          message: [...rowNotes, 'memo 文件未动（只改了自己的名册行）。'].join(' '),
        };
      }
      // Read mode: `content` omitted.
      if (typeof args.content !== 'string') {
        const read = readMemoFile(sessionId, (message) => memoWarn(ctx, message));
        if (read.status === 'absent') {
          return { ...base, ok: true, message: `no memo yet at ${target}; pass \`content\` with the four sections to create one (a new Session normally gets the empty template automatically).` };
        }
        if (read.status !== 'ok') {
          return { ...base, code: 'E_MEMO_UNREADABLE', message: `the memo at ${target} could not be read; it is treated as empty for this Session.` };
        }
        const checked = validateMemo(read.text);
        const sections = (checked.ok === true ? checked.parsed : parseMemo(read.text)).sections
          ?? checked.sections
          ?? [];
        return {
          ...base,
          ok: true,
          bytes: byteLength(read.text),
          soft: byteLength(read.text) >= MEMO_LIMITS.softBytes,
          content: read.text,
          hash: read.hash,
          message: checked.ok === true
            ? `memo at ${target}: ${byteLength(read.text)} of ${MEMO_LIMITS.totalBytes} B.`
            : `memo at ${target} is on disk but does not validate (${checked.code}); it is injected as written (cut at ${MEMO_LIMITS.totalBytes} B if the file is over budget).`,
          sections: sections.map((section) => ({ heading: section.heading, bytes: section.bytes, budget: section.budget })),
        };
      }
      // 2.9.4: a value that is neither a hash string nor `null` is not something a
      // read handed back. Refuse it here rather than normalizing it to `undefined`
      // below, which would turn a caller's mistake into an unconditional write that
      // silently replaces whoever wrote in between. The tool returns the failure
      // instead of throwing: every tool reports problems structurally.
      if (args.expected_hash !== undefined && args.expected_hash !== null
        && (typeof args.expected_hash !== 'string' || args.expected_hash === '')) {
        return {
          ...base,
          code: 'E_MEMO_BAD_ARG',
          message: `expected_hash must be the hash string a read returned, or null meaning "I read it as absent"; got ${describeExpectedHash(args.expected_hash)}.`,
        };
      }
      // The file format is `\n`; a CRLF paste is the same memo, not a different one.
      const text = args.content.replace(/\r\n/gu, '\n');
      const checked = validateMemo(text);
      if (checked.ok !== true) {
        return {
          ...base,
          bytes: byteLength(text),
          code: checked.code,
          message: checked.message,
          sections: checked.sections ?? [],
        };
      }
      if (base.dryRun) {
        return {
          ...base,
          ok: true,
          bytes: checked.bytes,
          soft: checked.soft,
          message: `dry run: the memo is valid (${checked.bytes} of ${MEMO_LIMITS.totalBytes} B); nothing was written.`,
          sections: checked.parsed.sections.map((section) => ({ heading: section.heading, bytes: section.bytes, budget: section.budget })),
        };
      }
      // Conditional write (2.9.1): `expected_hash` is what the caller read. A
      // missing key means "unconditional" — a Session writing its own memo alone
      // should not have to round-trip; a caller that DID read passes the hash back
      // and gets E_MEMO_CONFLICT instead of silently replacing someone's edit.
      const expectedHash = typeof args.expected_hash === 'string'
        ? args.expected_hash
        : (args.expected_hash === null ? null : undefined);
      const written = writeMemoFile(sessionId, text, { expectedHash });
      if (written.ok !== true) {
        return {
          ...base,
          code: written.code,
          message: written.message,
          bytes: byteLength(text),
          hash: written.currentHash ?? '',
          currentText: written.currentText ?? '',
        };
      }
      return {
        ...base,
        ok: true,
        written: true,
        bytes: checked.bytes,
        soft: checked.soft,
        hash: written.hash,
        message: `memo written: ${checked.bytes} of ${MEMO_LIMITS.totalBytes} B${checked.soft ? ` (past the ${MEMO_LIMITS.softBytes} B soft limit - delete what you no longer need)` : ''}.`,
        sections: checked.parsed.sections.map((section) => ({ heading: section.heading, bytes: section.bytes, budget: section.budget })),
      };
    },
  }), { when: () => core.config?.memo !== false });

}


/**
 * Tool bodies return the service value as-is.
 *
 * `defineTool` projects every result onto the tool's declared `output.schema`
 * before the registry sees it, so there is no hand-maintained key list here
 * that could drift away from the schema — the failure mode that once made
 * `mps_send` and `mps_read` report an error after their side effect had already
 * happened.
 */

/** Render the `mps_list` roster as a compact table the model can read directly. */
function renderList(value) {
  const lines = [`Sessions: ${value.shown} of ${value.total} row(s) shown.`];
  // Only set when the installed build is behind the working copy, so a normal
  // listing stays one line of header and this never becomes background noise.
  if (typeof value.installDrift === 'string' && value.installDrift !== '') {
    lines.push(value.installDrift.replace(/^\n/, ''));
  }
  const full = value.full === true;
  for (const row of value.entries) {
    // `level` is no longer published (1.3.4), so the chain is read off `leader`:
    // "" (or a defensive null) means the row is a tree root.
    const chain = (row.leader ?? '') === ''
      ? 'root, reports to nobody'
      : `reports to ${row.leader}`;
    const subs = (row.subordinates ?? []).length > 0 ? `; below it: ${row.subordinates.join(', ')}` : '';
    const counted = row.subs !== undefined && row.subs.total > 0
      ? `; ${row.subs.total} direct${row.subs.busy > 0 ? ` (${row.subs.busy} running)` : ''}${row.subs.unknown > 0 ? ` (${row.subs.unknown} unknown)` : ''}`
      : '';
    // A subagent row only shows up when the caller passed include_subagents:true;
    // when it does, it is drawn under the conversation that spawned it (same
    // parent, same indentation as the graph).
    const indent = row.origin === 'subagent' ? '  └ ' : '- ';
    const kind = row.origin === 'subagent' ? ' subagent' : '';
    const activity = row.lastActivityAt === '' ? 'unknown' : row.lastActivityAt;
    // 0.5.0: a row the Host did not answer for reads `?` — not "(running)" and
    // not silent, because silence is what used to look like "known idle".
    const running = row.busy === true ? ' (running)' : (row.busyStale === true ? ' (?)' : '');
    const runningShort = row.busy === true ? '; running' : (row.busyStale === true ? '; unknown' : '');
    if (full) {
      // One block per Session: a long cwd or description wraps on its own line
      // instead of being clipped mid-string by the terminal.
      lines.push(`${row.origin === 'subagent' ? '  └' : '▸'} ${row.name}`);
      lines.push(`    preset: ${row.preset}${kind}${running}`);
      lines.push(`    session: ${row.sessionId}`);
      lines.push(`    ${chain}${counted}${subs}`);
      lines.push(`    cwd: ${row.cwd || '(unknown)'}`);
      lines.push(`    last activity: ${activity}`);
      continue;
    }
    lines.push(
      `${indent}${row.name} [preset ${row.preset}${kind}${runningShort}] ${row.sessionId}`
      + ` — ${chain}${counted}${subs} @ ${row.cwd || '(unknown)'}`
      + ` (last activity ${activity})`,
    );
  }
  if (value.entries.length === 0) {
    lines.push('The roster is empty. It fills in as lead actions succeed: mps_send, mps_set_info.');
  } else {
    lines.push('Report up with mps_send({ message }) — no `to` means your leader; `to: "latest"` means the Session you last talked to; an explicit `to` reaches anyone, level never limits reach. Use include_archived to review archived rows.');
  }
  lines.push(value.note);
  // 0.5.0: say how much of the busy column is a fact. A single "?" row is
  // noise; a page of them is a Host that stopped answering, which is exactly
  // what has to be visible.
  if (Number.isInteger(value.busyUnknown) && value.busyUnknown > 0) {
    lines.push(`Busy unknown for ${value.busyUnknown} row(s): the Host did not answer within 1.5 s, so "?" means "not known to be busy", not "idle".`);
  }
  if (typeof value.runtime === 'string' && value.runtime !== '') lines.push(value.runtime);
  return lines.join('\n');
}

/** Render the `mps_find` result: which Sessions to ask, and why. */
function renderFind(value) {
  // 3.16.0: the origin search reports where something happened and who did it;
  // every line names the Session, so a hit can be followed up with mps_send.
  if (Array.isArray(value.hits)) {
    const lines = [value.note ?? `${value.found ?? value.hits.length} hit(s).`];
    for (const hit of value.hits) {
      const who = typeof hit.session?.title === 'string' && hit.session.title !== ''
        ? `${hit.session.title} (${hit.sessionId})`
        : hit.sessionId;
      const when = Number.isFinite(hit.at) ? new Date(hit.at).toISOString() : 'time unknown';
      const what = hit.kind === 'action' ? `called ${hit.name ?? 'a tool'}` : 'said';
      lines.push(`- ${when} · ${who} · ${what}: ${hit.snippet}`);
    }
    if (value.hits.length === 0) lines.push('Nothing matched inside the window that was scanned.');
    return lines.join('\n');
  }
  // 3.14.0: the two narrow modes replaced the corpus sweep; the legacy shape is
  // still rendered because `question` remains accepted for one version.
  if (value.mode === 'mentions') {
    const lines = [`Messages on ${value.taskId}: ${value.returned ?? value.mentions.length} of ${value.total ?? value.mentions.length}.`];
    for (const mention of value.mentions) {
      const who = mention.direction === 'sent' ? `to ${mention.to}` : `from ${mention.from}`;
      lines.push(`- ${mention.at} ${who} (thread ${mention.threadId}${mention.closed === true ? ', closed' : ''})${mention.preview === '' ? '' : ` — ${mention.preview}`}`);
    }
    if (value.mentions.length === 0) lines.push('No message on this card involves you.');
    lines.push(value.note);
    return lines.join('\n');
  }
  if (value.mode === 'interrupted') {
    const lines = [`Open cards waiting on your message's answer: ${value.returned ?? value.tasks.length} of ${value.total ?? value.tasks.length}.`];
    for (const task of value.tasks) {
      const minutes = Math.max(0, Math.round((task.waitingMs ?? 0) / 60000));
      lines.push(`- ${task.taskId} "${task.title}" (${task.status}) — spoke last ${minutes} min ago, ${task.peer} owes the reply (thread ${task.threadId})`);
    }
    if (value.tasks.length === 0) lines.push('Nothing: no open card is waiting on a reply from you.');
    lines.push(value.note);
    return lines.join('\n');
  }
  const source = value.indexed ? 'conversation content' : 'title and directory metadata only';
  const scope = value.task === undefined ? '' : ` [task ${value.task.taskId} "${value.task.title ?? ''}"]`;
  const lines = [`Candidates for "${value.query}"${scope}: ${value.returned} of ${value.searched} Session(s), searched ${source}.`];
  for (const candidate of value.candidates) {
    const marks = [
      candidate.busy ? 'running a turn' : 'idle',
      candidate.sameWorkspace ? 'shares your working directory' : undefined,
      candidate.hasThread ? 'you already share a thread' : undefined,
    ].filter((mark) => mark !== undefined);
    lines.push(
      `- ${candidate.sessionId} "${candidate.title ?? '(untitled)'}" @ ${candidate.cwd ?? '(unknown)'} [${marks.join('; ')}] — ${candidate.why}`,
    );
    if (candidate.snippet !== undefined) lines.push(`  "${candidate.snippet}"`);
  }
  if (value.candidates.length === 0) lines.push('Nothing matched. Try different topic terms, or mps_list to scan titles.');
  lines.push(value.nextStep);
  lines.push(value.note);
  // Why the index was unusable, verbatim: "全文索引不可用" alone is a dead end
  // for whoever has to decide whether to fix the Host or work around it.
  if (value.searchNote !== undefined) lines.push(value.searchNote);
  return lines.join('\n');
}

/** Render the `mps_read` result as a small transcript. */
function renderTranscript(value) {
  const header = `${value.sessionId}${value.title === undefined ? '' : ` "${value.title}"`}${value.cwd === undefined ? '' : ` @ ${value.cwd}`} [${value.running ? 'running' : 'idle'}]`;
  const lines = [header, `Last ${value.returned} message(s) of ${value.totalEvents} event(s)${value.truncated ? ' (truncated)' : ''}.`];
  if (typeof value.note === 'string' && value.note !== '') lines.push(value.note);
  // Say exactly what was cut. "truncated" on its own reads like a flag; the
  // caller needs to know it is missing text and how to get all of it.
  if (value.truncated === true) {
    const got = typeof value.chars === 'number' ? value.chars : null;
    const budget = typeof value.budget === 'number' ? value.budget : null;
    const size = got === null
      ? 'More text exists'
      : budget !== null && budget > 0
        ? `Truncated to about ${got} of the tail's characters (budget ${budget})`
        : `Truncated after ${got} characters`;
    lines.push(`${size} — for the full text use mps_read max_chars=0.`);
  }
  for (const message of value.messages) {
    lines.push(`--- ${message.role}${message.viaBus ? ' (session-core message)' : ''}${message.taskId === undefined ? '' : ` task=${message.taskId}`} ${message.at}${messageAge(message.at)}`);
    lines.push(message.text);
  }
  if (value.messages.length === 0) lines.push('(no user or assistant messages yet)');
  return lines.join('\n');
}

/** A compact age suffix for a message timestamp, or an empty string. */
function messageAge(at) {
  const written = Date.parse(at);
  if (!Number.isFinite(written)) return '';
  const minutes = Math.round((Date.now() - written) / 60000);
  return minutes >= 30 ? ` (${minutes} min old)` : '';
}

/** Read the title and agent preset of a live Session from its log. */
function scanSessionIdentity(session) {
  try {
    const events = session?.snapshotEvents?.();
    if (!Array.isArray(events)) return {};
    let title;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'session/title' && typeof event.data?.title === 'string') {
        title = event.data.title;
        break;
      }
    }
    const preset = typeof session?.header?.agentPreset === 'string' ? session.header.agentPreset : undefined;
    const out = {};
    if (title !== undefined) out.title = title;
    if (preset !== undefined) out.preset = preset;
    return out;
  } catch {
    return {};
  }
}

/** Combine a caller signal with a delivery deadline. */
function withDeadline(signal, timeoutMs) {
  if (signal === undefined) return AbortSignal.timeout(timeoutMs);
  if (typeof AbortSignal.any !== 'function') return signal;
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

/**
 * The requirement row every requirement result carries.
 *
 * Declared once because `defineTool` projects each result onto this schema: a
 * field missing here is a field the model never sees, even though the ledger
 * holds it.
 */
const TASK_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string' },
    title: { type: 'string' },
    module: { type: 'string' },
    status: { type: 'string', description: 'open, in_progress, blocked, ready, done, or dropped.' },
    kind: { type: 'string', description: 'work (a requirement), ask (a question in a side Session), or branch (a fork).' },
    archiveOnClose: { type: 'boolean', description: 'Whether closing this row archives the disposable Session it owns.' },
    parentSession: { type: 'string', description: 'For a branch: the Session it was forked from.' },
    boundary: { type: 'integer', description: 'For a branch: the inclusive source seq it was cut at.' },
    owner: { type: 'string', description: 'The Session that opened the requirement, i.e. where its receipts go.' },
    ownerName: { type: 'string', description: 'The owner\'s current roster name, joined live so a rename never breaks the link.' },
    assignee: { type: 'string', description: 'The Session id that claimed it — the ledger stores the id, never a display name.' },
    assigneeName: { type: 'string', description: 'The assignee\'s current title, joined live; a rename updates this without rewriting the task.' },
    sessionId: { type: 'string', description: 'The Session bound to carry this requirement.' },
    cwd: { type: 'string' },
    workspace: { type: 'string' },
    acceptance: { type: 'array', items: { type: 'string' } },
    constraints: { type: 'array', items: { type: 'string' } },
    evidence: { type: 'array', items: { type: 'string' } },
    timeoutMinutes: { type: 'integer', description: 'Total time limit in minutes, counted from creation.' },
    timeoutDeadline: { type: 'string', description: 'When that limit expires (ISO time).' },
    openAttentions: { type: 'integer', description: 'Questions still waiting for a human.' },
    noteTexts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { at: { type: 'string' }, by: { type: 'string' }, text: { type: 'string' } },
        required: ['at', 'text'],
      },
      description: 'Oldest first. Bounded to the last few, which is what a caller needs to see.',
    },
    last: {
      type: 'object',
      additionalProperties: false,
      properties: {
        at: { type: 'string' },
        from: { type: 'string' },
        kind: { type: 'string' },
        preview: { type: 'string' },
      },
      required: ['at'],
      description: 'The newest core message that touched this requirement.',
    },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
  required: ['taskId', 'title', 'status', 'owner'],
};

/** One roster row as `mps_task where: true` reports it (3.14.0). */
const POSITION_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string' },
    title: { type: 'string' },
    preset: { type: 'string' },
    leader: { type: 'string', description: 'Empty when no leader is recorded — never filled in by guessing.' },
    level: { type: 'integer' },
    subagent: { type: 'boolean', description: 'True for a subagent Session and for one started by a hand-off.' },
  },
  required: ['sessionId', 'title', 'preset', 'leader', 'level', 'subagent'],
};

/** The four blocks of `where: true` (3.14.0). */
const POSITION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    me: { oneOf: [{ type: 'null' }, POSITION_ROW_SCHEMA], description: 'Null when this Session is not on the roster yet.' },
    leader: { oneOf: [{ type: 'null' }, POSITION_ROW_SCHEMA], description: 'Null when no leader is recorded or it is not on the roster.' },
    descendants: { type: 'array', items: POSITION_ROW_SCHEMA },
    siblings: { type: 'array', items: POSITION_ROW_SCHEMA },
    missing: { type: 'array', items: { type: 'string' }, description: 'Which of the four blocks could not be answered.' },
    note: { type: 'string' },
  },
  required: ['descendants', 'siblings', 'missing', 'note'],
};

/** One Session's slice of the ledger, as `action: "group"` lists it (3.14.0). */
const TASK_GROUP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string' },
    title: { type: 'string' },
    preset: { type: 'string' },
    leader: { type: 'string' },
    level: { type: 'integer' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
          owner: { type: 'string' },
          assignee: { type: 'string' },
        },
        required: ['taskId', 'title', 'status', 'owner', 'assignee'],
      },
    },
  },
  required: ['sessionId', 'title', 'preset', 'leader', 'level', 'tasks'],
};

/** One message row of `action: "context"` (3.14.0). */
const CONTEXT_MESSAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    role: { type: 'string', description: 'user or assistant.' },
    at: { type: 'string' },
    viaBus: { type: 'boolean' },
    taskId: { type: 'string' },
    text: { type: 'string' },
  },
  required: ['role', 'at', 'viaBus', 'text'],
};


/** Flatten one ledger row onto the declared schema, trimming the note list. */
function taskRow(task) {
  return {
    taskId: task.taskId,
    title: task.title,
    ...task.module === undefined ? {} : { module: task.module },
    status: task.status,
    owner: task.owner,
    ...task.ownerName === undefined ? {} : { ownerName: task.ownerName },
    ...task.kind === undefined ? {} : { kind: task.kind },
    ...task.archiveOnClose === true ? { archiveOnClose: true } : {},
    ...task.parentSession === undefined ? {} : { parentSession: task.parentSession },
    ...typeof task.boundary === 'number' ? { boundary: task.boundary } : {},
    ...task.assignee === undefined ? {} : { assignee: task.assignee },
    ...task.assigneeName === undefined ? {} : { assigneeName: task.assigneeName },
    ...task.sessionId === undefined ? {} : { sessionId: task.sessionId },
    ...task.cwd === undefined ? {} : { cwd: task.cwd },
    ...task.workspace === undefined ? {} : { workspace: task.workspace },
    acceptance: [...(task.acceptance ?? [])],
    constraints: [...(task.constraints ?? [])],
    evidence: [...(task.evidence ?? [])],
    ...typeof task.timeoutMinutes === 'number' ? { timeoutMinutes: task.timeoutMinutes } : {},
    ...task.timeoutDeadline === undefined ? {} : { timeoutDeadline: task.timeoutDeadline },
    openAttentions: typeof task.openAttentions === 'number' ? task.openAttentions : 0,
    noteTexts: (task.notes ?? []).slice(-3).map((note) => ({
      at: note.at,
      ...note.by === undefined ? {} : { by: note.by },
      text: note.text,
    })),
    ...task.last === undefined ? {} : {
      last: {
        at: task.last.at,
        ...task.last.from === undefined ? {} : { from: task.last.from },
        ...task.last.kind === undefined ? {} : { kind: task.last.kind },
        ...task.last.preview === undefined ? {} : { preview: task.last.preview },
      },
    },
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/** Render a requirement result: one requirement in full, or a short table. */
function renderTasks(value) {
  // 3.14.0: three extra answer shapes ride on the same tool. Render them before
  // the ledger shapes, because `where` can accompany any of them.
  const lines = [];
  const where = value.where;
  if (where !== undefined) {
    const me = where.me;
    lines.push(`You: ${me.sessionId}${me.title === undefined || me.title === '' ? '' : ` "${me.title}"`} (level ${me.level ?? '?'}${me.preset === undefined ? '' : `, preset ${me.preset}`})`);
    const leader = where.leader;
    lines.push(leader === undefined
      ? 'Leader: no leader recorded — you sit outside any tree; nothing is invented here.'
      : `Leader: ${leader.sessionId}${leader.title === undefined ? '' : ` "${leader.title}"`} (level ${leader.level ?? '?'})`);
    const down = where.descendants ?? [];
    lines.push(down.length === 0
      ? 'Below you: nothing reports to you.'
      : `Below you: ${down.length} — ${down.slice(0, 12).map((row) => `${row.sessionId}${row.title === undefined ? '' : ` "${row.title}"`}`).join(', ')}${down.length > 12 ? `, …+${down.length - 12}` : ''}`);
    const peers = where.siblings ?? [];
    lines.push(peers.length === 0
      ? 'Same leader: none recorded.'
      : `Same leader: ${peers.length} — ${peers.slice(0, 12).map((row) => `${row.sessionId}${row.title === undefined ? '' : ` "${row.title}"`}${row.busy === true ? ' (running)' : ''}`).join(', ')}${peers.length > 12 ? `, …+${peers.length - 12}` : ''}`);
    for (const miss of where.missing ?? []) lines.push(`missing: ${miss}`);
    if (typeof where.note === 'string' && where.note !== '') lines.push(where.note);
    if (value.tasks === undefined && value.groups === undefined && value.messages === undefined) {
      if (typeof value.note === 'string' && value.note !== '') lines.push(value.note);
      return lines.join('\n');
    }
  }
  if (value.groups !== undefined) {
    lines.push(`${value.total ?? 0} card(s) across ${value.groups.length} seat(s), anchored at ${value.anchor ?? '(unknown)'}.`);
    for (const group of value.groups) {
      lines.push(`- ${group.sessionId}${group.title === undefined ? '' : ` "${group.title}"`} [${group.preset ?? '?'}] level ${group.level ?? '?'}${group.leader === undefined ? '' : `, leader ${group.leader}`} — ${group.tasks.length} card(s)`);
      for (const task of group.tasks) lines.push(`    ${task.taskId} [${task.status}] "${task.title}"`);
    }
    if (typeof value.note === 'string' && value.note !== '') lines.push(value.note);
    return lines.join('\n');
  }
  if (value.messages !== undefined) {
    lines.push(`${value.sessionId ?? '?'} — ${value.returned ?? value.messages.length} message(s) around ${value.messageId ?? '(the end)'}.`);
    for (const message of value.messages) {
      const via = message.viaBus === true ? ' (session-core message)' : '';
      lines.push(`--- ${message.role}${via}${message.taskId === undefined ? '' : ` task=${message.taskId}`} ${message.at}${messageAge(message.at)}${message.isFocus === true ? ' ← this one' : ''}`);
      lines.push(message.text);
    }
    if (value.messages.length === 0) lines.push('(no message here)');
    if (typeof value.note === 'string' && value.note !== '') lines.push(value.note);
    return lines.join('\n');
  }
  if (value.task !== undefined) {
    const task = value.task;
    const owner = task.ownerName === undefined ? task.owner : `${task.ownerName} (${task.owner})`;
    const assignee = task.assignee === undefined
      ? ''
      : `, assignee ${task.assigneeName === undefined ? task.assignee : `${task.assigneeName} (${task.assignee})`}`;
    const lines = [`${task.taskId} "${task.title}" — ${task.status} (owner ${owner}${assignee})`];
    for (const line of task.acceptance ?? []) lines.push(`  accept: ${line}`);
    for (const line of task.constraints ?? []) lines.push(`  must not: ${line}`);
    for (const line of task.evidence ?? []) lines.push(`  evidence: ${line}`);
    if (task.timeoutMinutes !== undefined) lines.push(`  timeout: ${task.timeoutMinutes} min total${task.timeoutDeadline === undefined ? '' : `, deadline ${task.timeoutDeadline}`}`);
    for (const note of task.noteTexts ?? []) lines.push(`  note ${note.at}${note.by === undefined ? '' : ` by ${note.by}`}: ${note.text}`);
    lines.push(value.note);
    return lines.join('\n');
  }
  const rows = value.tasks ?? [];
  if (rows.length === 0) return lines.length === 0 ? value.note : [...lines, value.note].join('\n');
  lines.push(`${value.total ?? rows.length} requirement(s):`);
  for (const task of rows) {
    const id = task.assignee ?? task.sessionId ?? 'unassigned';
    const who = task.assigneeName === undefined ? id : `${task.assigneeName} (${id})`;
    lines.push(`- ${task.taskId} [${task.status}] "${task.title}" — ${who}${task.openAttentions > 0 ? `, ${task.openAttentions} question(s) waiting` : ''}`);
  }
  lines.push(value.note);
  return lines.join('\n');
}



/**
 * Say what a refused `expected_hash` actually was, in the caller's terms.
 * `typeof` alone reads badly for `null`-ish surprises and for `""`, which is the
 * value a read returns when there is no file to hash.
 * @param {unknown} value - the rejected argument.
 * @returns {string} a short description for the error message.
 */
function describeExpectedHash(value) {
  if (typeof value === 'string') return 'an empty string';
  if (typeof value === 'number') return `a number (${String(value)})`;
  if (typeof value === 'boolean') return `a boolean (${String(value)})`;
  if (Array.isArray(value)) return 'an array';
  if (value !== null && typeof value === 'object') return 'an object';
  return `a ${typeof value}`;
}

/**
 * Render `mps_memo`: the four byte counts first, because the byte budget is the
 * thing the caller is managing, then the verdict, then the file itself on a read.
 * @param {object} value - projected tool result.
 * @returns {string} the text block the model reads.
 */
function renderMemo(value) {
  const used = value.sections ?? [];
  const parts = [];
  if (used.length > 0) {
    parts.push(used.map((section) => `${section.heading.replace(/^#+\s*/u, '')} ${section.bytes}/${section.budget} B`).join(' · '));
  }
  parts.push(`${value.bytes}/${MEMO_LIMITS.totalBytes} B${value.soft ? ' (past the soft limit)' : ''}`);
  const head = `mps_memo${value.sessionId === '' ? '' : ` [${value.sessionId}]`}: ${value.code === '' ? 'ok' : value.code} — ${parts.join(' — ')}`;
  const lines = [];
  // The header comes FIRST, in a fixed field order: this is the "who am I"
  // block now that `mps_whoami` is gone.
  if (typeof value.header === 'string' && value.header !== '') lines.push(value.header, '');
  lines.push(head, value.message);
  if (value.path !== '') lines.push(`file: ${value.path}`);
  if (Array.isArray(value.row) && value.row.length > 0) lines.push(`row wrote: ${value.row.join(', ')}`);
  if (value.content !== '') lines.push('--- memo ---', value.content, '--- end ---');
  return lines.join('\n');
}

/**
 * The reply header `mps_memo` prints before everything else.
 *
 * Field order is fixed by the 3.27.0 spec: sessionId, name, description, leader,
 * subs, positions. It reads the caller's own roster row; a row that cannot be
 * read still prints every field, so the shape never depends on luck.
 */
function memoHeaderText(sessionId, row) {
  const subs = row?.subs ?? { total: 0, busy: 0, unknown: 0 };
  return [
    `sessionId:   ${sessionId}`,
    `name:        ${row?.title || row?.name || '(unnamed)'}`,
    `description: ${row?.description || '（空）'}`,
    `leader:      ${row?.leader ? row.leader : '— (root)'}`,
    `subs:        {total: ${subs.total ?? 0}, busy: ${subs.busy ?? 0}, unknown: ${subs.unknown ?? 0}}`,
    `positions:   ${row?.positions || '—'}`,
  ].join('\n')
}

/**
 * Write ONE field on the caller's own roster row, for `mps_memo`.
 *
 * It is the same rule set as `mps_set_info` — a rename goes through the Host
 * title service, a leader change goes through `core.setLeader` (self-addressing,
 * so the self-lead and cycle refusals stay in one place), description and
 * positions go through `rosterTouch` and are read back before being reported as
 * written. `dry_run` checks without writing.
 *
 * @returns {Promise<{ok: boolean, code: string, message: string, changed: boolean, note: string, row: object|undefined}>}
 */
async function editOwnRow({ core, sessionId, key, value, dryRun, lookupRow, rename }) {
  const after = async () => lookupRow(sessionId, sessionId).catch(() => undefined);
  const refuse = async (code, message) => ({ ok: false, code, message, changed: false, note: '', row: await after() });

  if (key === 'name') {
    const wanted = String(value).trim();
    if (wanted === '') return refuse('E_MEMO_BAD_ARG', 'name 不能为空或全空白。');
    if (dryRun) return { ok: true, code: '', message: '', changed: false, note: `name 将改为「${wanted}」（dry run），未写入。`, row: await after() };
    const renamed = await rename(sessionId, wanted);
    if (renamed.ok !== true) return refuse('E_MEMO_NAME', `改名失败：${renamed.note}`);
    if (typeof core.rosterTouch === 'function') await core.rosterTouch({ sessionId, title: renamed.title || wanted, addedBy: sessionId });
    return { ok: true, code: '', message: '', changed: true, note: `name 已改为「${renamed.title || wanted}」（${renamed.note}）`, row: await after() };
  }

  if (key === 'description' || key === 'positions') {
    const wanted = String(value).trim();
    const budget = key === 'description' ? 200 : 64;
    if ([...wanted].length > budget) {
      return refuse(key === 'description' ? 'E_MEMO_BAD_ARG' : 'E_MEMO_POSITIONS', `${key} 最多 ${budget} 个字符，现在 ${[...wanted].length} 个。`);
    }
    if (dryRun) return { ok: true, code: '', message: '', changed: false, note: `${key} 将改为「${wanted || '（空）'}」（dry run），未写入。`, row: await after() };
    await core.rosterTouch({ sessionId, [key]: wanted });
    const persisted = (await core.persistNow()) === true;
    const row = await after();
    if ((row?.[key] ?? '') !== wanted) return { ...await refuse('E_MEMO_NOT_SAVED', `写完之后回读不到刚写的 ${key}：花名册没有落盘。`), row };
    return {
      ok: true,
      code: '',
      message: '',
      changed: true,
      note: `${key} 已写${persisted ? '并落盘' : '（落盘未确认）'}。`,
      row,
    };
  }

  if (key === 'leader') {
    try {
      const result = await core.setLeader({
        to: sessionId,
        leader: value === undefined ? null : value,
        sender: { id: sessionId },
        allowSelf: true,
        dryRun,
      });
      return {
        ok: true,
        code: '',
        message: '',
        changed: dryRun !== true,
        note: dryRun
          ? `leader 将改为「${result.leader || result.leaderTitle || '—'}」，校验已通过（自指 / 成环 / 可寻址），未写入。`
          : `leader 已写并落盘（${result.before || '—'} → ${result.leader || '—'}）。`,
        row: await after(),
      };
    } catch (error) {
      return refuse('E_MEMO_LEADER', `改 leader 被拒绝：${String((error && error.message) || error)}`);
    }
  }

  return refuse('E_MEMO_BAD_ARG', `不认识的字段 ${key}。`);
}

/**
 * Drop the "this Session just spoke" request that dsh-meru's GUI half polls.
 *
 * Contract (3.31.1) — `<DSH_HOME>/dsh-meru/focus.json`:
 *   `{"sessionId": "<id>", "at": <epoch ms>, "reason": "speak"}`
 *
 * Two rules, both from the task: a failure here must never change what
 * `mps_speak` answers (the clip is already queued — the focus switch is a side
 * effect), and an unknown home or Session id means no write at all rather than a
 * file with an empty id in it, which the reader would treat as "focus nobody".
 */
function writeFocusRequest(home, sessionId) {
  if (typeof home !== 'string' || home === '') return;
  try {
    const dir = join(home, 'dsh-meru');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'focus.json'), JSON.stringify({ sessionId, at: Date.now(), reason: 'speak' }));
  } catch (error) {
    // Swallowed on purpose: the sentence is spoken, and the missing switch is not
    // the caller's problem to fix.
    console.warn(`dsh-zhou: could not write the dsh-meru focus request (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** Log one memo warning without depending on a particular logger shape. */
function memoWarn(ctx, message) {
  if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message);
}
