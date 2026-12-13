/**
 * Deployment defaults and defensive normalization for session-core config.
 *
 * The Cordis `Config` schema (declared in `lib/index.js`) validates operator
 * input; this module is the last line of defence used by the core so that a
 * missing or partial config object still yields a fully populated, bounded
 * configuration, and so the core stays testable without the plugin runtime.
 *
 * @module dsh-session-core/config
 */

import { clampRootLevel } from './tree.js';
import { normalizeMailConfig } from './mail.js';

/** Every tunable of the plugin, with the value used when nothing is configured. */
export const DEFAULT_CONFIG = Object.freeze({
  /** Master switch: when false the plugin loads but contributes nothing. */
  enabled: true,
  /** Register the `bus_*` tools. */
  tools: true,
  /**
   * Inject each Session's own memo (`<DSH_HOME>/memo/<sessionId>.md`) at the
   * front of its system prompt, and register `mps_memo` to write it.
   *
   * Off means: no section is registered and no timer writes a template, so a
   * deployment that does not want the feature pays nothing for it. The tool is
   * registered with the section, because a memo nobody can write is dead weight.
   */
  memo: true,
  /** Add the inter-session messaging section to the system prompt. */
  promptSection: true,
  /** Allow pushing into a Session whose working directory differs from the sender's. */
  allowCrossWorkspace: true,
  /** Allow `mps_new` to create new Sessions. */
  allowSpawn: true,
  /** Allow pushing into the calling Session itself. */
  allowSelf: false,
  /**
   * Maximum number of core hops a conversation may travel before it is refused.
   *
   * One hop is one hand-off between the two sides, so a real
   * question → answer → confirmation exchange already spends three. The default
   * is sized for that working rhythm; a deliberately long collaboration can
   * raise the budget of that one thread with `mps_send({ max_hops })` instead of
   * bypassing the guard with `force` on every send.
   */
  maxHops: 16,
  /** Maximum character count of one pushed message body. */
  maxMessageChars: 20000,
  /** Budget for admitting one prompt, in milliseconds. */
  deliveryTimeoutMs: 120000,
  /**
   * How long the Host gets to answer one question about a Session (3.6.2).
   *
   * `resolveAgent()` and `store.flush()` sit on the delivery path and neither
   * carries a deadline of its own. Both are normally sub-millisecond memory
   * queries, but a wedged Host — or a target whose write queue is stuck behind a
   * long turn — leaves the call awaiting forever, and a tool call that never
   * returns is indistinguishable from one that is still working. Past this many
   * milliseconds the delivery stops waiting: before the message is admitted it
   * reports `E_TARGET_UNREACHABLE` (nothing has been touched, so a retry is
   * safe), and after it (the flush) it warns and lets the receipt stand, because
   * the message has already landed.
   *
   * Deliberately generous: a Host that takes seconds to answer is broken, not
   * slow, and cutting it off costs one retry rather than an indefinitely hung
   * caller.
   */
  hostCallTimeoutMs: 5000,
  /**
   * Interrupt a running target instead of queueing behind its turn (2.6.0).
   *
   * A message for a Session that is mid-turn would otherwise sit in its inbox
   * until that turn ends — which can be minutes, and for a long autonomous run
   * is the wrong order of events: the new instruction is newer information than
   * whatever the target is doing. With this on, the core aborts the current turn
   * and puts the message at the head of the next one. `false` restores the plain
   * "busy means queue" behaviour in one line.
   *
   * `cancel()` clears the target's whole inbox unless `{keepInbox: true}` is
   * passed, and it does that even for an idle Agent, so every interrupt is
   * guarded by a `status === 'running'` check and always keeps the inbox.
   */
  sendInterrupt: true,
  /** Minimum gap between two interrupts of the same target, in seconds. */
  sendCooldownSeconds: 10,
  /** Most interrupts one target may take within a minute before sends just queue. */
  sendInterruptsPerMinute: 3,
  /**
   * Most messages one interrupt batch may carry (2.9.3).
   *
   * An interrupt does not cancel one message, it cancels a turn — so everything
   * queued for that target rides along in the one followup. With a busy target
   * that turns into a wall of text at the head of the next turn. Past this many
   * entries the rest is left where it is and delivered normally, which costs a
   * round trip and keeps the batch readable.
   */
  sendBatchLimit: 8,
  /**
   * Most interrupts one pair of Sessions may exchange within a minute.
   *
   * Two agents that keep interrupting each other never finish a turn, so past
   * this count the pair stops interrupting and queues instead. Per pair, not per
   * direction: A→B and B→A are the same conversation.
   */
  sendPingPongPerMinute: 2,
  /**
   * How long a send may wait for a busy target to finish on its own (3.7.0, 30
   * since 3.10.0).
   *
   * 3.10.0 raised the default from 0 to 30: a plain `mps_send` to a busy target
   * now waits for it instead of cutting its turn short. `0` restores the old
   * behaviour exactly (interrupt or queue at once, never wait). Above zero,
   * `mps_send` waits on the Agent's `whenIdle` event — one resolve, no polling —
   * for at most this long, then applies {@link sendAfterWait}.
   */
  sendWaitSeconds: 30,
  /**
   * What a send does when the wait window expires (3.7.0).
   *
   * `'refuse'` (default) throws `E_TARGET_BUSY` with zero side effects: no hop,
   * no spool, no delivery, no inbox change. `'interrupt'` falls through to the
   * normal interrupt path so a caller that prefers progress over patience keeps
   * the old behaviour.
   */
  sendAfterWait: 'refuse',
  /**
   * Skip the wait when the target already has this many unread messages (3.7.0).
   *
   * Queuing presumes the target will get to this message soon. Once it is three
   * unread messages deep, that presumption is gone: waiting only stacks more text
   * behind it and buries what we just said. So at this count the send does not
   * wait at all — it interrupts the running turn and carries the whole batch
   * (2.9.3). This is about the message arriving at all, not about saving a wait:
   * the interrupt costs a whole turn, and that cost was accepted deliberately.
   * Counted across senders: the backlog is the target's, not this conversation's.
   */
  sendWaitBypassCount: 3,
  /**
   * Lock a `just_ask` stand-in to `read-only` (3.18.0).
   *
   * Until 3.18.0 the stand-in was the `temp-read` preset, and read-only was
   * enforced by *not mounting* the write tools. That worked, but it cost a whole
   * preset that existed for one caller, and the preset could not be reused. From
   * 3.18.0 the stand-in is an ordinary `temp` Session and the plugin writes one
   * `sandbox/mode` event into it before the first message arrives — the same
   * thing the kernel's own `setSandboxMode()` does, and the mode the execution
   * side resolves through `sandboxPolicy`.
   *
   * `true` (the default) means: a stand-in cannot write. `false` gives it the
   * `temp` preset's ordinary sandbox, i.e. exactly 3.17.1 behaviour minus the
   * separate preset. Whatever the value, only the stand-in's own Session is
   * affected; every other `temp` Session keeps its own mode.
   */
  standInReadOnly: true,
  /**
   * Treat a target that is parked in a sleep-style wait as interruptible (3.8.0).
   *
   * `false` (the default) keeps 3.7.0 exactly: a running target is waited for, and
   * the wait window decides what happens next. When `true`, a send that would wait
   * first reads the target's own event log once; if the last tool call is unpaired,
   * is a sleep-style command, and started at least {@link sleepDetectSeconds} ago,
   * the wait is skipped and the send interrupts immediately with
   * `waitSkipped: 'sleeping'` — a `sleep 600` is not work worth protecting.
   *
   * Deliberately conservative: every uncertain case falls back to "it is working",
   * so a missed detection costs patience and never a cut turn.
   */
  interruptOnSleep: false,
  /**
   * How old an unpaired sleep-style tool call must be to count as sleeping (3.8.0).
   *
   * Only read when {@link interruptOnSleep} is on. The floor exists because a call
   * that started a moment ago may still be starting up; between the floor and the
   * ceiling sits every `sleep` long enough to be worth cutting.
   */
  sleepDetectSeconds: 1.5,
  /**
   * The cross-process lock on the two ledgers two Hosts share in one DSH_HOME (3.12.0).
   *
   * `enabled: false` restores 3.11.0 exactly: no lock file is created and the
   * only guarantee is the in-process queue. Kept as an escape hatch, not as a
   * tuning knob — a deployment that turns it off gives up the cross-process
   * guarantee and can lose rows when two Hosts write at once.
   *
   * `waitMs` bounds the wait for a *live* holder; on expiry the write fails with
   * `E_LOCK_BUSY` and nothing is written. `maxLockAgeMs` is not a patience
   * setting: a live holder is never robbed for being slow, the bound exists for
   * pid recycling — a dead writer's pid handed to an unrelated process would
   * otherwise read as "still alive" forever.
   */
  fileLock: { enabled: true, waitMs: 3000, maxLockAgeMs: 30000 },
  /** Append one JSONL audit record per delivery under `<DSH_HOME>/session-core`. */
  audit: true,
  /** Maximum Sessions returned by `mps_list`. */
  listLimit: 40,
  /**
   * Maximum candidates `mps_find` returns when routing a question.
   *
   * Routing is a retrieval result, not a listing: a handful of Sessions with the
   * matching snippet is enough for the calling model to pick one, and a long
   * candidate list only costs context.
   */
  findLimit: 5,
  // 3.16.0: mps_find reads ledgers, so a single call carries a budget. Either
  // limit ends the scan; the receipt says which one (stopReason) and how much
  // was left unread. Both are configurable because a machine with 20 ledgers and
  // a machine with 400 need different defaults.
  findBudgetMs: 20000,
  findBudgetBytes: 536870912,
  /**
   * When a body is longer than `maxMessageChars`, spool it to
   * `<DSH_HOME>/session-core/spool/<messageId>.md` and send a short pointer
   * instead of refusing the delivery. The receiver reads the file with its own
   * file tools, so a long contract or test log neither blocks the core nor
   * permanently occupies the receiving Session's context.
   */
  spoolLongMessages: true,
  /**
   * Persist the thread ledger to
   * `<DSH_HOME>/session-core/state.json` so a restart keeps thread ids and hop
   * counts. Disable for tests and throwaway hosts.
   */
  persistState: true,
  /**
   * How many rotated copies of `state.json` to keep beside it.
   *
   * Every overwrite copies the previous file to `state.json.<stamp>.bak` first
   * and prunes to this many. Zero would mean "no rotation", which is how the
   * 2026-11-29 incident lost seven tasks with nothing to restore from, so the
   * floor is 1.
   */
  stateBackups: 5,
  /**
   * Lifetime of a workspace write lease, in minutes.
   *
   * A lease is a short-lived claim on a set of paths that stops two Sessions in
   * the same working directory from editing the same files at the same time.
   * The default covers one editing pass; a crashed or abandoned Session cannot
   * block a workspace for longer than this because the lease expires by itself.
   */
  leaseTtlMinutes: 30,
  /** Maximum character count of one structured `payload` object, JSON-serialized. */
  maxPayloadChars: 8000,
  /** Maximum number of file attachments one message may name. */
  maxAttachments: 16,
  /**
   * Inject a task card in front of each turn of a Session that has live work.
   *
   * The card tells the model which requirement it is working on, its acceptance
   * criteria, and the reply rules; it is inserted as a user-role message on the
   * first step of the turn and never overrides a real human message.
   */
  taskCards: true,
  /**
   * Inject one short local-time line into each turn.
   *
   * Replaces the kernel's `@deepseek-ai/dsh-time-context`, which states the
   * UTC reading and the local one side by side at every step; that pair is the
   * thing models misread. This is a single line, `现在 2026-11-28 16:14（周六）`,
   * injected once per turn (never once per step) through the same
   * `agent/pre-step` mechanism, as an appended user-role message. Exact
   * readings are available on demand through the `now` tool.
   */
  clockLine: true,
  /**
   * Push a completion receipt to a task's owner when the task first becomes
   * `ready` or `done`.
   *
   * Semantics in this version (changed): the switch no longer gates a per-turn
   * "still in_progress after this turn" message — that path was removed because
   * it reported the opposite of what an owner needs. It now gates one message
   * per `taskId:status` transition into `ready`/`done`, sent only when the
   * updater is not the owner. The body carries the task id, title, every
   * evidence line (or an explicit "无 evidence（空口报）"), the note of that
   * update, and how to review and close it. `false` disables these receipts
   * entirely; the ledger update itself is never affected.
   */
  taskReceipts: true,
  /** Character budget applied to each evidence line carried by one completion receipt. */
  receiptMaxChars: 1200,
  /**
   * Default total time limit of a requirement, in minutes.
   *
   * Applied when `mps_task action=create` does not pass `timeout_minutes`. The
   * limit is a total budget counted from creation, not a stall detector: when
   * `now > createdAt + timeoutMinutes` and the task is still `open` or
   * `in_progress`, the owner gets one `[timeout]` notice. Extend a task with
   * `mps_task action=set_timeout timeout_minutes=<n>`.
   */
  taskTimeoutMinutes: 15,
  /** Run the timeout sweeper (one 60-second interval for the whole ledger). */
  taskTimeouts: true,
  /**
   * Total time limit of one `mps_new` question, in minutes.
   *
   * An ask runs in a disposable side Session and expects a short answer, so its
   * budget is the same 15 minutes as a requirement: long enough for a real
   * exploration, short enough that a forgotten question reports itself instead
   * of sitting open forever. Overridable per call with `timeout_minutes`.
   */
  askTimeoutMinutes: 15,
  /**
   * Preset the disposable `mps_new` side Session runs with.
   *
   * Empty means "the caller's own preset": the asker already has whatever
   * capability it wants the answer at, and inheriting it keeps an ask from
   * silently needing a different composition. A Host that cannot report the
   * caller's preset falls back to `standard`.
   */
  askPreset: '',
  /**
   * Archive the disposable side Session once its ask task is closed or times out.
   *
   * Only ever applies to the Session the core created for the ask itself; the
   * real target of a question is never archived by this plugin.
   */
  askArchiveOnClose: true,
  /**
   * Refuse a `mps_new` without an explicit boundary once the source has
   * more events than this.
   *
   * A fork copies every event before the boundary, so branching a 30k-event
   * Session by accident costs a full copy and a huge child context. Above this
   * size the caller must name the cut it actually wants.
   */
  branchMaxEvents: 20000,
  /**
   * Window in which receipts for the same owner are merged into one message, in
   * milliseconds. `0` disables merging.
   */
  receiptBatchMs: 0,
  /**
   * Level of a tree root that is neither the main brain nor a `leaderPattern`
   * match. 3.1.0 numbers three bands: the main brain reads 0, a tree whose root
   * matches `leaderPattern` (default `lead`) reads 1 for the root, and every
   * other tree starts here. Who created whom decides the tree; this value only
   * sets where the third band starts.
   *
   * Allowed range 1–9; the default 3 keeps the numbers a real roster produces
   * readable (roots 3, their children 4, grandchildren 5). This is NOT an escape
   * hatch back to the old preset ladder: `mps_list` never special-cases a preset
   * again. Setting it to 1 only moves the numbers down; the shape stays new.
   */
  rootLevel: 3,
  /**
   * Preset names that may serve as the main brain, in priority order.
   *
   * Read only when no `mainbrainId` pointer exists (no file at
   * `<DSH_HOME>/session-core/mainbrain.json`, and no configured value): the first
   * preset in this list with a live roster row is the main brain. Names are
   * configuration, not code — `core.js` never tests a preset name to decide rank
   * (2.4.0).
   *
   * 3.0.0: `chief` left the list with its preset block. An owner who wants
   * another seat to be the main brain writes the `mainbrainId` pointer (or
   * configures this list) instead of relying on a second default.
   */
  // 六官预设已移除：主脑只认 mainbrain.json 指针，不再按预设名兜底。
  mainBrainPresets: Object.freeze([]),
  /**
   * What a listing shows: `'all'` or `'hierarchy'`.
   *
   * `'all'` (the default since 2.9.0) shows every Session the roster knows about
   * to every caller. The hierarchy still exists — levels, ancestors and the
   * tree are all still computed — but it is now *display information* ("who sits
   * under whom"), not a visibility switch.
   *
   * `'hierarchy'` restores the 2.4.0 rule, where a caller saw its own subtree,
   * everyone above it, and every root. Kept because it may matter on a large
   * roster; NOT the default, because people kept working around it: the Sessions
   * they needed were siblings, not descendants.
   */
  listVisibility: 'all',
  /**
   * Session id of the main brain — the Session a report goes to when the caller
   * has no leader of its own.
   *
   * It says *who* the main brain is and nothing else: it never re-parents a
   * Session, never sets a level, and never widens what a listing shows.
   *
   * Since 3.3.3 this value is a **bootstrap only**: it seeds
   * `<DSH_HOME>/session-core/mainbrain.json` when that file does not exist yet.
   * Once the file is there, the file wins and this value is not consulted — a
   * configured id can no longer overwrite a pointer the user wrote, and neither
   * can the default (that used to happen whenever the file was unreadable).
   */
  // The main brain id. Read from <DSH_HOME>/session-core/mainbrain.json at
  // runtime; this literal is only the built-in default for a fresh home.
  mainBrainId: 'session-f1e54ef4-d15e-487e-b344-8eb22d3a32e6',
  /**
   * Delivery archive: one JSONL file per day under
   * `<DSH_HOME>/session-core/messages/`.
   *
   * The archive is for PEOPLE — who said what to whom, when — so it keeps the
   * whole body, not a preview. 30 days matches the task ledger's own retention
   * (`coordination.js` `TASK_RETENTION_MS`), so a task and the messages about
   * it disappear on the same schedule.
   *
   * Expiry timing is deliberately dumb: nothing happens at startup, and the
   * first write after boot sweeps once (an in-memory flag, no timer, no file).
   * A failure never throws. See `chief/sweep.js`.
   */
  messages: Object.freeze({
    enabled: true,
    retentionDays: 30,
  }),
  /**
   * The mailbox behind `mps_mail` (`chief/mail.js`).
   *
   * Empty on purpose: the plugin ships no endpoint and no credential, so a
   * fresh install has a tool that refuses with `E_MAIL_NOT_CONFIGURED` instead
   * of pointing at somebody's server. Fill `base` here to pin an endpoint for
   * the whole profile; put the token in `<DSH_HOME>/dsh-zhou/mail.json`, which
   * is outside this repository — a token in `cordis.patch.yml` is a token in a
   * public repository.
   */
  mail: Object.freeze({
    base: '',
    token: '',
    retentionDays: 7,
    timeoutMs: 15000,
  }),
});

/**
 * Optional message kinds.
 *
 * A kind is metadata for the receiver — what the message is — and nothing else.
 * It never changes how or when a message is delivered.
 */
export const KIND_VALUES = Object.freeze(['task', 'conclusion', 'correction', 'question', 'notice', 'ack']);

/**
 * Normalize raw plugin config into the complete, bounded shape the core uses.
 * @param {object} [raw] - config as handed to `apply`.
 * @returns {typeof DEFAULT_CONFIG} the effective configuration.
 */
/**
 * The `fileLock` block, defaulted field by field (3.12.0).
 *
 * A partial object (`{ enabled: false }`) keeps the other two defaults instead
 * of being rejected: the escape hatch must work when someone types one line.
 *
 * @param {unknown} raw - the value from the config file.
 * @returns {{enabled:boolean, waitMs:number, maxLockAgeMs:number}} the block.
 */
export function normalizeFileLock(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {};
  return {
    enabled: boolean(value.enabled, DEFAULT_CONFIG.fileLock.enabled),
    waitMs: integer(value.waitMs, DEFAULT_CONFIG.fileLock.waitMs, 0, 60000),
    maxLockAgeMs: integer(value.maxLockAgeMs, DEFAULT_CONFIG.fileLock.maxLockAgeMs, 1000, 600000),
  };
}

export function normalizeConfig(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {};
  return {
    enabled: boolean(value.enabled, DEFAULT_CONFIG.enabled),
    tools: boolean(value.tools, DEFAULT_CONFIG.tools),
    memo: boolean(value.memo, DEFAULT_CONFIG.memo),
    promptSection: boolean(value.promptSection, DEFAULT_CONFIG.promptSection),
    allowCrossWorkspace: boolean(value.allowCrossWorkspace, DEFAULT_CONFIG.allowCrossWorkspace),
    allowSpawn: boolean(value.allowSpawn, DEFAULT_CONFIG.allowSpawn),
    allowSelf: boolean(value.allowSelf, DEFAULT_CONFIG.allowSelf),
    maxHops: integer(value.maxHops, DEFAULT_CONFIG.maxHops, 1, 64),
    maxMessageChars: integer(value.maxMessageChars, DEFAULT_CONFIG.maxMessageChars, 1, 200000),
    deliveryTimeoutMs: integer(value.deliveryTimeoutMs, DEFAULT_CONFIG.deliveryTimeoutMs, 1000, 900000),
    hostCallTimeoutMs: integer(value.hostCallTimeoutMs, DEFAULT_CONFIG.hostCallTimeoutMs, 500, 60000),
    sendInterrupt: boolean(value.sendInterrupt, DEFAULT_CONFIG.sendInterrupt),
    sendCooldownSeconds: integer(value.sendCooldownSeconds, DEFAULT_CONFIG.sendCooldownSeconds, 0, 600),
    sendInterruptsPerMinute: integer(value.sendInterruptsPerMinute, DEFAULT_CONFIG.sendInterruptsPerMinute, 1, 100),
    sendBatchLimit: integer(value.sendBatchLimit, DEFAULT_CONFIG.sendBatchLimit, 1, 64),
    sendPingPongPerMinute: integer(value.sendPingPongPerMinute, DEFAULT_CONFIG.sendPingPongPerMinute, 1, 100),
    sendWaitSeconds: integer(value.sendWaitSeconds, DEFAULT_CONFIG.sendWaitSeconds, 0, 60),
    sendAfterWait: choice(value.sendAfterWait, DEFAULT_CONFIG.sendAfterWait, ['refuse', 'interrupt']),
    sendWaitBypassCount: integer(value.sendWaitBypassCount, DEFAULT_CONFIG.sendWaitBypassCount, 1, 64),
    standInReadOnly: boolean(value.standInReadOnly, DEFAULT_CONFIG.standInReadOnly),
    interruptOnSleep: boolean(value.interruptOnSleep, DEFAULT_CONFIG.interruptOnSleep),
    sleepDetectSeconds: decimal(value.sleepDetectSeconds, DEFAULT_CONFIG.sleepDetectSeconds, 0.5, 60),
    fileLock: normalizeFileLock(value.fileLock),
    audit: boolean(value.audit, DEFAULT_CONFIG.audit),
    listLimit: integer(value.listLimit, DEFAULT_CONFIG.listLimit, 1, 200),
    findLimit: integer(value.findLimit, DEFAULT_CONFIG.findLimit, 1, 20),
  findBudgetMs: integer(value.findBudgetMs, DEFAULT_CONFIG.findBudgetMs, 100, 120000),
  findBudgetBytes: integer(value.findBudgetBytes, DEFAULT_CONFIG.findBudgetBytes, 1048576, 4294967296),
    spoolLongMessages: boolean(value.spoolLongMessages, DEFAULT_CONFIG.spoolLongMessages),
    persistState: boolean(value.persistState, DEFAULT_CONFIG.persistState),
  stateBackups: integer(value.stateBackups, DEFAULT_CONFIG.stateBackups, 1, 100),
    leaseTtlMinutes: integer(value.leaseTtlMinutes, DEFAULT_CONFIG.leaseTtlMinutes, 1, 480),
    maxPayloadChars: integer(value.maxPayloadChars, DEFAULT_CONFIG.maxPayloadChars, 1, 200000),
    maxAttachments: integer(value.maxAttachments, DEFAULT_CONFIG.maxAttachments, 0, 64),
    taskCards: boolean(value.taskCards, DEFAULT_CONFIG.taskCards),
    clockLine: boolean(value.clockLine, DEFAULT_CONFIG.clockLine),
    taskReceipts: boolean(value.taskReceipts, DEFAULT_CONFIG.taskReceipts),
    receiptMaxChars: integer(value.receiptMaxChars, DEFAULT_CONFIG.receiptMaxChars, 200, 8000),
    taskTimeoutMinutes: integer(value.taskTimeoutMinutes, DEFAULT_CONFIG.taskTimeoutMinutes, 1, 10080),
    taskTimeouts: boolean(value.taskTimeouts, DEFAULT_CONFIG.taskTimeouts),
    askTimeoutMinutes: integer(value.askTimeoutMinutes, DEFAULT_CONFIG.askTimeoutMinutes, 1, 10080),
    askPreset: typeof value.askPreset === 'string' ? value.askPreset.trim().slice(0, 120) : DEFAULT_CONFIG.askPreset,
    askArchiveOnClose: boolean(value.askArchiveOnClose, DEFAULT_CONFIG.askArchiveOnClose),
    branchMaxEvents: integer(value.branchMaxEvents, DEFAULT_CONFIG.branchMaxEvents, 0, 1000000),
    receiptBatchMs: integer(value.receiptBatchMs, DEFAULT_CONFIG.receiptBatchMs, 0, 600000),
    // Where a tree's roots start. Clamped, not rejected: a number outside 1–9 is
    // a typo to correct, not a reason to refuse every configuration key.
    rootLevel: clampRootLevel(value.rootLevel),
    // The preset names that may serve as the main brain, in priority order.
    mainBrainPresets: presetList(value.mainBrainPresets, DEFAULT_CONFIG.mainBrainPresets),
    // Who a listing shows. Only the exact word `hierarchy` opts back into the
    // narrowing; anything else means "everybody", because the failure mode of the
    // narrow rule is a caller that cannot find a Session it needs and has no way
    // to ask for it.
    listVisibility: value.listVisibility === 'hierarchy' ? 'hierarchy' : DEFAULT_CONFIG.listVisibility,
    // The main brain id (主脑 ID): plugin config first, then
    // <DSH_HOME>/session-core/mainbrain.json. Only this key is read — the old
    // spellings were dropped outright on 2026-11-30 ("失效就失效").
    mainBrainId: nonEmptyString(value.mainBrainId, DEFAULT_CONFIG.mainBrainId, 512),
    // Whether the caller named the main brain explicitly (vs. the built-in default):
    // an explicit value outranks the data file.
    mainBrainIdExplicit: hasText(value.mainBrainId),
    // Delivery archive. A partially written block keeps the other keys at their
    // defaults instead of dropping the whole thing: an owner who only wants to
    // turn it off should not have to restate the retention.
    messages: normalizeMessages(value.messages),
    // The mailbox. A partial block keeps every other field at its default, and
    // an empty string never blanks a field a lower layer filled — see
    // `normalizeMailConfig`.
    mail: normalizeMailConfig(value.mail),
  };
}

/**
 * Normalize the `messages` block.
 * @param {unknown} raw - whatever the config carried (often undefined).
 * @returns {{enabled:boolean, retentionDays:number}} the block.
 */
function normalizeMessages(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  return {
    enabled: boolean(source.enabled, DEFAULT_CONFIG.messages.enabled),
    retentionDays: integer(source.retentionDays, DEFAULT_CONFIG.messages.retentionDays, 1, 3650),
  };
}

/** Read a boolean, falling back to the default for anything else. */
function boolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** Read one trimmed, non-empty string inside a length bound, or fall back. */
/** Whether a value is a non-empty string. */
function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function nonEmptyString(value, fallback, limit) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed === '') return fallback;
  return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed;
}

/** Read an integer inside `[min, max]`, falling back for anything else. */
function integer(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  if (value < min || value > max) return fallback;
  return value;
}

/**
 * Read a finite decimal inside `[min, max]`, falling back for anything else.
 *
 * `sleepDetectSeconds` is the one duration that benefits from a fractional value
 * (1.5 s is a better floor than 1 s or 2 s), so it gets its own reader instead of
 * being rounded through {@link integer}.
 * @param {unknown} value - the configured value.
 * @param {number} fallback - the default value.
 * @param {number} min - inclusive lower bound.
 * @param {number} max - inclusive upper bound.
 * @returns {number} the effective value.
 */
function decimal(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (value < min || value > max) return fallback;
  return value;
}

/**
 * Read a list of preset names: trimmed, de-duplicated, at most 16 entries.
 *
 * An empty or unreadable list falls back to the default — "no preset may be the
 * main brain" is not a configuration this plugin supports, it is a dead one.
 * @param {unknown} value - the configured value.
 * @param {readonly string[]} fallback - the default list.
 * @returns {string[]} the effective list.
 */
function presetList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name === '' || out.includes(name)) continue;
    out.push(name.length > 120 ? name.slice(0, 120) : name);
    if (out.length >= 16) break;
  }
  return out.length === 0 ? [...fallback] : out;
}

/**
 * Read one of a fixed set of strings.
 *
 * An unknown spelling falls back to the default instead of failing the whole
 * configuration: a typo in `sendAfterWait` must not make the plugin refuse to
 * start, and the fallback is always the conservative choice.
 * @param {unknown} value - the configured value.
 * @param {string} fallback - the default value.
 * @param {readonly string[]} allowed - the accepted spellings.
 * @returns {string} the effective value.
 */
function choice(value, fallback, allowed) {
  if (typeof value !== 'string') return fallback;
  const name = value.trim().toLowerCase();
  return allowed.includes(name) ? name : fallback;
}
