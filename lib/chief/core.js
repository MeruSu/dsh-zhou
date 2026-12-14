/**
 * The session-core core.
 *
 * The core turns "push a message into another Session" into an operation the
 * DSH runtime already performs for non-human input: the target Agent is resumed
 * if it is cold, and the message is admitted to its inbox as a next-Turn prompt,
 * which wakes its driver. A message for a running Session waits in that inbox
 * until the Session reaches its next natural turn boundary.
 *
 * Presentation is part of the contract. By default the message carries the DSH
 * `agent-message` source, so the receiving Web UI shows it as a left, full-width
 * "task message received" card rather than a right-aligned bubble that looks
 * like the local user typed it. The legacy `sessionController.prompt()` path
 * (which recorded an ordinary `user` message) was removed in 1.2.6.
 * Either way no Session has to be paused, copied from, or pasted into by hand.
 *
 * Everything host-specific enters through the injected `ctx`, so this module
 * stays free of plugin-runtime imports and can be unit-tested with a fake host.
 *
 * @module dsh-session-core/core
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { renderEnvelope, parseEnvelope } from './envelope.js';
import { createMessageSearch } from './message-search.js';
import {
  DEFAULT_LIMIT as DEFAULT_FIND_LIMIT,
  DEFAULT_WINDOW_DAYS as DEFAULT_FIND_WINDOW_DAYS,
  searchLedgers,
} from './message-index.js';
import { resolveSessionQuery, resolveWorkspaceQuery, sameWorkspace } from './resolve.js';
import { KIND_VALUES, normalizeConfig } from './config.js';
import { makeHierarchy } from './tree.js';
import { sharedSpeechRuntime } from './speech-runtime.js';
import { layoutPath, resolveLayout } from './layout.js';
import { resolveMainBrain } from './main-brain.js';
import { LeaseLedger, leasePath } from './leases.js';
import { AttentionLedger, RoleRegistry, ROLE_VALUES, TASK_STATUS_VALUES, TaskLedger, samePath } from './coordination.js';
import { buildHandoffArtifact, openSession } from './handoff.js';
import { RosterLedger, rosterPath } from './roster.js';
import { requireHome, resolveDshHome } from './home.js';
import { configureFileLock, withFileLock } from './file-lock.js';
import { mergeRoster } from './roster-merge.js';
import { resolveCurrentPreset } from './preset-read.js';
import { resolveLedgerPath } from './preset-write.js';
import { clampInteger } from './clamp.js';
import { markTaskDone } from './memo.js';
import { recordDelivery, throttleWarnings } from './message-archive.js';
import { createSweeper } from './sweep.js';
import { formatClockLine, localOffsetMinutes } from './clock.js';
import {
  mergeStateSnapshots,
  quarantineStateSync,
  readStateSync,
  rotateStateSync,
  statePaths,
  stateWeight,
  verifyStateText,
  writeStateAtomic,
} from './state-store.js';

/** How often the timeout sweeper compares deadlines with the clock. */
const TIMEOUT_SWEEP_MS = 60_000;

/** Optional message kinds accepted by the core. */
const KIND_SET = new Set(KIND_VALUES);

/**
 * Source kind carried by a delivery that must not look like local typing.
 *
 * DSH declares `agent-message` for "another agent addressed this Session" and
 * the Web UI renders it as a non-human card. The producer-specific fields the
 * core adds beside it (`busMessageId`, `threadId`, `hop`) ride in the same
 * durable source; they are what makes a retried delivery idempotent.
 */
const NOTICE_SOURCE_KIND = 'agent-message';

/**
 * Source kind carried by the per-turn task card.
 *
 * The card is a user-role message the core inserts in front of the model's input,
 * so it must be distinguishable from a real human turn: the Web UI keys its
 * rendering on `source.kind`, and the injection is skipped when one is already
 * present in the turn.
 */
const TASK_CARD_SOURCE_KIND = 'session-core-task-card';

/**
 * Source kind carried by the per-turn clock line.
 *
 * One line of local time, appended as a user-role message on the first step of
 * a turn and skipped on every later step of the same turn. It replaces the
 * kernel's time-context Section, which printed a UTC reading next to a local
 * one and was routinely read wrong.
 */
const CLOCK_SOURCE_KIND = 'session-core-clock';

/**
 * The cancel cause a 2.6.0 interrupt carries.
 *
 * `cancel()` copies only `kind` from a cause (plus `reason` for `hook`), so
 * anything else put on this object is dropped. `hook` is the only honest kind
 * for "a plugin decided to cut this turn": `user` would write a fake "the human
 * pressed stop" into the Session log and `disposed` would make the goal driver
 * disarm. The reason string is greppable in `turn/end` afterwards.
 */
const INTERRUPT_CAUSE = Object.freeze({ kind: 'hook', reason: 'meru-send-interrupt' });

/** Window the interrupt breakers are measured over. */
const INTERRUPT_WINDOW_MS = 60_000;

/** How many claimed message ids are remembered for delivery-state reporting. */
const MAX_CLAIMED_MESSAGES = 2000;
/**
 * How many inbox entries one target remembers as "already carried in a batch".
 *
 * An entry the inbox refused to remove stays put, and a claimed entry is never
 * removed — so without this memory the next interrupt folds the same text into
 * the batch again, and the one after that folds it a third time. The text ends
 * up in the conversation as many times as the target was interrupted. FIFO, so
 * the oldest id is forgotten first and a long-running Session keeps a bounded
 * footprint per target.
 */
const MAX_CARRIED_NOTICES = 256;

/** The Session id of an Agent handle: the Session object is authoritative, `id` is the fallback. */
function sessionIdOf(agent) {
  const fromSession = agent?.session?.id;
  if (typeof fromSession === 'string' && fromSession !== '') return fromSession;
  return typeof agent?.id === 'string' ? agent.id : '';
}

/** Sessions remembered by the clock injection, bounded like the other ledgers. */
const MAX_CLOCK_TURNS = 2000;

/** Task states that still represent work someone has to answer for. */
const LIVE_TASK_STATUSES = new Set(['open', 'in_progress', 'blocked', 'ready']);

/** Upper bound on the event window scanned when reading a transcript tail. */
const MAX_SCAN_EVENTS = 200000;

/** Upper bound on remembered threads and messages in the persisted ledger. */
const MAX_THREADS = 400;
const MAX_MESSAGES = 1000;

/** A delivery was refused; `code` is the machine-readable reason. */
export class BusError extends Error {
  /**
   * @param {string} code - stable reason code (for example `hop_budget_exhausted`).
   * @param {string} message - human-readable explanation.
   * @param {object} [details] - extra facts for the caller and the audit record.
   */
  constructor(code, message, details = {}) {
    super(`[${code}] ${message}`);
    this.name = 'BusError';
    this.code = code;
    this.details = details;
  }
}

/**
 * The conversation ledger.
 *
 * Loop protection must count hops **per conversation**, not per Session: one
 * Session routinely talks to several peers, and a per-Session counter lets an
 * unrelated peer consume the budget of a conversation it is not part of. So a
 * thread owns the hop count, and only a hand-off to the other side increments
 * it. Naming the thread or the message it answers continues that thread; so does
 * writing again to a peer that has not answered yet. Anything else starts a new
 * thread at hop 1.
 */
export class ThreadLedger {
  /** @type {Map<string, {id: string, hop: number, participants: string[], lastMessageId: string, lastFrom: string, lastTo: string, awaitingReplyFrom: string|undefined, lastAt: number}>} */
  #threads = new Map();
  /** @type {Map<string, {threadId: string, messageId: string, from: string, hop: number, at: number}>} */
  #inbound = new Map();
  /** @type {Map<string, {threadId: string, at: number, from: string, to: string}>} */
  #messages = new Map();

  /**
   * The thread a send continues, if any.
   *
   * A send continues a thread when the caller names one (`thread`), names the
   * message it answers (`reply_to`), or is writing again to a peer that has not
   * answered yet: a follow-up belongs to the conversation it follows, never to a
   * parallel one. Anything else starts a thread of its own.
   * @param {object} input - `{senderId, targetId, replyTo, threadId}`.
   * @returns {{threadId: string, hop: number, replyTo?: string, continued: boolean}} the thread context.
   */
  next(input) {
    if (input.newThread !== true) {
      const continuation = this.#continuation(input);
      if (continuation !== undefined) return continuation;
    }
    return { threadId: `t-${randomUUID().replace(/-/g, '').slice(0, 12)}`, hop: 1, continued: false };
  }

  /**
   * The thread context this send continues, when there is one.
   *
   * A `newThread` send skips every continuation rule. A `closing` send still
   * costs the hop it hand-offs (see #hopFor) but is exempt from the budget
   * refusal, so a thread that ran out of budget can always be closed cleanly.
   * @param {object} input - `{senderId, targetId, replyTo, threadId, closing}`.
   * @returns {{threadId: string, hop: number, replyTo?: string, continued: true}|undefined} the continued context.
   */
  #continuation(input) {
    const resume = (known, replyTo) => ({
      threadId: known.id,
      hop: this.#hopFor(known, input.senderId),
      ...replyTo === undefined ? {} : { replyTo },
      continued: true,
    });
    if (typeof input.threadId === 'string' && input.threadId !== '') {
      const known = this.#threads.get(input.threadId);
      if (known === undefined) {
        return {
          threadId: input.threadId,
          hop: 1,
          ...input.replyTo === undefined ? {} : { replyTo: input.replyTo },
          continued: true,
        };
      }
      return resume(known, input.replyTo);
    }
    if (typeof input.replyTo === 'string' && input.replyTo !== '') {
      const owner = this.#messages.get(input.replyTo)?.threadId;
      const known = owner === undefined ? undefined : this.#threads.get(owner);
      if (known !== undefined) return resume(known, input.replyTo);
    }
    // Writing again before the peer answered: without this the second message
    // opens a parallel thread and the first one stays pending until it is pruned,
    // so a "here is one more detail" after a long body would strand the request.
    const pending = this.#pending(input.senderId, input.targetId);
    if (pending !== undefined) return resume(pending, pending.lastMessageId);
    const inbound = this.#inbound.get(input.senderId);
    // Only the peer that just wrote to us continues this conversation; sending
    // to anybody else is a new conversation with its own budget.
    if (inbound !== undefined && inbound.from === input.targetId) {
      const known = this.#threads.get(inbound.threadId);
      if (known !== undefined) return resume(known, inbound.messageId);
    }
    return undefined;
  }

  /**
   * The hop a send lands on.
   *
   * Only a hand-off to the other side costs a hop. A second message from the
   * side that already holds the turn is the same hand-off still going on, so a
   * caller pushing two updates in a row does not spend the budget that exists to
   * stop two Sessions from bouncing.
   * @param {object|undefined} thread - the thread being continued, if known.
   * @param {string} senderId - the Session sending now.
   * @returns {number} the hop number this send lands on.
   */
  #hopFor(thread, senderId) {
    if (thread === undefined || thread.lastFrom !== senderId) return (thread?.hop ?? 0) + 1;
    return thread.hop;
  }

  /**
   * The newest thread in which `peerId` still owes `selfId` an answer.
   * @param {string} selfId - the Session sending now.
   * @param {string} peerId - the Session being written to.
   * @returns {object|undefined} the pending thread, if there is one.
   */
  #pending(selfId, peerId) {
    return this.threadsOf(selfId).find((thread) => thread.awaitingReplyFrom === peerId);
  }

  /**
   * Record one delivered message on both sides of the ledger.
   * @param {object} input - `{threadId, hop, messageId, fromId, toId, at, taskId}`.
   * @returns {void}
   */
  record(input) {
    const existing = this.#threads.get(input.threadId);
    const participants = new Set(existing?.participants ?? []);
    participants.add(input.fromId);
    participants.add(input.toId);
    const closing = input.closing === true;
    const maxHops = Math.max(existing?.maxHops ?? 0, typeof input.maxHops === 'number' ? input.maxHops : 0);
    const preview = typeof input.preview === 'string' ? input.preview : undefined;
    // The task sticks to the thread: a follow-up that does not restate it still
    // belongs to the same requirement, which is what the card and the receipts
    // rely on.
    const taskId = typeof input.taskId === 'string' && input.taskId !== '' ? input.taskId : existing?.taskId;
    this.#threads.set(input.threadId, {
      id: input.threadId,
      hop: input.hop,
      participants: [...participants].slice(0, 4),
      lastMessageId: input.messageId,
      lastFrom: input.fromId,
      lastTo: input.toId,
      awaitingReplyFrom: closing ? undefined : input.toId,
      lastAt: input.at,
      ...maxHops > 0 ? { maxHops } : {},
      ...taskId === undefined ? {} : { taskId },
      ...typeof input.kind === 'string' ? { lastKind: input.kind } : {},
      ...preview === undefined ? {} : { lastPreview: preview },
      closed: closing,
    });
    this.#inbound.set(input.toId, {
      threadId: input.threadId,
      messageId: input.messageId,
      from: input.fromId,
      hop: input.hop,
      at: input.at,
    });
    this.#messages.set(input.messageId, {
      threadId: input.threadId,
      at: input.at,
      from: input.fromId,
      to: input.toId,
    });
    this.#prune();
  }

  /**
   * The peer of the newest message this Host recorded in either direction.
   *
   * `mps_send`'s `to: "latest"` needs one fact — who this Session talked to last
   * — and the message table already holds it: every delivered message is stored
   * as `{threadId, at, from, to}` (see {@link ThreadLedger#record}), so the peer
   * is the `from`/`to` side that is not the caller. This is a read over existing
   * records, not a new field: nothing extra is persisted.
   * @param {string} sessionId - the Session asking.
   * @returns {{sessionId: string, messageId: string, at: number, from: string, to: string, direction: 'inbound'|'outbound'}|null} the peer, or null when nothing qualifies.
   */
  lastPeer(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    let best;
    for (const [messageId, record] of this.#messages) {
      if (record.from !== sessionId && record.to !== sessionId) continue;
      if (best === undefined || record.at >= best.record.at) best = { messageId, record };
    }
    if (best === undefined) return null;
    const { record, messageId } = best;
    const outbound = record.from === sessionId;
    const peer = outbound ? record.to : record.from;
    if (typeof peer !== 'string' || peer === '') return null;
    return { sessionId: peer, messageId, at: record.at, from: record.from, to: record.to, direction: outbound ? 'outbound' : 'inbound' };
  }

  /**
   * One thread by id.
   * @param {string} threadId - thread id.
   * @returns {object|undefined} the thread record.
   */
  thread(threadId) {
    return this.#threads.get(threadId);
  }

  /**
   * When a message was sent, for `mps_read since` and thread views.
   *
   * The message table holds every message this Host delivered in either
   * direction, so an id the caller saw in an inbound envelope resolves here too,
   * not only ids the caller sent.
   * @param {string} messageId - message id.
   * @returns {{threadId: string, at: number}|undefined} the message record.
   */
  message(messageId) {
    const sent = this.#messages.get(messageId);
    if (sent !== undefined) return sent;
    // The inbox row outlives the message table when the oldest entries are
    // pruned, and it is the only record left for a message this Host received.
    for (const record of this.#inbound.values()) {
      if (record.messageId === messageId) return { threadId: record.threadId, at: record.at };
    }
    return undefined;
  }

  /**
   * Which Session sent one message this Host recorded.
   *
   * The delivery policy needs exactly this answer: a reply whose `reply_to` is
   * the peer's own message is the conclusion the peer is waiting for, so it may
   * cut into the peer's running turn. Only recorded messages resolve here; an
   * unknown id simply yields `undefined` and the caller keeps the normal mode.
   * @param {string} messageId - message id, as seen in an envelope or receipt.
   * @returns {string|undefined} the sender's Session id.
   */
  senderOf(messageId) {
    return this.#messages.get(messageId)?.from;
  }

  /**
   * Every thread one Session participates in, newest first.
   * @param {string} sessionId - Session id.
   * @returns {object[]} matching thread records.
   */
  threadsOf(sessionId) {
    return [...this.#threads.values()]
      .filter((thread) => thread.participants.includes(sessionId))
      .sort((left, right) => right.lastAt - left.lastAt);
  }

  /** Serializable snapshot of the ledger. */
  toJSON() {
    return {
      threads: [...this.#threads.values()],
      inbound: [...this.#inbound.entries()],
      messages: [...this.#messages.entries()],
    };
  }

  /**
   * Adopt a snapshot written by an earlier Host process.
   * @param {object} [data] - snapshot from {@link ThreadLedger#toJSON}.
   * @returns {void}
   */
  restore(data) {
    if (data === null || typeof data !== 'object') return;
    if (Array.isArray(data.threads)) for (const thread of data.threads) if (thread?.id !== undefined) this.#threads.set(thread.id, thread);
    if (Array.isArray(data.inbound)) for (const [key, value] of data.inbound) if (typeof key === 'string' && value !== undefined) this.#inbound.set(key, value);
    if (Array.isArray(data.messages)) for (const [key, value] of data.messages) if (typeof key === 'string' && value !== undefined) this.#messages.set(key, value);
    this.#prune();
  }

  /** Keep the ledger bounded so a long-lived Host cannot grow it forever. */
  #prune() {
    if (this.#threads.size > MAX_THREADS) {
      for (const thread of [...this.#threads.values()].sort((left, right) => left.lastAt - right.lastAt).slice(0, this.#threads.size - MAX_THREADS)) {
        this.#threads.delete(thread.id);
      }
    }
    if (this.#messages.size > MAX_MESSAGES) {
      for (const [id, record] of [...this.#messages.entries()].sort((left, right) => left[1].at - right[1].at).slice(0, this.#messages.size - MAX_MESSAGES)) {
        this.#messages.delete(id);
      }
    }
  }
}

/**
 * Owns every session-core operation.
 */
export class ChiefCore {
  /** @type {Map<string, number>} Session -> the last turn that got a clock line. */
  #clockTurns = new Map();

  /** Throttled warning for a failing delivery archive (see #warnArchive). */
  #archiveWarn;

  /**
   * @param {object} options - construction options.
   * @param {object} options.ctx - plugin context carrying `sessionController`, `workspaceRegistry`, `sessions`.
   * @param {object} [options.config] - raw plugin config.
   * @param {{info?: Function, warn?: Function, error?: Function}} [options.logger] - host logger.
   * @param {() => number} [options.clock] - epoch-millisecond clock (tests).
   * @param {() => string} [options.idFactory] - message id factory (tests).
   * @param {boolean} [options.persist] - read and write `<DSH_HOME>/session-core/state.json` (default true).
   */
  constructor({ ctx, config, logger, clock, idFactory, persist }) {
    /** @type {object} */
    this.ctx = ctx;
    /** @type {ReturnType<typeof normalizeConfig>} */
    this.config = normalizeConfig(config);
    this.logger = logger ?? {};
    // The two shared ledgers take a cross-process lock in one DSH_HOME (3.12.0).
    configureFileLock({ ...this.config.fileLock, logger: this.logger });
    /**
     * Why the last roster write was refused by the file lock, when it was: kept
     * so a tool receipt can say `persisted:false` *and* why.
     * @type {{code:string, message:string}|undefined}
     */
    this.rosterWriteBlocked = undefined;
    this.clock = clock ?? (() => Date.now());
    this.idFactory = idFactory ?? (() => randomUUID().replace(/-/g, '').slice(0, 12));
    this.ledger = new ThreadLedger();
    /** Shared write leases: who is editing which paths in which workspace. */
    this.leaseLedger = new LeaseLedger({ clock: this.clock });
    /** Who coordinates a workspace, which work is open, and which question blocks it. */
    const refuse = (code, message, details) => this.#reject(code, message, details);
    this.roleRegistry = new RoleRegistry({ clock: this.clock, reject: refuse });
    this.taskLedger = new TaskLedger({ clock: this.clock, idFactory: this.idFactory, reject: refuse });
    /** The durable roster of addressable agents, keyed by sessionId. */
    this.roster = new RosterLedger({ clock: this.clock, reject: refuse });
    /** @type {Set<string>} Branch children: the only Sessions `mps_expand` may read. */
    this.branchIds = new Set();
    this.attentionLedger = new AttentionLedger({
      clock: this.clock,
      idFactory: this.idFactory,
      reject: refuse,
      tasks: this.taskLedger,
    });
    this.auditQueue = Promise.resolve();
    /** @type {Set<string>} `taskId:status` keys already receipted, so one completion never reports twice. */
    this.completionReceipts = new Set();
    /** @type {Map<string, {items: object[], timer: ReturnType<typeof setTimeout>|undefined}>} receipts waiting out `receiptBatchMs`, keyed by recipient. */
    this.receiptBatches = new Map();
    /**
     * Bus message ids a target has actually taken out of its inbox.
     *
     * Filled from the `agent/inbox/claimed` event rather than by polling the
     * inbox and the transcript: a claim is the kernel saying "this message is
     * being consumed now", which is the only fact that distinguishes "still
     * waiting" from "already read". Bounded, oldest evicted.
     * @type {Map<string, number>}
     */
    this.claimedMessages = new Map();
    /** @type {Map<string, {at: number[], last: number}>} interrupt history per target Session. */
    this.interrupts = new Map();
    /**
     * Which inbox entries each target has already had folded into an interrupt
     * batch, and how many interrupts have tried to carry them. Keeps a text that
     * never leaves the inbox from being repeated on every interrupt; bounded per
     * target, oldest entry evicted first.
     * @type {Map<string, Map<string, number>>}
     */
    this.carriedNotices = new Map();
    /**
     * How many real interrupts and how many turn-boundary skips (3.20.14).
     *
     * Two counters on purpose: a boundary skip is not an interrupt she chose
     * to do, and folding them together would make "how often do we abort a
     * turn" unanswerable.
     */
    this.interruptStats = { turns: 0, boundarySkipped: 0 };
    /** @type {{settledMs:number, lastTurnEndAgoMs:number|null}|undefined} last measured idle settle. */
    this.lastIdleSettle = undefined;
    /** @type {Map<string, number[]>} interrupt history per unordered Session pair. */
    this.interruptPairs = new Map();
    /** @type {ReturnType<typeof setInterval>|undefined} the one timeout sweeper. */
    this.timeoutTimer = undefined;
    this.persist = persist !== false;
    this.saveTimer = undefined;
    /** @type {Promise<void>} tail of the serialized write queue (see #queuedWrite). */
    this.writeChain = Promise.resolve();
    /** Unique-per-write suffix for temp files, so two saves never share one name. */
    this.writeSeq = 0;
    /**
     * Fields this process changed since the last successful roster save, keyed
     * by sessionId (3.9.2). A save merges the file back in and lets these win,
     * so a decision this Host made is never reverted by a stale disk copy — and
     * a field it did not touch is never reverted *to* an old value either.
     * @type {Map<string, Set<string>>}
     */
    this.rosterDirty = new Map();
    /** Bumped on every roster mutation; a save spanning a bump schedules one catch-up. */
    this.rosterGeneration = 0;
    /** True while the single catch-up save is queued or running. */
    this.rosterCatchUpPending = false;
    /** @type {Map<string, number>} last time a repeating line was printed, by kind. */
    this.warnThrottle = new Map();
    /** Where the opt-in roster write trace goes (see #rosterTrace). */
    this.rosterTracePath = process.env.MPS_ROSTER_TRACE_PATH
      ?? 'C:\\Meru\\Shared\\ledger\\roster-write-trace.log';
    // 3.20.9 — how many roster saves were skipped because the merged table
    // already matched the file byte for byte. Read by the trace and by tests;
    // never reset, so it is a lifetime count for this process.
    this.rosterSaveSkipped = 0;
    /** @type {boolean} whether the "trace cannot be written" warning was printed. */
    this.rosterTraceFailed = false;
    /**
     * What the last load actually found.
     *
     * `{ loaded: false, reason: 'parse' | 'empty' | 'read' | 'missing' }` is a
     * hard stop for saving: an unreadable file is evidence, not licence to
     * write an empty snapshot over it (2026-11-29 03:46 lost seven tasks that
     * way).
     * @type {{ loaded: boolean, reason: string, weight: number, at: number }}
     */
    this.stateHealth = { loaded: false, reason: 'not-loaded', weight: 0, at: 0 };
    /** How many rotated copies to keep beside `state.json`. */
    // Bind to the Harness home this core was created in: a debounced write must
    // never land in whatever home the process happens to point at later.
    //
    // 3.20.11: a home that is set but not absolute is worse than no home — it
    // writes beside the working copy under whatever name it carries, and the
    // classic way to get one is `process.env.DSH_HOME = undefined`, which in
    // Node stores the *string* "undefined" instead of unsetting the variable.
    // Refuse to persist rather than refuse to start: an unset home is normal
    // (tests, one-off tools), a bogus one is a bug worth saying out loud.
    // 3.34.13: DSH 0.3 no longer exports DSH_HOME into plugin hosts, so a missing
    // variable means "the default home", not "no home" — every sibling module
    // already reads it that way. Reading it raw here made mps_find / mps_read /
    // mps_speak / the audit log behave as if the home did not exist. A value that
    // is present but bogus still hits the guard below and turns persisting off.
    const home = resolveDshHome();
    let homeUsable = true;
    try {
      requireHome(home, 'DSH_HOME');
    } catch (error) {
      homeUsable = false;
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`persisting is off for this run: ${error.message}`);
      }
    }
    if (!homeUsable) this.persist = false;
    this.home = homeUsable ? home : undefined;
    // Everything that touches the disk from here on uses this one, so a bogus
    // home cannot sneak past the guard through the pointer file or the sweep.
    const usableHome = homeUsable ? this.home : undefined;
    // The main brain id is data, not code. Since 3.3.3 the order is: the pointer
    // file (never overwritten), then the configured value, then the built-in
    // default — the last two are bootstrap values for a home that has no file yet.
    // An unreadable file is left untouched: one evidence copy, one warning, and
    // this run carries the bootstrap value in memory (see main-brain.js).
    const pointer = resolveMainBrain({
      home: usableHome,
      explicitConfig: this.config.mainBrainIdExplicit === true ? this.config.mainBrainId : '',
      fallback: this.config.mainBrainId,
      warn: (message) => {
        if (typeof this.logger.warn === 'function') this.logger.warn(message);
      },
    });
    this.config.mainBrainId = pointer.mainBrainId;
    /** Where the main brain id came from: 'config' | 'file' | 'default'. */
    this.mainBrainSource = pointer.source;
    /** How the pointer file looked: 'ok' | 'absent' | 'unreadable'. */
    this.mainBrainHealth = pointer.health;
    /**
     * The boot sweep: the first write after boot prunes the expired delivery
     * archive and the closed tasks, once, in one pass. Nothing runs at startup.
     * See chief/sweep.js for why it is a memory flag and not a timer.
     */
    this.sweeper = this.config.messages.enabled
      ? createSweeper({
        home: usableHome,
        retentionDays: this.config.messages.retentionDays,
        logger: this.logger,
        clock: this.clock,
        pruneTasks: () => {
          const removed = this.taskLedger.prune();
          if (removed > 0) this.#scheduleSave();
          return removed;
        },
      })
      : undefined;
    // The level ruler, read once at start (3.1.0): <DSH_HOME>/storages/session-layout.json
    // wins over the preset config, which wins over the default 3. A file that is
    // present but unusable is a warning, never a failed start. 3.9.1: this
    // snapshot only feeds the startup warning and the first #hierarchy() call;
    // every later call re-reads via resolveLayout, so editing the file does not
    // need a restart.
    // No usable home means nothing to read: never fall back to the real user's
    // layout file just because the environment is broken (3.20.11).
    this.layoutFile = usableHome === undefined ? undefined : layoutPath(usableHome);
    const emptyLayout = () => ({ ok: false, reasons: ['missing'], path: '', rootLevel: null, leaderPattern: null });
    const layout = resolveLayout({
      config: this.config.rootLevel,
      file: this.layoutFile,
      read: usableHome === undefined ? emptyLayout : undefined,
    });
    this.layoutRootLevel = layout.rootLevel;
    this.layoutSource = layout.source;
    this.layoutPath = layout.path;
    this.layoutWarnings = new Set();
    for (const warning of layout.warnings) {
      // Seed the once-per-process set here too, or the first listing would say
      // the same thing again a moment after startup did.
      this.layoutWarnings.add(warning);
      if (typeof this.logger.warn === 'function') this.logger.warn(warning);
    }
    if (this.persist) {
      this.#loadState();
      this.#loadRoster();
    }
  }

  /** The `sessionController` service, resolved lazily so load order never matters. */
  get sessionsApi() {
    const service = this.ctx.sessionController;
    if (service === undefined) throw new Error('session-core: the sessionController service is unavailable in this Host');
    return service;
  }

  /** The `workspaceRegistry` service when the Host provides one. */
  get workspacesApi() {
    return this.ctx.get?.('workspaceRegistry') ?? this.ctx.workspaceRegistry;
  }

  /** The live-Session store when the Host provides one. */
  get sessionStore() {
    return this.ctx.get?.('sessions') ?? this.ctx.sessions;
  }

  /**
   * List the Sessions this Host can see, newest activity first.
   * @param {object} [options] - listing options.
   * @param {string} [options.query] - optional case-insensitive filter over id, title, and cwd.
   * @param {boolean} [options.includeSubagents] - include subagent-owned Sessions.
   * @param {number} [options.limit] - maximum rows.
   * @param {number} [options.offset] - rows to skip, for paging past the first page.
   * @param {number} [options.updatedWithinMinutes] - keep Sessions active within this window.
   * @param {boolean} [options.activeOnly] - keep only Sessions this caller already shares a thread with.
   * @param {string} [options.selfId] - the calling Session, used to mark `isSelf`.
   * @param {string} [options.selfCwd] - the calling Session's working directory.
   * @param {AbortSignal} [options.signal] - cancellation.
   * @returns {Promise<{sessions: Array<object>, total: number, returned: number, offset: number, hasMore: boolean}>} the listing.
   */
  async list(options = {}) {
    const rows = await this.rows(options.signal);
    const includeSubagents = options.includeSubagents === true;
    const limit = clampInteger(options.limit, this.config.listLimit, 1, 200);
    const offset = clampInteger(options.offset, 0, 0, 100000);
    const needle = String(options.query ?? '').trim().toLowerCase();
    const now = this.clock();
    const within = typeof options.updatedWithinMinutes === 'number' && Number.isFinite(options.updatedWithinMinutes)
      ? now - options.updatedWithinMinutes * 60000
      : undefined;
    const known = options.activeOnly === true && typeof options.selfId === 'string'
      ? new Set(this.ledger.threadsOf(options.selfId).flatMap((thread) => thread.participants))
      : undefined;
    const visible = rows
      .filter((row) => includeSubagents || row.targetable)
      .filter((row) => needle === '' || row.searchText.includes(needle))
      .filter((row) => within === undefined || row.updatedAt >= within)
      .filter((row) => known === undefined || known.has(row.sessionId))
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const registered = new Map(this.roleRegistry.list().map((record) => [record.sessionId, record]));
    const page = visible.slice(offset, offset + limit);
    const answers = await mapLimit(page, LIST_QUESTION_CONCURRENCY, (row) => (
      this.#busyAnswerFor(row, typeof options.selfId === 'string' ? options.selfId : '')
    ));
    const busyOf = new Map(page.map((row, index) => [row.sessionId, answers[index]]));
    return {
      total: visible.length,
      offset,
      returned: page.length,
      hasMore: offset + page.length < visible.length,
      sessions: page.map((row) => ({
        sessionId: row.sessionId,
        title: row.title ?? null,
        cwd: row.cwd ?? null,
        running: row.running,
        agentAvailable: row.agentAvailable,
        busy: busyOf.get(row.sessionId) === true,
        // 0.5.0: the Host did not answer, so "busy: false" here means "not known
        // to be busy". The flag says so instead of letting the reader assume.
        busyStale: busyOf.get(row.sessionId) === null,
        isSelf: row.sessionId === options.selfId,
        isSubagent: row.isSubagent,
        targetable: row.targetable,
        // Roles turn "the Session the user talks to" into an address that
        // survives restarts, so the listing has to show them.
        role: registered.get(row.sessionId)?.role ?? null,
        module: registered.get(row.sessionId)?.module ?? null,
        // Two Sessions editing one working directory is the failure the core can
        // see and the caller cannot: say so before work is pushed into it.
        sameCwdAsCaller: options.selfCwd !== undefined && sameWorkspace(row.cwd, options.selfCwd),
        updatedAt: row.updatedAt,
        updatedAtIso: new Date(row.updatedAt).toISOString(),
      })),
    };
  }

  /**
   * Resolve one target reference, or explain why it cannot be resolved.
   * @param {string} reference - id, id prefix, title, cwd, or an alias of the caller.
   * @param {object} [options] - options.
   * @param {string} [options.selfId] - the calling Session.
   * @param {boolean} [options.allowSelf] - whether the caller may target itself.
   * @param {AbortSignal} [options.signal] - cancellation.
   * @returns {Promise<object>} the normalized target row.
   */
  async resolveTarget(reference, options = {}) {
    const rows = await this.rows(options.signal);
    // A Session has one name — its title — so the shared resolver owns every
    // reference: full id first, then the title, then a reported ambiguity.
    const outcome = resolveSessionQuery(rows, reference, {
      selfId: options.selfId,
      allowSelf: options.allowSelf ?? this.config.allowSelf,
    });
    if (outcome.ok) return outcome.row;
    const candidates = outcome.candidates.length === 0
      ? ''
      : ` Candidates: ${outcome.candidates.map(formatCandidate).join('; ')}`;
    throw new Error(`${outcome.message}.${candidates}`);
  }

  /**
   * Queue one sentence for the speaker (3.21.0).
   *
   * The Host cannot make a sound: it hands the sentence to the mailbox that the
   * browser half polls, and the browser plays it. With `wait: true` this stays
   * open until the browser reports how the clip ended, because "did the user
   * actually hear it" is the only question that makes waiting worth anything.
   *
   * @param {object} input - speech request.
   * @param {string} input.text - the sentence; at most 300 code points.
   * @param {boolean} [input.urgent] - priority 1 instead of 2.
   * @param {boolean} [input.wait] - hold the turn until the clip finishes.
   * @param {string} [input.voice] - one-off voice override.
   * @returns {Promise<object>} a receipt; a refusal carries `code` and `message`.
   */
  async speak(input = {}) {
    if (this.home === undefined) {
      return {
        ok: false,
        code: 'E_SPEAK_CONFIG',
        message: 'DSH_HOME is unknown, so <DSH_HOME>/dsh-zhou/speech.json cannot be located; nothing was spoken.',
      };
    }
    const runtime = this.#speechMessages();
    const queued = runtime.enqueue({
      text: input.text,
      urgent: input.urgent === true,
      voice: input.voice,
    });
    if (queued.ok !== true) return { ok: false, code: queued.code, message: queued.message };
    if (input.wait !== true) return { ok: true, id: queued.id, priority: queued.priority };
    const window = runtime.publicConfig().waitSeconds;
    const settled = await runtime.waitFor(queued.id, Math.max(1, window) * 1000);
    if (settled === null) {
      // Nothing reported back inside the window — usually no browser is open.
      // Say so plainly rather than pretending it played.
      return {
        ok: true,
        id: queued.id,
        priority: queued.priority,
        played: false,
        queuedMs: Math.max(1, window) * 1000,
        playedMs: 0,
        message: `nothing reported back within ${window} s; the clip was handed to the player but no window played it.`,
      };
    }
    const queuedMs = Math.max(0, (settled.startedAt ?? settled.queuedAt ?? 0) - (settled.queuedAt ?? 0));
    return {
      ok: true,
      id: queued.id,
      priority: queued.priority,
      played: settled.status === 'played',
      interrupted: settled.status === 'interrupted',
      queuedMs,
      playedMs: settled.playedMs ?? 0,
    };
  }

  /** The one speech runtime for this Home; created lazily, kept for the process. */
  #speechMessages() {
    if (this.speechRuntime === undefined) {
      this.speechRuntime = sharedSpeechRuntime({
        home: () => this.home,
        warn: (line) => { if (typeof this.logger?.warn === 'function') this.logger.warn(line) },
        fetchImpl: globalThis.fetch,
      });
    }
    return this.speechRuntime;
  }

  /**
   * Wait inside the caller's own turn for a target Session to move (3.9.1).
   *
   * This is `mps_wait`, and it is deliberately the opposite of `mps_send`: it
   * sends nothing, wakes nobody, takes no lock. It watches one target and
   * returns as soon as the target's next message appears (`until: "message"`,
   * the default) or as soon as it stops running (`until: "idle"`).
   *
   * The baseline is taken here, at the moment of the call, unless the caller
   * passed `since`; either way the receipt carries the baseline back so a
   * timeout can be resumed without losing whatever arrived in the gap.
   *
   * @param {object} input - wait request.
   * @param {string} input.to - target reference: name, unique prefix or full id.
   * @param {number} [input.timeoutSeconds] - window; default 30, clamped to 300.
   * @param {'message'|'idle'} [input.until] - what counts as "moved".
   * @param {string|number} [input.since] - ISO stamp or epoch ms to count from.
   * @param {object} input.caller - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} a receipt; a timeout is `{moved:false, reason:'timeout'}`, not an error.
   */
  async waitFor(input) {
    const startedAt = this.clock();
    const caller = input.caller ?? {};
    let target;
    try {
      target = await this.resolveTarget(input.to, { selfId: caller.id, signal: input.signal });
    } catch (error) {
      // A reference that matches nothing is a caller mistake, not a crash:
      // report it under this tool's own code so the caller knows what to fix.
      throw new BusError('E_WAIT_NO_TARGET', `mps_wait could not find a Session to wait on: ${error instanceof Error ? error.message : String(error)}`);
    }
    const targetId = target.sessionId;
    if (caller.id !== undefined && targetId === caller.id) {
      // Waiting on yourself is the deadlock this tool exists to avoid: the
      // caller's own turn cannot finish while it is waiting for itself.
      throw new BusError('E_WAIT_SELF', 'mps_wait refuses to wait on the calling Session itself: pick a different "to"');
    }
    if (target.archived === true || target.removed === true) {
      throw new BusError('E_WAIT_NO_TARGET', `"${targetId}" is archived or gone; there is nothing to wait for`);
    }

    const until = input.until === 'idle' ? 'idle' : 'message';
    const asked = typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds)
      ? input.timeoutSeconds
      : DEFAULT_WAIT_SECONDS;
    // The tool face promises 1–300 s: anything at or below zero is not "wait
    // no time", it is a caller mistake, so it rides the same clamp as 999 and
    // the receipt says so. A positive fraction stays as asked, which is what
    // the core-level tests use to keep a timeout at milliseconds.
    const clamped = asked > MAX_WAIT_SECONDS || asked <= 0;
    const seconds = Math.min(MAX_WAIT_SECONDS, asked > 0 ? asked : 1);
    const baseline = sinceMoment(input.since) ?? startedAt;
    const deadline = startedAt + seconds * 1000;

    let agent;
    try {
      agent = await this.#lookTargetAgent(targetId, input.signal);
    } catch {
      agent = undefined;
    }
    if (agent === undefined) {
      throw new BusError('E_WAIT_NO_TARGET', `"${targetId}" has no live Agent this Host can observe; nothing to wait for`);
    }

    let moved = false;
    let reason = 'timeout';
    let latestAt = '';
    let lastMessageId = '';
    let lastProbe = startedAt;
    let firstLook = true;
    for (;;) {
      const now = this.clock();
      if (until === 'idle') {
        if (!agentIsRunning(agent, { running: false })) {
          moved = true;
          // "already idle" is decided on the very first look, not by comparing
          // clocks: a non-running Agent at the start means there was nothing to
          // wait for at all, and the caller should be told that plainly.
          reason = firstLook ? 'already-idle' : 'idle';
        }
      } else {
        const moment = lastMessageMoment(typeof agent.session?.snapshotEvents === 'function'
          ? agent.session.snapshotEvents()
          : undefined);
        if (moment !== undefined && moment.at > baseline) {
          moved = true;
          reason = 'message';
          latestAt = new Date(Math.trunc(moment.at)).toISOString();
          lastMessageId = moment.id;
        }
      }
      if (moved) break;
      firstLook = false;
      if (now >= deadline) break;
      // A target that disappears mid-wait is not a timeout: say so at once, or
      // the caller waits the full window for a Session that no longer exists.
      if (now - lastProbe >= 1000) {
        lastProbe = now;
        const again = await this.#probeAgent(targetId);
        if (again === undefined) {
          reason = 'gone';
          break;
        }
      }
      await sleepFor(Math.min(100, Math.max(1, deadline - now)), input.signal);
    }

    const receipt = { moved, reason, waitedMs: Math.max(0, this.clock() - startedAt), since: new Date(Math.trunc(baseline)).toISOString() };
    if (latestAt !== '') receipt.latestAt = latestAt;
    if (lastMessageId !== '') receipt.lastMessageId = lastMessageId;
    if (clamped) {
      receipt.clamped = true;
      // Say which end was clamped: "1 s" and "300 s" mean very different things
      // to a caller who asked for 0 or for an hour.
      receipt.clampedTo = asked <= 0 ? 1 : MAX_WAIT_SECONDS;
    }
    return receipt;
  }

  /**
   * Push one message into another Session.
   *
   * Delivery is the whole contract: the message is written into the target's
   * inbox and the target reads it at its next natural turn boundary.
   * @param {object} input - send request.
   * @param {string} input.to - target reference.
   * @param {string} input.message - message body.
   * @param {boolean} [input.justAsk] - answer a busy target through a read-only stand-in (3.10.0).
   * @param {boolean} [input.force] - bypass the hop budget for this delivery.
   * @param {string} [input.taskId] - task (requirement) this message belongs to.
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the delivery receipt.
   */
  async send(input) {
    // 2.2.0: `mps_send` is the only delivery entry point now, so the non-empty
    // body check that used to live in `sendLeader` has to live here too.
    if (firstString(input.message) === undefined) {
      throw new BusError('message_required', 'mps_send needs a non-empty message');
    }
    const reference = typeof input.to === 'string' ? input.to.trim() : input.to;
    // A real Session always wins: a title such as "Main" must stay addressable
    // by name. Only when nothing resolves does `to: "main"` fall back to the
    // workspace's coordinating Session, which is exactly the one a user talks to.
    let target;
    try {
      target = await this.resolveTarget(reference, {
        selfId: input.sender?.id,
        signal: input.signal,
      });
    } catch (error) {
      if (!isMainReference(reference)) throw error;
      target = await this.#resolveMainTarget(input.sender, input.signal);
    }
    // Which requirement this message answers is resolved once, here, so the
    // envelope, the thread, the receipt, and the task ledger can never disagree
    // about it: an explicit task wins, then the thread's task, then the single
    // active task of the sending Session.
    const taskId = this.#resolveTaskReference({
      explicit: input.taskId,
      replyTo: input.replyTo,
      threadId: input.threadId,
      senderId: input.sender?.id,
    });
    // 3.10.0: `just_ask` answers a *question* without touching a busy target.
    // The two knobs answer "the target is busy" in opposite ways — wait for it,
    // or ask a read-only stand-in — so passing both is a caller mistake, not a
    // combination to resolve silently.
    if (input.justAsk === true) {
      if (input.waitSeconds !== undefined) {
        throw new BusError(
          'E_SEND_ARGS',
          'just_ask and wait_seconds are mutually exclusive: pass just_ask: true to have a read-only stand-in answer for a busy target, '
          + 'or wait_seconds to wait for the target itself. Pick one.',
        );
      }
      // 0.5.0: "unknown" counts as busy here — a stand-in answering for a
      // target that may be running is safe; delivering into a turn is not.
      if (await this.#targetRunning(target) !== false) {
        return this.#askStandIn({ ...input, target, taskId });
      }
      return this.deliver({ ...input, target, taskId, waitedMs: 0 });
    }
    // 3.7.0: an optional wait window. Omitting `wait_seconds` uses the deployment
    // default, which 3.10.0 raised to 30 s; passing `0` is what keeps 3.6.2 exactly:
    // no lookup, no timer, and `waitedMs: 0` in the receipt. Above zero the send
    // resolves the live Agent ONCE, and while the target is running it waits on
    // that Agent's `whenIdle` event instead of polling. A target with a backlog
    // is not about to finish, so at `sendWaitBypassCount` unread messages the wait
    // is skipped and the interrupt path carries the batch, as 2.9.3 already does.
    const waitMs = this.#waitWindowMs(input.waitSeconds);
    let waitedMs = 0;
    let waitSkipped;
    let resolvedAgent;
    if (waitMs > 0) {
      const looked = await this.#lookTargetAgent(target.sessionId, input.signal);
      if (looked !== undefined) {
        resolvedAgent = looked;
        if (agentIsRunning(looked, target)) {
          const backlog = this.#inboxBacklog(looked);
          if (backlog >= this.config.sendWaitBypassCount) {
            waitSkipped = 'backlog';
            // 3.14.2: one line, only when the bypass actually fires, so the next
            // report of "it interrupted on one real message" arrives with the
            // census attached. The number is the one that was compared.
            this.logger?.info?.(`session-core: backlog bypass for ${target.sessionId}: ${describeInboxCounts(looked)} — counted ${backlog} of ${this.config.sendWaitBypassCount}`);
          } else if (sleepingOnWait(this.config, looked, this.clock())) {
            // 3.8.0: parked in `sleep 600` is not work worth protecting. The check
            // reads the Agent's own event snapshot once — no Host hop, no polling —
            // and only fires when the last tool call is an unpaired sleep-style one
            // old enough to count. Everything uncertain falls through to the wait.
            waitSkipped = 'sleeping';
          } else {
            const settled = await this.#waitForIdle(looked, waitMs, input.signal);
            waitedMs = settled.waitedMs;
            if (settled.aborted === true) {
              // The caller's deadline fired, not the target's turn: surface the
              // cancellation instead of pretending the target was still busy.
              const cancelled = new Error(`the send was cancelled after waiting ${waitedMs} ms; nothing was sent`);
              cancelled.name = 'AbortError';
              cancelled.code = 'ABORT_ERR';
              throw cancelled;
            }
            if (!settled.idle && this.#onTimeoutOf(input.onTimeout) !== 'interrupt') {
              // Zero side effects by construction: the hop is written inside
              // `deliver()` (`this.ledger.next`), so refusing here means no hop,
              // no spool, no delivery and no inbox change. The one line this
              // leaves behind is the refusal audit row every coded refusal writes.
              //
              // The message is the whole feature: it has to say the message was
              // NOT sent, that retrying costs nothing, and name two routes the
              // caller can actually take right now. `sendAfterWait` used to be
              // the only way to switch to an interrupt, and a caller cannot set a
              // deployment's config — so that advice was a dead end.
              this.#reject(
                'E_TARGET_BUSY',
                `"${target.sessionId}" was still running after ${Math.round(waitedMs / 1000)}s, so nothing was sent — no hop, no inbox change. Retrying is safe.\n`
                + 'Pick one and call mps_send again with the same message:\n'
                + '  ① send now and interrupt its turn: add on_timeout: "interrupt"\n'
                + '  ② wait longer, then send: add wait_seconds: <1-60> (it waits on the target\'s idle event; never poll)',
                { target: target.sessionId, waitedMs, retryable: true },
              );
            }
          }
        }
      }
    }
    return this.deliver({ ...input, target, taskId, waitedMs, waitSkipped, resolvedAgent });
  }

  /**
   * What to do when the wait window expires, in one word (`refuse`/`interrupt`).
   *
   * Precedence: the call's own `on_timeout` wins, because a caller can see its
   * own deadline and a deployment's config cannot see the caller. An omitted or
   * unrecognised value falls back to `config.sendAfterWait`, which is `refuse`
   * unless the deployment asked for otherwise.
   * @param {unknown} asked - the tool argument, when present.
   * @returns {'refuse'|'interrupt'} the action for an expired wait.
   */
  #onTimeoutOf(asked) {
    if (asked === 'interrupt' || asked === 'refuse') return asked;
    return this.config.sendAfterWait === 'interrupt' ? 'interrupt' : 'refuse';
  }

  /**
   * How long a send may wait, in milliseconds (3.7.0).
   *
   * Precedence: an explicit `wait_seconds` on the call wins — including `0`,
   * which forces an immediate send even when the deployment configured a
   * window — and an omitted value falls back to `config.sendWaitSeconds`.
   * @param {unknown} asked - the tool argument, when present.
   * @returns {number} milliseconds, clamped to 0–60 000.
   */
  #waitWindowMs(asked) {
    const configured = Number.isFinite(this.config.sendWaitSeconds) ? this.config.sendWaitSeconds : 0;
    const seconds = asked === undefined
      ? configured
      : (typeof asked === 'number' && Number.isFinite(asked) ? asked : configured);
    const clamped = Math.min(60, Math.max(0, seconds));
    return Math.round(clamped * 1000);
  }

  /**
   * Resolve the live Agent for a target without admitting anything (3.7.0).
   *
   * This is the single `resolveAgent` call the wait window is allowed: the
   * resulting Agent is passed down to `#admitAsNotice`, which reuses it instead
   * of asking the Host a second time.
   * @param {string} sessionId - target Session.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object|undefined>} the Agent, or `undefined` when this Host
   *   cannot produce one (the delivery path then reports `E_ADMIT_UNAVAILABLE`).
   */
  async #lookTargetAgent(sessionId, signal) {
    if (typeof this.sessionsApi?.resolveAgent !== 'function') return undefined;
    signal?.throwIfAborted?.();
    const resolved = await this.#hostAnswer(
      () => this.sessionsApi.resolveAgent(sessionId),
      'resolveAgent() for the target',
      sessionId,
    );
    if (resolved === null || typeof resolved !== 'object') return undefined;
    if ('error' in resolved && resolved.error !== undefined) throw resolved.error;
    const agent = resolved.agent;
    return agent !== undefined && agent !== null && typeof agent.followup === 'function' ? agent : undefined;
  }

  /**
   * Ask the Host whether a target still has a live Agent, and nothing else (3.9.1).
   *
   * `mps_wait` uses this once a second while it waits: an Agent that disappears
   * means the Session was deleted or archived, which ends the wait immediately
   * instead of running out the window. A failed Host call answers `undefined`
   * too — from the caller's side "cannot observe it now" and "it is gone" lead to
   * the same decision, and neither may turn into an error mid-wait.
   * @param {string} sessionId - target Session.
   * @returns {Promise<object|undefined>} the Agent, or `undefined`.
   */
  async #probeAgent(sessionId) {
    try {
      return await this.#lookTargetAgent(sessionId);
    } catch {
      return undefined;
    }
  }

  /**
   * How many real, unread messages the target is holding (3.7.0, tightened 3.14.2).
   *
   * Only `nextTurn`, and only entries that came from a person: a human typing
   * (`source.kind = 'user'`) or another Session's `mps_send` (`agent-message`).
   * Everything the host and the plugins generate on their own — the clock line,
   * the task card, tool catalogues, job and subagent notices, approvals — is
   * not something the target is "behind" on, and it was what made the threshold
   * of three fire on a single real message (2026-12-04, 10:28:59 and 10:31:53).
   *
   * `nextStep` is not counted at all: those entries are spliced into the turn
   * that is already running, so they are being read, not waiting. Unknown
   * kinds are not counted either — the two failures are not symmetric: missing
   * a backlog only means waiting a little longer, while inventing one cancels
   * somebody else's turn.
   * @param {object} agent - the live Agent.
   * @returns {number} unread human entries.
   */
  #inboxBacklog(agent) {
    const list = agent?.inbox?.nextTurn;
    if (!Array.isArray(list)) return 0;
    return list.filter((entry) => HUMAN_INBOX_KINDS.has(entry?.source?.kind)).length;
  }

  /**
   * Wait for a running Agent to settle, using its own event (3.7.0).
   *
   * One `whenIdle()` promise raced against one timer: no polling, no repeated
   * `resolveAgent`, and the elapsed time is measured around the race so the
   * receipt can say how long the caller actually waited. An Agent without
   * `whenIdle` cannot be waited for, so the wait fails immediately rather than
   * spinning.
   * @param {object} agent - the live Agent.
   * @param {number} ms - the window, in milliseconds.
   * @param {AbortSignal} [signal] - the caller's deadline; aborting it ends the
   *   wait at once instead of holding the turn until the window runs out.
   * @returns {Promise<{idle: boolean, waitedMs: number, aborted?: boolean}>} whether it settled.
   */
  async #waitForIdle(agent, ms, signal) {
    if (typeof agent?.whenIdle !== 'function') return { idle: false, waitedMs: 0 };
    const startedAt = Date.now();
    let timer;
    let onAbort;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, ms));
    });
    // A cancelled caller must not keep the turn alive for the rest of the window:
    // the abort settles the race, and the caller learns it was the abort, not
    // the target, that ended the wait.
    const aborted = new Promise((resolve) => {
      if (signal === undefined || signal.aborted !== false) return;
      onAbort = () => resolve('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve(agent.whenIdle()).then(() => 'idle', () => 'timeout'),
        timeout,
        aborted,
      ]);
      const waitedMs = Date.now() - startedAt;
      if (outcome === 'aborted') return { idle: false, waitedMs, aborted: true };
      return { idle: outcome === 'idle', waitedMs };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined && signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Answer what a send WOULD do, without doing any of it.
   *
   * A mis-sent message cannot be recalled, so `mps_send` offers a dry run that
   * resolves the target and reports what a cautious operator actually needs to
   * know before pressing the button: who it reaches, how many lines this Host
   * prepends to the body, which source kind the delivery carries, and whether
   * the target sits in another workspace. Nothing is admitted, recorded,
   * audited, saved, flushed, or pushed back: the same resolution paths run, but
   * the delivery path is never entered.
   *
   * @param {object} input - the same request `send` takes.
   * @returns {Promise<object>} the prediction, mirroring the receipt's fields.
   */
  async previewSend(input) {
    const reference = typeof input.to === 'string' ? input.to.trim() : input.to;
    let target;
    try {
      target = await this.resolveTarget(reference, {
        selfId: input.sender?.id,
        signal: input.signal,
      });
    } catch (error) {
      if (!isMainReference(reference)) throw error;
      target = await this.#resolveMainTarget(input.sender, input.signal);
    }
    const senderId = typeof input.sender?.id === 'string' ? input.sender.id : '';
    const running = await this.#targetRunning(target);
    const attribution = senderId === '' ? 0 : 1;
    const clockLine = this.config.clockLine === true ? 1 : 0;
    return {
      dryRun: true,
      delivered: false,
      target: {
        sessionId: target.sessionId,
        title: target.title ?? null,
        preset: target.preset ?? null,
      },
      sourceKind: NOTICE_SOURCE_KIND,
      // How many lines this Host prepends to the delivered body: the sender
      // attribution line, plus the clock line when the deployment adds one.
      // This is "what goes in front of the message text", not tool-call hooks.
      preambleLines: attribution + clockLine,
      crossWorkspace: !sameWorkspace(target.cwd, input.sender?.cwd),
      targetRunning: running,
      note: 'Dry run: nothing was delivered. Call again without dry_run to actually send.',
    };
  }

  /**
   * Work out which task a send belongs to.
   *
   * The task is the "which requirement is this" answer a busy coordinator needs,
   * so it is resolved with a fixed priority: an explicitly named task, then the
   * task carried by the thread (or by the message being answered), then the one
   * active task assigned to the sending Session. The last step is what makes a
   * dev Session's conclusion carry its task automatically without restating it.
   * @param {object} input - `{explicit, replyTo, threadId, senderId}`.
   * @returns {string|undefined} the resolved task id.
   */
  #resolveTaskReference(input) {
    const explicit = typeof input.explicit === 'string' ? input.explicit.trim() : '';
    if (explicit !== '') return this.taskLedger.get(explicit).taskId;
    const fromThread = this.#taskIdOfReference(input.replyTo) ?? this.#taskIdOfReference(input.threadId);
    if (fromThread !== undefined) return fromThread;
    const senderId = typeof input.senderId === 'string' ? input.senderId : '';
    if (senderId === '') return undefined;
    const active = this.taskLedger.list({ assignee: senderId, status: 'active', limit: 4 }).tasks;
    return active.length === 1 ? active[0].taskId : undefined;
  }

  /**
   * The task id a message id or thread id carries, when it carries one.
   * @param {string} [reference] - message id or thread id.
   * @returns {string|undefined} the task id.
   */
  #taskIdOfReference(reference) {
    if (typeof reference !== 'string' || reference.trim() === '') return undefined;
    const id = reference.trim();
    const threadId = this.ledger.message(id)?.threadId ?? id;
    const taskId = this.ledger.thread(threadId)?.taskId;
    return typeof taskId === 'string' && taskId !== '' ? taskId : undefined;
  }

  /**
   * Read one task for a delivery, tolerating a vanished task.
   * @param {string} [taskId] - task id.
   * @returns {object|undefined} the task view.
   */
  #taskForDelivery(taskId) {
    if (typeof taskId !== 'string' || taskId.trim() === '') return undefined;
    try {
      return this.taskLedger.get(taskId.trim());
    } catch {
      return undefined;
    }
  }

  /**
   * Whether the resolved target is executing a turn right now.
   *
   * Mirrors the delivery path's own rule: the live Agent is authoritative and a
   * row's `running` flag is only a fallback, because the row is a snapshot that
   * can already be stale when the message arrives.
   *
   * The question is asked with a deadline, because asked about the caller itself
   * it can only be answered when the caller's turn ends — and that turn is the
   * one this call is running inside. A Session asking "am I busy?" already has
   * the answer; every other row is answered by the Host or falls back to its
   * snapshot.
   * @param {object} target - resolved target row.
   * @returns {Promise<boolean|null>} true when a turn is running, false when it
   *   is not, `null` when the Host did not answer in time — 0.5.0: an unknown
   *   answer is reported as unknown instead of being filled in from the row.
   */
  async #targetRunning(target) {
    // The live Agent is the authority, not the row. `row.running` is a snapshot
    // taken at the last roster refresh, so a Session that finished a turn ten
    // minutes ago can still carry `running: true` there — and every caller that
    // trusted it (refusing a preset switch, refusing to send) was wrong.
    //
    // 0.5.0: ask the Host only about Sessions that are attached at all. A turn
    // runs inside an Agent instance, so a Session with nothing attached cannot
    // be running — and `resolveAgent()` does not merely read a flag: on a cold
    // Session it RESUMES it, decoding the whole ledger off disk. Asking about
    // every row in the table therefore resurrected the entire history just to
    // hear "idle", which is where the seconds went. `#liveSession()` already
    // treats this store as the list of attached Sessions, so the two agree.
    const store = this.sessionStore;
    if (typeof store?.get === 'function' && store.get(target.sessionId) === undefined) {
      return false;
    }
    const controller = this.sessionsApi;
    if (typeof controller?.resolveAgent === 'function') {
      try {
        const resolved = await answerWithin(controller.resolveAgent(target.sessionId), BUSY_ANSWER_TIMEOUT_MS, NO_ANSWER);
        if (resolved !== NO_ANSWER && resolved !== null && typeof resolved === 'object' && !('error' in resolved)) {
          return agentIsRunning(resolved.agent, target);
        }
        // The deadline won. The question itself cannot be withdrawn — the Host
        // API is `resolveAgent(sessionId)`, with no AbortSignal — so it keeps
        // running in the Host queue; the loser is observed, never cancelled.
        // Pretending otherwise would only hide the pile-up.
        return null;
      } catch {
        return null;
      }
    }
    // No Host resolver at all: the row is the only source there is, and a
    // deployment like that is answered from the snapshot it does have.
    return target.running === true || target.busy === true;
  }

  /**
   * Answer "is this Session running a turn right now" for the tools, without
   * handing them the private helper. Prefers the live Agent over the roster
   * snapshot, so a tool that refuses on busy cannot be fooled by a stale row.
   * @param {string} sessionId - the Session to ask about.
   * @param {{running?: boolean, busy?: boolean}} [row] - the row it came from, used only when the Host cannot answer.
   * @returns {Promise<boolean|null>} true when the Session has a turn in flight,
   *   false when it has not, `null` when the answer could not be obtained
   *   (0.5.0: tools decide for themselves what an unknown means; none of them
   *   may read it as "idle" without saying so).
   */
  async isRunning(sessionId, row) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    return this.#targetRunning({ sessionId, running: row?.running, busy: row?.busy });
  }

  /**
   * Ask the Host what a Session has in flight, the way the Workspace archive
   * check does: `workspace/session-activity` is a waterfall whose answer is the
   * list of live activities — a running turn (a turn waiting for an approval or
   * an answer included), plus any job the Session owns. A row's `running` flag
   * is only a snapshot from the last roster refresh, so a Session that started a
   * turn a second ago still reads idle there.
   *
   * Also raced against the busy deadline: a waterfall that waits on the target's
   * own turn would otherwise hold the whole listing hostage.
   * @param {string} sessionId - the Session to ask about.
   * @returns {Promise<boolean|null>} true when the Host reports any activity,
   *   false when it reports none, `null` when it did not answer in time.
   */
  async #activityOf(sessionId) {
    const waterfall = this.ctx?.waterfall;
    if (typeof waterfall !== 'function') return null;
    try {
      const items = await answerWithin(
        waterfall.call(this.ctx, 'workspace/session-activity', { sessionId }, () => Promise.resolve([])),
        BUSY_ANSWER_TIMEOUT_MS,
        NO_ANSWER,
      );
      if (items === NO_ANSWER) return null;
      return Array.isArray(items) && items.length > 0;
    } catch {
      // A Host that throws cannot answer either; saying "idle" here would be a
      // guess dressed up as a fact.
      return null;
    }
  }

  /**
   * One Session's busy answer, for a listing (0.5.0).
   *
   * Three outcomes, and the order is the whole point. The caller is answered
   * about itself for free (its turn is this very call). A row with no attached
   * Session is answered `false` without a Host hop — nothing attached cannot be
   * running, and asking anyway would resume it from disk. The activity
   * waterfall is consulted only when the Agent answered "not running" *with
   * certainty*; a question the Host did not answer is not then asked a second
   * way, which is exactly the duplicate that made one listing cost 648 hops.
   * @param {object} row - the Session row.
   * @param {string} selfId - the calling Session, answered without asking.
   * @returns {Promise<boolean|null>} busy, idle, or unknown.
   */
  async #busyAnswerFor(row, selfId) {
    if (selfId !== '' && row.sessionId === selfId) return true;
    const running = await this.#targetRunning(row);
    if (running !== false) return running;
    return this.#activityOf(row.sessionId);
  }

  /**
   * Answer a busy target through a read-only stand-in Session (3.10.0).
   *
   * The question, not the target, is what has to move: the stand-in is a blank
   * `temp` Session in the target's workspace whose first message carries the
   * target's hand-off artifact, the message verbatim, and the one rule that keeps
   * the answer usable — answer it, do not start other work. The target itself is
   * never touched: no cancel, no inbox write, no ledger event, so a busy turn
   * finishes exactly as it would have without this send.
   *
   * 3.18.0: the stand-in used to be the `temp-read` preset, where "read-only" was
   * enforced by not mounting the write tools. It is an ordinary `temp` Session
   * now, and the read-only part is one `sandbox/mode` event written before the
   * first message — {@link applySandboxMode} in `handoff.js`. Any failure there
   * is reported once and never blocks the delivery.
   * @param {object} input - the original send request, with `target` resolved.
   * @returns {Promise<object>} a receipt naming the stand-in, never the target.
   */
  async #askStandIn(input) {
    const { target: busyTarget, sender } = input;
    const cwd = typeof busyTarget.cwd === 'string' && busyTarget.cwd !== '' ? busyTarget.cwd : sender?.cwd;
    if (this.config.allowSpawn !== true || typeof cwd !== 'string' || cwd === '') {
      // No seam to answer through — spawning is off, or nobody knows a workspace.
      // Deliver into the busy target instead of losing the question, and say so.
      const receipt = await this.deliver({ ...input });
      receipt.note = `${receipt.note} just_ask could not open a read-only stand-in (${
        this.config.allowSpawn !== true ? 'mps_new is disabled by this deployment' : 'neither the target nor the caller names a working directory'
      }), so the message was delivered to the busy target itself.`;
      return receipt;
    }
    // A target whose ledger cannot be read still deserves an answer: an empty
    // artifact makes the stand-in read the workspace instead of failing the send.
    let artifactMarkdown = '';
    try {
      const artifact = buildHandoffArtifact(this, busyTarget.sessionId);
      artifactMarkdown = typeof artifact?.markdown === 'string' ? artifact.markdown : '';
    } catch (error) {
      this.#warn(`could not build a hand-off artifact for "${busyTarget.sessionId}": ${error instanceof Error ? error.message : String(error)}; the stand-in will work from the workspace`);
    }
    const opened = await openSession(this, {
      message: composeStandInMessage({
        artifact: artifactMarkdown,
        message: String(input.message ?? ''),
        sender,
        busyTarget,
      }),
      preset: STAND_IN_PRESET,
      cwd,
      name: `代答 ${standInTitle(busyTarget)}`,
      is_temp: true,
      callerId: sender?.id,
      callerCwd: sender?.cwd,
      // 3.18.0: the lock is part of opening, not a follow-up call, because it has
      // to land on the ledger before the first message does.
      ...(this.config.standInReadOnly === true ? { sandboxMode: 'read-only' } : {}),
    });
    if (opened.ok !== true) {
      if (opened.code === 'E_STAND_IN_UNLOCKED') {
        // 3.18.1: fail closed. The question is not delivered at all — an unlocked
        // stand-in with write and command tools is worse than a visible failure.
        return {
          ok: false,
          code: 'E_STAND_IN_UNLOCKED',
          delivered: false,
          sessionId: busyTarget.sessionId,
          targetRunning: true,
          crossWorkspace: false,
          waitedMs: 0,
          standIn: { sessionId: String(opened.sessionId ?? ''), target: busyTarget.sessionId },
          reason: opened.reason ?? 'the sandbox mode event was not written',
          note: `the stand-in for "${busyTarget.sessionId}" was created but could not be locked to read-only, so this message was not delivered. Retry later, or set standInReadOnly to false to accept a writable stand-in.`,
          message: `stand-in ${String(opened.sessionId ?? '')} is not read-only: ${opened.reason ?? 'the sandbox mode event was not written'}`,
        };
      }
      return {
        ok: false,
        code: opened.code ?? 'E_STANDIN_FAILED',
        delivered: false,
        sessionId: busyTarget.sessionId,
        targetRunning: true,
        crossWorkspace: false,
        waitedMs: 0,
        note: `just_ask could not open a read-only stand-in for "${busyTarget.sessionId}": ${opened.note ?? opened.message ?? 'unknown reason'}. The target was not touched; retry later or send without just_ask.`,
        message: String(opened.message ?? opened.note ?? 'stand-in failed'),
      };
    }
    const standInId = String(opened.sessionId ?? '');
    void this.#audit({
      event: 'stand-in',
      action: 'spawned',
      sessionId: standInId,
      preset: STAND_IN_PRESET,
      from: sender?.id ?? null,
      target: busyTarget.sessionId,
      time: new Date(this.clock()).toISOString(),
    });
    return {
      ok: true,
      delivered: false,
      sessionId: busyTarget.sessionId,
      targetRunning: true,
      crossWorkspace: false,
      waitedMs: 0,
      standIn: { sessionId: standInId, target: busyTarget.sessionId },
      note: `"${busyTarget.sessionId}" was running a turn, so a read-only stand-in (${STAND_IN_PRESET}) will answer: ${standInId}. The target was not interrupted and did not receive this message; the stand-in was told to reply to ${sender?.id ?? 'the caller'}.`,
    };
  }

  /**
   * Create a new Session and push the first message into it.
   * @param {object} input - spawn request.
   * @param {string} input.message - first message body.
   * @param {string} [input.workspace] - registered workspace path, id, or title.
   * @param {string} [input.cwd] - working directory when no workspace is named.
   * @param {string} [input.preset] - agent preset for the new Session.
   * @param {'main'|'dev'} [input.role] - register the new Session under this role.
   * @param {string} [input.module] - module or feature this role owns.
   * @param {boolean} [input.force] - replace an existing `main` role in the workspace.
   * @param {string} [input.taskId] - bind the new Session to this task (requirement).
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the delivery receipt, including the new Session id.
   */
  async spawn(input) {
    if (!this.config.allowSpawn) {
      this.#reject('spawn_disabled', 'mps_new is disabled by this deployment (allowSpawn: false)', {
        from: input.sender?.id ?? null,
        to: null,
      });
    }
    // A requirement that is spawned gets a Session of its own, so the task must
    // exist before a Session is created for it: a typo would otherwise leave an
    // orphan Session nobody can attribute to a requirement.
    const taskId = typeof input.taskId === 'string' && input.taskId.trim() !== ''
      ? this.taskLedger.get(input.taskId.trim()).taskId
      : undefined;
    const requestedRole = input.role === undefined ? undefined : String(input.role);
    if (requestedRole !== undefined && !ROLE_VALUES.includes(requestedRole)) {
      this.#reject('invalid_role', `unknown role "${String(input.role)}"; expected one of ${ROLE_VALUES.join(', ')}`, {
        role: String(input.role),
      });
    }
    const workspace = await this.#resolveSpawnWorkspace(input);
    // Two `main` Sessions in one workspace would both answer the user about the
    // same work. Refuse before creating anything, so a refused spawn leaves no
    // orphan Session behind.
    if (requestedRole === 'main') {
      const existing = this.roleRegistry.main({ workspace: workspace.cwd });
      if (existing !== undefined && input.force !== true) {
        this.#reject(
          'main_exists',
          `workspace "${workspace.cwd}" already has main Session "${existing.sessionId}"; talk to that Session (mps_send { to: "main" }) instead of spawning a second coordinator, or pass force: true to replace it deliberately`,
          { sessionId: existing.sessionId },
        );
      }
    }
    // A retried spawn must adopt the Session the first attempt created rather
    // than leaving a second one behind: the id is derived from the caller's key.
    // A spawn that names a task defaults to the task as its key, because one
    // requirement is one Session.
    const key = taskId === undefined ? undefined : `task:${taskId}`;
    const requestedId = key === undefined
      ? undefined
      : `session-core-${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
    const reused = requestedId === undefined ? false : await this.#sessionExists(requestedId, input.signal);
    const request = {
      ...workspace.id === undefined ? { cwd: workspace.cwd } : { workspaceId: workspace.id },
      ...input.preset === undefined ? {} : { agentPreset: input.preset },
      ...requestedId === undefined ? {} : { sessionId: requestedId },
    };
    const created = await this.sessionsApi.create(request);
    const sessionId = String(created?.sessionId ?? requestedId ?? '');
    if (sessionId === '') {
      this.#reject('spawn_failed', 'the Host did not return an id for the new Session', { from: input.sender?.id ?? null, to: null });
    }
    // The event log's first line does not record who created a Session, so the
    // core records it here: only its own creations carry an author, and a temp
    // Session with no author is one the user opened by hand — it reports to
    // nobody, exactly like the main-brain Session itself.
    if (!reused) {
      await this.rosterTouch({
        sessionId,
        title: spawnTitle(input.message),
        createdBy: input.sender?.id,
        addedBy: input.sender?.id,
      });
    }
    const receipt = await this.deliver({
      ...input,
      target: {
        sessionId,
        cwd: workspace.cwd,
        // `title` is omitted rather than set to undefined: 0.3.0-rc.2 refuses a
        // tool result that carries an explicit undefined property.
        running: false,
        agentAvailable: true,
        targetable: true,
        isSubagent: false,
        updatedAt: this.clock(),
        searchText: '',
      },
      crossWorkspaceAllowed: true,
      created: !reused,
      taskId,
    });
    // DSH's automatic title only reads messages whose source is `user`; every
    // message this plugin delivers is agent-sourced, so a new Session would stay
    // unnamed forever. Name it from the first line instead, but never override a
    // title on a Session this spawn merely re-adopted.
    if (receipt.created === true) {
      await this.#seedSpawnTitle(sessionId, input.message);
    }
    // Remember what the spawn promised: later messages address a role instead of
    // a Session id, so the workspace keeps talking to "main" even after a restart.
    if (requestedRole !== undefined) {
      const record = this.roleRegistry.set({
        sessionId,
        role: requestedRole,
        module: input.module,
        workspace: workspace.cwd,
        cwd: workspace.cwd,
        title: spawnTitle(input.message),
        force: input.force === true,
      });
      this.#scheduleSave();
      receipt.role = record.role;
      if (record.module !== undefined) receipt.module = record.module;
      receipt.workspace = record.workspace;
      void this.#audit({
        event: 'role',
        action: 'registered',
        sessionId,
        role: record.role,
        module: record.module ?? null,
        workspace: record.workspace ?? null,
        from: input.sender?.id ?? null,
        time: new Date(this.clock()).toISOString(),
      });
    }
    // The new Session *is* the requirement while it lives, so the task remembers
    // which Session owns it: that link is what lets the task card, the ledger,
    // and mps_read answer "which requirement is this Session working on".
    if (taskId !== undefined) {
      const task = this.taskLedger.bind({
        taskId,
        sessionId,
        assignee: sessionId,
        module: input.module,
        cwd: workspace.cwd,
        workspace: workspace.cwd,
        threadId: receipt.threadId,
        by: input.sender?.id,
      });
      this.#scheduleSave();
      receipt.task = { taskId: task.taskId, title: task.title, status: task.status };
      void this.#audit({
        event: 'task',
        action: 'bound',
        taskId,
        sessionId,
        threadId: receipt.threadId ?? null,
        from: input.sender?.id ?? null,
        time: new Date(this.clock()).toISOString(),
      });
    }
    return receipt;
  }

  /**
   * Give a freshly spawned Session a title derived from its first message.
   *
   * The rename is best-effort: the message is already delivered, so failing the
   * spawn over a cosmetic title would invite a retry that duplicates work. The
   * Host's title service normalizes and truncates whatever is passed in.
   * @param {string} sessionId - the Session just created.
   * @param {string} message - the first message body.
   * @returns {Promise<void>} resolves after the rename attempt.
   */
  async #seedSpawnTitle(sessionId, message) {
    const controller = this.sessionsApi;
    if (typeof controller.rename !== 'function') return;
    const title = spawnTitle(message);
    if (title === '') return;
    try {
      await controller.rename({ sessionId, title });
    } catch (error) {
      // A Host that mounts no title service rejects here; that is not a reason
      // to report the spawn as failed.
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: spawned "${sessionId}" without a title: ${detail}`);
      }
    }
  }

  /**
   * Whether a Session id is taken on this Host.
   * DSH 0.2.2 removed `sessionController.inspect`; the same service now exposes
   * `events`, so probe with a one-message page. `inspect` is still tried first
   * so the plugin keeps working on the older 0.2.1 line.
   * @param {string} sessionId - Session id to probe.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<boolean>} true when the Session already exists.
   */
  async #sessionExists(sessionId, signal) {
    const controller = this.sessionsApi;
    try {
      if (typeof controller.inspect === 'function') {
        await controller.inspect(sessionId, signal);
        return true;
      }
      if (typeof controller.events !== 'function') return false;
      await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 1 }, signal);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read one Session's events in chronological order.
   * @param {string} sessionId - Session whose log is read.
   * @param {AbortSignal} [signal] - cancellation.
   * @param {number} [maxMessages] - how many message-aligned turns the Host should return.
   * @returns {Promise<{events: object[], hasMore: boolean} | undefined>} the window, or `undefined` when this Host exposes no reader.
   */
  async #readEvents(sessionId, signal, maxMessages) {
    const controller = this.sessionsApi;
    if (typeof controller.inspect === 'function') {
      const inspection = await controller.inspect(sessionId, signal);
      return { events: Array.isArray(inspection?.events) ? inspection.events : [], hasMore: false };
    }
    if (typeof controller.events !== 'function') return undefined;
    const page = await controller.events(
      {
        address: { kind: 'session', sessionId },
        ...(maxMessages === undefined ? {} : { maxMessages }),
      },
      signal,
    );
    const records = Array.isArray(page?.records) ? page.records : [];
    const events = [];
    for (const record of records) {
      // The Host wraps each durable event as `{ type: 'event', event }`.
      const event = record !== null && typeof record === 'object' && record.event !== undefined ? record.event : record;
      if (event !== null && typeof event === 'object') events.push(event);
    }
    return { events, hasMore: page?.hasMore === true };
  }

  /**
   * Read the recent transcript of one Session.
   * @param {object} input - read request.
   * @param {string} input.session - target reference (id, prefix, title, cwd, or an alias of the caller such as `this`/`me`/`自己`).
   * @param {number} [input.limit] - maximum messages returned.
   * @param {number} [input.maxChars] - approximate character budget for the returned text.
   * @param {string} [input.task] - only return messages that belong to this task.
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the transcript tail.
   */
  async read(input) {
    const target = await this.resolveTarget(input.session, {
      selfId: input.sender?.id,
      allowSelf: true,
      signal: input.signal,
    });
    // Filtering by requirement turns a transcript into the story of one task,
    // which is how a coordinator reviews what actually happened for it.
    const taskFilter = typeof input.task === 'string' && input.task.trim() !== ''
      ? this.taskLedger.get(input.task.trim()).taskId
      : undefined;
    const limit = clampInteger(input.limit, 12, 1, 100);
    // `max_chars = 0` is the explicit "no budget" request: the caller wants the
    // whole tail it asked for, however long. Anything else is a positive budget,
    // clamped to the same bounds as before.
    const unlimitedChars = input.maxChars === 0;
    const maxChars = unlimitedChars ? Number.POSITIVE_INFINITY : clampInteger(input.maxChars, 8000, 200, 100000);
    const sinceAt = this.#resolveSince(input.since);
    // 3.20.2 (P2): the row's running/agentAvailable are a roster snapshot, which
    // is why a Session that just finished still read "running" here. This is a
    // single-target tool, so ask the Host once. `null` means the Host did not
    // answer within 1.5 s and is reported as unknown, never rounded to "idle".
    // RED LINE: list-shaped tools stay on the snapshot — one question per row is
    // exactly the regression 0.5.0 removed.
    const liveRunning = await this.#targetRunning(target);
    const runningNow = liveRunning === true;
    const runningStale = liveRunning === null;
    let fetched;
    try {
      fetched = await this.#readEvents(target.sessionId, input.signal, Math.min(Math.max(limit * 4, 40), 400));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: cannot read the transcript of "${target.sessionId}": ${detail}`);
      }
      fetched = undefined;
    }
    if (fetched === undefined) {
      // A Host with no transcript reader must not turn a read into a crash: the
      // caller asked what a Session is doing, and "cannot tell" is an answer.
      return {
        sessionId: target.sessionId,
        title: target.title ?? null,
        cwd: target.cwd ?? null,
        running: runningNow,
        runningStale,
        agentAvailable: target.agentAvailable,
        since: sinceAt === undefined ? null : new Date(sinceAt).toISOString(),
        returned: 0,
        totalEvents: 0,
        truncated: false,
        messages: [],
        note: 'This Host exposes no Session transcript reader, so mps_read cannot return messages. Ask the Session directly with mps_send, or read it in the Web UI.',
      };
    }
    const events = fetched.events;
    const window = events.length > MAX_SCAN_EVENTS ? events.slice(events.length - MAX_SCAN_EVENTS) : events;
    const title = titleOf(window) ?? target.title ?? null;
    const messages = [];
    let chars = 0;
    for (let index = window.length - 1; index >= 0 && messages.length < limit; index -= 1) {
      const entry = toTranscriptEntry(window[index]);
      if (entry === undefined) continue;
      // The window is scanned newest-first, so the first older entry ends the
      // incremental read.
      if (sinceAt !== undefined && entry.time <= sinceAt) break;
      if (taskFilter !== undefined && entry.taskId !== taskFilter) continue;
      if (chars + entry.text.length > maxChars && messages.length > 0) break;
      chars += entry.text.length;
      messages.push(entry);
    }
    messages.reverse();
    const withSteps = createMessageSearch(window, messages, { full: input.full === true, limit, maxChars: unlimitedChars ? 0 : maxChars });
    return {
      sessionId: target.sessionId,
      title,
      cwd: target.cwd ?? null,
      running: runningNow,
      runningStale,
      agentAvailable: target.agentAvailable,
      since: sinceAt === undefined ? null : new Date(sinceAt).toISOString(),
      returned: messages.length,
      totalEvents: events.length,
      ...taskFilter === undefined ? {} : { task: taskFilter },
      truncated: messages.length < countMessages(window) || chars >= maxChars || fetched.hasMore === true,
      // What the caller needs to see the cut: how much text was returned and the
      // budget it was held to (0 = no budget). The tool's render turns this into
      // an explicit "truncated N characters" line, so a short reply is never
      // mistaken for the whole answer.
      chars,
      budget: unlimitedChars ? 0 : maxChars,
      messages: withSteps.map((entry) => ({
        role: entry.role,
        at: new Date(entry.time).toISOString(),
        viaBus: entry.viaBus === true,
        ...entry.taskId === undefined ? {} : { taskId: entry.taskId },
        text: entry.text,
      })),
    };
  }

  /**
   * Claim a set of workspace paths for the calling Session.
   *
   * A lease is the coordination answer to `write_scopes`: the scope says what a
   * task intends to touch, the lease says who is touching it right now. Another
   * Session's overlapping claim refuses this one; forcing it is possible but
   * audited and shows up in the conflicts list.
   * @param {object} input - lease request.
   * @param {object} input.sender - calling Session `{id, cwd}`.
   * @param {string[]} input.paths - files or directories to claim.
   * @param {string} [input.note] - why these paths are claimed.
   * @param {number} [input.ttlMinutes] - lifetime in minutes (1..480).
   * @param {boolean} [input.force] - claim despite another Session's lease.
   * @returns {Promise<object>} claim receipt.
   */
  async lease(input = {}) {
    const { sessionId, workspace } = leaseSender(input.sender);
    const paths = normalizeLeasePaths(input.paths);
    const ttlMinutes = clampInteger(input.ttlMinutes, this.config.leaseTtlMinutes, 1, 480);
    const note = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim().slice(0, 500) : undefined;
    const result = this.leaseLedger.acquire({
      sessionId,
      workspace,
      paths,
      note,
      ttlMs: ttlMinutes * 60 * 1000,
      force: input.force === true,
    });
    if (result.granted) this.#scheduleSave();
    const requested = paths.map((path) => leasePath(path, workspace));
    const conflicts = result.conflicts.map(({ lease }) => ({
      leaseId: lease.leaseId,
      sessionId: lease.sessionId,
      workspace: lease.workspace,
      paths: lease.paths,
      ...lease.note === undefined ? {} : { note: lease.note },
      expiresAt: new Date(lease.expiresAt).toISOString(),
      expiresInMinutes: Math.max(0, Math.round((lease.expiresAt - this.clock()) / 60000)),
    }));
    const now = this.clock();
    await this.#audit({
      event: 'lease',
      sessionId,
      workspace,
      paths: result.lease?.paths ?? requested,
      granted: result.granted,
      leaseId: result.lease?.leaseId ?? null,
      conflicts: conflicts.map((conflict) => conflict.leaseId),
      force: input.force === true,
      ttlMinutes,
      note: note ?? null,
      time: new Date(now).toISOString(),
    });
    return {
      granted: result.granted,
      sessionId,
      workspace,
      paths: result.lease?.paths ?? requested,
      ttlMinutes,
      ...result.lease === undefined ? {} : {
        leaseId: result.lease.leaseId,
        ...result.lease.note === undefined ? {} : { note: result.lease.note },
        expiresAt: new Date(result.lease.expiresAt).toISOString(),
        expiresInMinutes: Math.max(0, Math.round((result.lease.expiresAt - now) / 60000)),
      },
      conflicts,
      note: result.granted
        ? `Claimed ${requested.length} path(s) for ${ttlMinutes} minute(s) as ${result.lease.leaseId}. Other Sessions will be refused overlapping claims until you release it or it expires.`
        : `Another Session holds an overlapping write lease: do not edit these paths. Coordinate with it first (mps_send) or wait for the lease to expire.`,
    };
  }

  /**
   * Release one write lease, or every lease the calling Session holds.
   * @param {object} input - release request.
   * @param {object} input.sender - calling Session `{id, cwd}`.
   * @param {string} [input.leaseId] - lease to release; omit to release every own lease.
   * @param {boolean} [input.all] - release every own lease.
   * @returns {Promise<object>} release receipt.
   */
  async release(input = {}) {
    const { sessionId } = leaseSender(input.sender);
    const leaseId = typeof input.leaseId === 'string' && input.leaseId !== '' ? input.leaseId : undefined;
    const all = input.all === true || leaseId === undefined;
    const result = this.leaseLedger.release({ sessionId, leaseId, all });
    if (result.released.length > 0) this.#scheduleSave();
    await this.#audit({
      event: 'release',
      sessionId,
      all,
      leaseId: leaseId ?? null,
      released: result.released,
      missing: result.missing,
      time: new Date(this.clock()).toISOString(),
    });
    let note;
    if (result.released.length > 0) note = `Released ${result.released.length} write lease(s).`;
    else if (result.missing.length > 0) note = `No matching lease for ${result.missing.join(', ')}; it may have expired or belong to another Session.`;
    else note = 'You were not holding any write lease.';
    return { sessionId, released: result.released, missing: result.missing, note };
  }

  /**
   * List active write leases so a caller can see who is editing what.
   * @param {object} input - listing request.
   * @param {object} input.sender - calling Session `{id}`.
   * @param {boolean} [input.includeExpired] - include lapsed leases.
   * @param {string} [input.workspace] - keep leases whose workspace contains this text.
   * @returns {Promise<object>} lease listing.
   */
  async leases(input = {}) {
    const selfId = typeof input.sender?.id === 'string' ? input.sender.id : undefined;
    const filter = typeof input.workspace === 'string' && input.workspace.trim() !== '' ? input.workspace.trim().toLowerCase() : undefined;
    const leases = this.leaseLedger
      .list({ includeExpired: input.includeExpired === true })
      .filter((lease) => filter === undefined || lease.workspace.toLowerCase().includes(filter))
      .map((lease) => ({
        leaseId: lease.leaseId,
        sessionId: lease.sessionId,
        workspace: lease.workspace,
        paths: lease.paths,
        ...lease.note === undefined ? {} : { note: lease.note },
        ageMinutes: lease.ageMinutes,
        expiresInMinutes: lease.expiresInMinutes,
        expired: lease.expired === true,
        mine: selfId !== undefined && lease.sessionId === selfId,
      }));
    // Titles are a nicety for humans; a Host without a listing still gets ids.
    if (leases.length > 0) {
      try {
        const rows = await this.rows();
        const titles = new Map(rows.map((row) => [row.sessionId, row.title ?? null]));
        for (const lease of leases) {
          const title = titles.get(lease.sessionId);
          if (title !== undefined && title !== null) lease.title = title;
        }
      } catch {
        // Leave titles absent.
      }
    }
    return {
      total: leases.length,
      leases,
      note: leases.length === 0
        ? 'No write leases match this view.'
        : `${leases.length} write lease(s) in view; an expired lease no longer blocks another Session.`,
    };
  }

  /**
   * Register or forget the role of one Session.
   *
   * Roles are what let a workspace say "talk to main" instead of naming a raw
   * sessionId: the user only ever talks to the `main` Session, and each `dev`
   * Session owns one module. Both facts outlive a restart through state.json.
   *
   * @param {object} input - role request.
   * @param {object} input.sender - calling Session `{id, title, cwd}`.
   * @param {'main'|'dev'} [input.role] - role to register.
   * @param {string} [input.sessionId] - Session to register (default: the caller).
   * @param {string} [input.module] - module a dev Session owns.
   * @param {string} [input.workspace] - workspace root to attach the role to.
   * @param {string} [input.cwd] - Session working directory.
   * @param {string} [input.title] - display title, when the caller knows one.
   * @param {boolean} [input.force] - replace the workspace's existing main Session.
   * @param {boolean} [input.clear] - forget a role instead of registering one.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} registration or clearing result.
   */
  async role(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) {
      this.#reject('no_sender', 'registering a role needs the calling Session', { from: null });
    }
    const sessionId = firstString(input.sessionId) ?? selfId;
    if (input.clear === true) {
      const cleared = this.roleRegistry.remove(sessionId);
      if (cleared) this.#scheduleSave();
      void this.#audit({
        event: 'role',
        action: 'cleared',
        sessionId,
        from: selfId,
        time: new Date(this.clock()).toISOString(),
      });
      return {
        sessionId,
        cleared,
        note: cleared
          ? `Cleared the role of "${sessionId}".`
          : `"${sessionId}" had no registered role.`,
      };
    }
    const row = await this.#rowById(sessionId, input.signal);
    const cwd = firstString(input.cwd, row?.cwd, sender.cwd);
    const workspace = firstString(input.workspace, this.#workspaceRootFor(cwd), cwd);
    const record = this.roleRegistry.set({
      sessionId,
      role: input.role,
      module: input.module,
      workspace,
      cwd,
      title: firstString(input.title, row?.title),
      force: input.force === true,
    });
    this.#scheduleSave();
    void this.#audit({
      event: 'role',
      action: 'registered',
      sessionId,
      role: record.role,
      module: record.module ?? null,
      workspace: record.workspace ?? null,
      from: selfId,
      time: new Date(this.clock()).toISOString(),
    });
    return {
      sessionId,
      registered: {
        ...record,
        registeredAt: new Date(record.registeredAt).toISOString(),
        updatedAt: new Date(record.updatedAt).toISOString(),
      },
      note: record.role === 'main'
        ? `"${sessionId}" is now the main Session${record.workspace === undefined ? '' : ` of ${record.workspace}`}; dev Sessions reach it with { to: "main" }.`
        : `"${sessionId}" is now a dev Session${record.module === undefined ? '' : ` for module ${record.module}`}.`,
    };
  }

  /**
   * List registered roles together with live Session state.
   * @param {object} input - listing request.
   * @param {object} [input.sender] - calling Session, used to mark `mine`.
   * @param {'main'|'dev'} [input.role] - keep one role.
   * @param {string} [input.module] - keep one module.
   * @param {string} [input.workspace] - keep one workspace.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} role listing.
   */
  async roles(input = {}) {
    const records = this.roleRegistry.list({
      ...input.role === undefined ? {} : { role: input.role },
      ...input.module === undefined ? {} : { module: input.module },
      ...input.workspace === undefined ? {} : { workspace: input.workspace },
    });
    let live = new Map();
    try {
      live = new Map((await this.rows(input.signal)).map((row) => [row.sessionId, row]));
    } catch {
      live = new Map();
    }
    const selfId = input.sender?.id;
    const roles = records.map((record) => ({
      ...record,
      registeredAt: new Date(record.registeredAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      running: live.get(record.sessionId)?.running ?? false,
      targetable: live.get(record.sessionId)?.targetable ?? true,
      mine: record.sessionId === selfId,
    }));
    return {
      total: roles.length,
      roles,
      note: roles.length === 0
        ? 'No roles are registered yet; the Session the user talks to should register as main, and module owners as dev.'
        : `${roles.length} role(s) registered; a workspace has one main Session and any number of dev Sessions.`,
    };
  }

  /**
   * Create, read, claim, update, or list work items.
   * @param {object} input - task operation.
   * @param {object} input.sender - calling Session `{id, title, cwd}`.
   * @param {'create'|'get'|'claim'|'update'|'set_timeout'|'list'} input.action - operation.
   * @param {string} [input.taskId] - task to operate on.
   * @param {string} [input.title] - task title, for `create`.
   * @param {number} [input.timeoutMinutes] - total time limit in minutes, for `create` (default `config.taskTimeoutMinutes`) and `set_timeout`.
   * @param {string} [input.module] - owning module.
   * @param {string} [input.assignee] - Session expected to do the work.
   * @param {string} [input.note] - note to append.
   * @param {string|string[]} [input.evidence] - proof of work, for `ready`.
   * @param {string|string[]} [input.acceptance] - acceptance criteria, for `create`/`update`.
   * @param {string|string[]} [input.constraints] - delivery constraints or red lines, for `create`/`update`.
   * @param {string} [input.sessionId] - Session that owns the requirement, for `create`.
   * @param {string} [input.status] - next status, for `update`, or a filter for `list`.
   * @param {boolean} [input.mine] - list only the caller's tasks.
   * @param {number} [input.limit] - maximum rows, for `list`.
   * @param {string} [input.workspace] - workspace root.
   * @param {string} [input.cwd] - working directory.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} task view, operation note, or a listing.
   */
  async task(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) {
      this.#reject('no_sender', 'a task operation needs the calling Session', { from: null });
    }
    // 3.14.0 — seven actions by function, with the 2.x names kept as aliases for
    // one version; there is no delete-version planned for them. The aliases are field-equivalent, not
    // "roughly the same": `claim` runs the identical code path as
    // `report` with `status: "in_progress"`.
    const requested = firstString(input.action) ?? 'list';
    const action = TASK_ACTION_ALIASES[requested] ?? requested;
    const at = () => new Date(this.clock()).toISOString();
    // `where: true` reports the caller's position in the roster BEFORE the action
    // runs, so "who am I and who else is here" is never guessed from the action's
    // output. Assembled once; attached to whatever this call answers.
    const position = input.where === true ? await this.#positionOf(selfId) : undefined;
    const answer = (value) => (position === undefined ? value : { ...value, where: position });
    if (action === 'list') {
      // 3.14.0: `get` folded into `list` — one action for "read the ledger",
      // narrowed by whichever id the caller has.
      const only = firstString(input.taskId);
      if (only !== undefined) {
        const task = this.taskLedger.get(only);
        return answer({
          task: this.#withRosterNames(task),
          note: `${task.taskId} is ${task.status}${task.assignee === undefined ? '' : ` (assignee ${task.assignee})`}.`,
        });
      }
      const listed = this.taskLedger.list({
        status: input.status,
        module: input.module,
        assignee: input.assignee,
        mine: input.mine === true ? selfId : input.mine,
        workspace: input.workspace,
        limit: input.limit,
      });
      return answer({
        tasks: listed.tasks.map((task) => this.#withRosterNames(task)),
        total: listed.total,
        note: listed.total === 0
          ? (input.mine === true ? 'No requirement in view is yours.' : 'No task matches this view.')
          : `${listed.total} task(s)${input.mine === true ? ' you own or are assigned to' : ''}; open and in_progress tasks are the live work, ready tasks wait for a hand-off.`,
      });
    }
    if (action === 'open') {
      const task = this.taskLedger.create({
        title: input.title,
        module: input.module,
        assignee: input.assignee,
        sessionId: firstString(input.sessionId),
        acceptance: input.acceptance,
        constraints: input.constraints,
        timeoutMinutes: input.timeoutMinutes ?? this.config.taskTimeoutMinutes,
        cwd: firstString(input.cwd, sender.cwd),
        workspace: firstString(input.workspace, this.#workspaceRootFor(sender.cwd)),
        createdBy: selfId,
        note: input.note,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'task',
        action: 'created',
        taskId: task.taskId,
        status: task.status,
        from: selfId,
        time: at(),
      });
      if (typeof task.assignee === 'string' && task.assignee !== '') {
        await this.rosterTouch({ sessionId: task.assignee, invoked: true, addedBy: selfId });
      }
      return answer({
        task: this.#withRosterNames(this.taskLedger.get(task.taskId)),
        note: `Opened ${task.taskId} "${task.title}" (${task.status}); the assignee claims it with mps_task action=report (status: "in_progress").`,
      });
    }
    if (action === 'report' && (requested === 'claim' || this.#isClaimReport(input, selfId))) {
      const task = this.taskLedger.claim({ taskId: input.taskId, by: selfId, note: input.note });
      this.#scheduleSave();
      void this.#audit({
        event: 'task',
        action: 'claimed',
        taskId: task.taskId,
        from: selfId,
        time: at(),
      });
      return answer({
        task: this.#withRosterNames(task),
        note: `${task.taskId} is ${task.status}; report progress with mps_task action=report.`,
      });
    }
    if (action === 'report' && (requested === 'set_timeout' || this.#isTimeoutReport(input))) {
      const task = this.taskLedger.setTimeout({ taskId: input.taskId, minutes: input.timeoutMinutes, by: selfId });
      this.#scheduleSave();
      void this.#audit({
        event: 'task',
        action: 'timeout-set',
        taskId: task.taskId,
        minutes: task.timeoutMinutes,
        from: selfId,
        time: at(),
      });
      return answer({
        task: this.#withRosterNames(task),
        note: `${task.taskId} timeout reset to ${task.timeoutMinutes} minute(s); deadline ${task.timeoutDeadline}.`,
      });
    }
    if (action === 'report') {
      // Read the status first: the receipt is about the transition, so it needs
      // the state the task had before this update.
      const before = this.taskLedger.get(input.taskId).status;
      const task = this.taskLedger.update({
        taskId: input.taskId,
        by: selfId,
        status: input.status,
        note: input.note,
        evidence: input.evidence,
        acceptance: input.acceptance,
        constraints: input.constraints,
        assignee: input.assignee,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'task',
        action: 'updated',
        taskId: task.taskId,
        status: task.status,
        from: selfId,
        time: at(),
      });
      // Best-effort, fire-and-forget: the receipt never blocks or breaks the
      // update that just succeeded.
      void this.#pushCompletionReceipt({ before, task, by: selfId, sender, note: input.note });
      // Closing a task that owns a disposable Session archives that Session —
      // and only that one. `archiveOnClose` is false for ordinary requirements,
      // and `ephemeralSessionId` is never the real target of an ask.
      if ((task.status === 'done' || task.status === 'dropped') && task.archiveOnClose === true) {
        void this.#archiveEphemeral(task, `task ${task.status}`);
      }
      // The memo's `## 我在做什么` column is a current-value copy of what this
      // Session is doing, so a task reaching `done` flips the status word of the
      // one line that names it. Nothing else in the file is touched, and no
      // match (or more than one) means no edit: the memo is the Session's own
      // text, and guessing would be the plugin rewriting it.
      if (before !== 'done' && task.status === 'done') {
        try {
          markTaskDone(task.owner, task.title, (message) => {
            if (typeof this.logger.warn === 'function') this.logger.warn(message);
          });
        } catch (error) {
          if (typeof this.logger.warn === 'function') {
            this.logger.warn(`session-core: memo update for the finished task ${task.taskId} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (typeof task.assignee === 'string' && task.assignee !== '') {
        await this.rosterTouch({ sessionId: task.assignee, invoked: true, addedBy: selfId });
      }
      return answer({ task: this.#withRosterNames(this.taskLedger.get(task.taskId)), note: `${task.taskId} is now ${task.status}.` });
    }
    if (action === 'demand') {
      // 3.14.0 — asking for approval is its own action, not another spelling of
      // `report`. Two things make it different: the caller cannot approve their
      // own card, and the answer always names who now decides.
      const current = this.taskLedger.get(input.taskId);
      const owner = firstString(current.owner);
      if (owner !== undefined && owner === selfId) {
        this.#reject('E_SELF_APPROVAL', `task ${current.taskId} is yours; asking for approval means handing the decision to someone else — let its owner decide, or report it done yourself`, {
          taskId: current.taskId,
          owner,
        });
      }
      if (input.evidence === undefined && current.evidence.length === 0) {
        this.#reject('evidence_required', 'asking for approval needs evidence on the card: say what was checked and how', { taskId: current.taskId });
      }
      const beforeDemand = current.status;
      const ready = this.taskLedger.update({ taskId: current.taskId, by: selfId, status: 'ready', evidence: input.evidence, note: input.note });
      this.#scheduleSave();
      void this.#audit({ event: 'task', action: 'demanded', taskId: ready.taskId, status: ready.status, from: selfId, time: at() });
      void this.#pushCompletionReceipt({ before: beforeDemand, task: ready, by: selfId, sender, note: input.note });
      const awaiting = owner ?? null;
      return answer({
        task: this.#withRosterNames(this.taskLedger.get(ready.taskId)),
        awaitingApprovalBy: awaiting,
        note: awaiting === null
          ? `${ready.taskId} is ready, but the card records no owner to approve it — say who should decide.`
          : `${ready.taskId} is ready; ${awaiting} decides.`,
      });
    }
    if (action === 'drop') {
      // Dropping edits closed work in place, which the ledger otherwise refuses,
      // so the reason is a required field rather than a nicety: a dropped card
      // with no "why" is indistinguishable from an accident.
      const reason = typeof input.note === 'string' ? input.note.trim() : '';
      if (reason === '') this.#reject('reason_required', 'dropping a task needs a reason: pass note="why"', { taskId: String(input.taskId ?? '') });
      const beforeDrop = this.taskLedger.get(input.taskId).status;
      const dropped = this.taskLedger.update({ taskId: input.taskId, by: selfId, status: 'dropped', note: reason });
      this.#scheduleSave();
      void this.#audit({ event: 'task', action: 'dropped', taskId: dropped.taskId, status: dropped.status, from: selfId, note: reason, time: at() });
      void this.#pushCompletionReceipt({ before: beforeDrop, task: dropped, by: selfId, sender, note: reason });
      return answer({ task: this.#withRosterNames(this.taskLedger.get(dropped.taskId)), note: `${dropped.taskId} dropped: ${reason}` });
    }
    if (action === 'group') {
      return answer(await this.#taskGroups(input, selfId));
    }
    if (action === 'context') {
      return answer(await this.#messageContext(input, selfId));
    }
    this.#reject('invalid_action', `unknown task action "${action}"; expected list, report, open, demand, group, drop, or context`, { action });
  }

  /**
   * Ask one question of a disposable side Session and return at once.
   *
   * This is the `ask` tier, and it is deliberately *not* `mps_send`: a send
   * wakes the target itself, so a question would land in that Session's own
   * transcript and pollute the work it is doing. An ask instead creates a
   * throwaway Session that carries nothing but the question, the target's
   * identity and the paths it needs, so the answer costs the target's context
   * nothing and the asker keeps talking while it runs.
   *
   * The call returns a task id immediately; the answer arrives later as a
   * receipt. The side Session's first finished turn is captured as evidence and
   * promoted to `ready`, which is what triggers the completion receipt the owner
   * already knows. When the question times out, the sweeper reports it once,
   * drops the task, and archives the side Session — the side Session only, never
   * the Session the question was about.
   *
   * @param {object} input - ask request.
   * @param {string} input.to - target reference (id, prefix, title, cwd).
   * @param {string} input.prompt - the question, self-contained.
   * @param {number} [input.timeoutMinutes] - total time limit, default `askTimeoutMinutes`.
   * @param {boolean} [input.archiveOnClose] - archive the side Session when the task closes.
   * @param {string} [input.preset] - preset for the side Session, default `askPreset`.
   * @param {string} [input.title] - task title, defaulted from the prompt.
   * @param {object} input.sender - `{id, title, cwd}` of the asking Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the ask receipt, including `taskId` and `sessionId`.
   */
  async ask(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) this.#reject('no_sender', 'an ask needs the calling Session', { from: null });
    if (!this.config.allowSpawn) {
      this.#reject('spawn_disabled', 'mps_new is disabled by this deployment (allowSpawn: false)', { from: selfId, to: null });
    }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (prompt === '') this.#reject('invalid_prompt', 'mps_new needs a non-empty prompt', { from: selfId });
    const target = await this.resolveTarget(input.to, { selfId, signal: input.signal });
    const timeoutMinutes = Number.isInteger(input.timeoutMinutes)
      ? clampInteger(input.timeoutMinutes, this.config.askTimeoutMinutes, 1, 10080)
      : this.config.askTimeoutMinutes;
    const archiveOnClose = input.archiveOnClose !== false && this.config.askArchiveOnClose === true;
    const cwd = firstString(target.cwd, sender.cwd);
    const title = firstString(input.title) ?? `ask: ${spawnTitle(prompt)}`;
    const task = this.taskLedger.create({
      title,
      kind: 'ask',
      owner: selfId,
      timeoutMinutes,
      archiveOnClose,
      ephemeral: true,
      question: prompt,
      cwd,
      workspace: firstString(this.#workspaceRootFor(cwd)),
      createdBy: selfId,
    });
    const sessionId = `session-core-${createHash('sha256').update(`ask:${task.taskId}`).digest('hex').slice(0, 20)}`;
    const preset = firstString(input.preset, this.config.askPreset);
    const created = await this.sessionsApi.create({
      ...cwd === undefined ? {} : { cwd },
      ...preset === undefined ? {} : { agentPreset: preset },
      sessionId,
    });
    const sideSessionId = String(created?.sessionId ?? sessionId);
    this.taskLedger.bind({ taskId: task.taskId, sessionId: sideSessionId, assignee: sideSessionId, ephemeralSessionId: sideSessionId, cwd });
    this.#scheduleSave();
    // A side Session is created by the asking Session, so its temp-tier leader is
    // the asker — recorded here because the event log does not carry the author.
    await this.rosterTouch({ sessionId: sideSessionId, createdBy: selfId, addedBy: selfId });
    const body = askEnvelope({ taskId: task.taskId, prompt, target, selfId, minutes: timeoutMinutes });
    let delivered = false;
    try {
      const admitted = await this.#admit({
        target: {
          sessionId: sideSessionId,
          cwd,
          // No explicit `undefined`: the rc.2 Host refuses such a result outright.
          running: false,
          agentAvailable: true,
          targetable: true,
          isSubagent: false,
          updatedAt: this.clock(),
          searchText: '',
        },
        sender,
        text: body,
        messageId: `session-core:ask:${task.taskId}`,
        thread: { threadId: `th-${task.taskId}`, hop: 1 },
        signal: input.signal,
      });
      delivered = admitted !== undefined;
    } catch (error) {
      // The task stays open on purpose: the question exists, and the caller can
      // retry it with mps_send instead of losing the task id it was given.
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: ask ${task.taskId} could not reach its side Session: ${detail}`);
      }
    }
    void this.#audit({
      event: 'ask',
      action: 'opened',
      taskId: task.taskId,
      sessionId: sideSessionId,
      target: target.sessionId,
      from: selfId,
      delivered,
      time: new Date(this.clock()).toISOString(),
    });
    // The ask is a lead-side invocation of the target: enroll the real target,
    // never the disposable side Session created to hold the question.
    await this.rosterTouch({ sessionId: target.sessionId, title: target.title, invoked: true, addedBy: selfId, row: target });
    const view = this.taskLedger.get(task.taskId);
    return {
      taskId: task.taskId,
      sessionId: sideSessionId,
      target: target.sessionId,
      status: view.status,
      timeoutMinutes,
      timeoutDeadline: view.timeoutDeadline,
      delivered,
      note: `Ask ${task.taskId} is running in side Session ${sideSessionId}; the answer arrives as a receipt, or as one [timeout] notice after ${timeoutMinutes} minute(s). The target Session ${target.sessionId} was not touched.`,
    };
  }

  /**
   * Fork one Session into a branch that knows it is a branch.
   *
   * The failure this exists for is a branch that believes it is still the main
   * line: it continues the parent's work, answers as if it were the parent, and
   * nobody notices until two Sessions have done the same thing. So the branch is
   * not just forked — it is *told*, in its first durable message, which Session
   * it came from, at which sequence it was cut, and that it must not read the
   * parent's intentions as its own.
   *
   * The Host's `fork` copies every event before the boundary, so a huge Session
   * must name its cut: above `branchMaxEvents` an omitted boundary is refused
   * rather than silently copying a 30k-event transcript.
   *
   * @param {object} input - branch request.
   * @param {string} input.to - source Session reference.
   * @param {number} [input.boundary] - inclusive source event seq to cut at.
   * @param {string} [input.title] - title for the branch.
   * @param {string} [input.goal] - the branch's own task; also starts its first turn.
   * @param {boolean} [input.ephemeral] - treat the branch as disposable.
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} the branch receipt.
   */
  async branch(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) this.#reject('no_sender', 'a branch needs the calling Session', { from: null });
    const source = await this.resolveTarget(input.to, { selfId, signal: input.signal });
    const live = this.sessionStore?.get?.(source.sessionId);
    if (live === undefined || live === null) {
      this.#reject(
        'branch_not_live',
        `session "${source.sessionId}" is not live, so it cannot be forked; a fork copies the in-memory log and this core never revives a Session on its own — open it first, then branch it`,
        { sessionId: source.sessionId },
      );
    }
    const eventCount = Number.isSafeInteger(live.seq)
      ? live.seq
      : typeof live.snapshotEvents === 'function' ? live.snapshotEvents().length : 0;
    let boundary = Number.isSafeInteger(input.boundary) ? input.boundary : undefined;
    if (boundary !== undefined && (boundary < 0 || boundary >= eventCount)) {
      this.#reject(
        'invalid_boundary',
        `boundary ${boundary} does not exist in session "${source.sessionId}" (last seq: ${Math.max(0, eventCount - 1)})`,
        { sessionId: source.sessionId, boundary },
      );
    }
    if (boundary === undefined && this.config.branchMaxEvents > 0 && eventCount > this.config.branchMaxEvents) {
      this.#reject(
        'branch_too_large',
        `session "${source.sessionId}" has ${eventCount} events (limit ${this.config.branchMaxEvents}); pass boundary=<seq> to fork only the part you need — a fork copies every event before the cut`,
        { sessionId: source.sessionId, events: eventCount },
      );
    }
    const forked = await this.sessionsApi.fork({
      sessionId: source.sessionId,
      ...boundary === undefined ? {} : { atSeq: boundary },
    });
    const childId = String(forked?.sessionId ?? '');
    if (childId === '') this.#reject('branch_failed', 'the Host did not return an id for the new branch', { sessionId: source.sessionId });
    const cut = boundary ?? Math.max(0, eventCount - 1);
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    const title = firstString(input.title) ?? `↳ ${firstString(source.title, source.sessionId)} #${cut}`;
    const task = this.taskLedger.create({
      title: `branch: ${title}`,
      kind: 'branch',
      owner: selfId,
      sessionId: childId,
      parentSession: source.sessionId,
      boundary: cut,
      ephemeral: input.ephemeral === true,
      archiveOnClose: input.ephemeral === true,
      cwd: firstString(source.cwd, sender.cwd),
      createdBy: selfId,
    });
    const header = branchHeader({ parentId: source.sessionId, parentTitle: source.title, boundary: cut, goal });
    const wrote = await this.#writeBranchHeader(childId, header, { wake: goal !== '', branchOf: source.sessionId });
    const renamed = await this.#renameBranch(childId, title);
    // A branch must know both where it was born from and what it was cut out of:
    // `createdBy` is the parent that opened it (so the tree gets an edge),
    // `forkedFrom` is the source Session whose events it inherited.
    await this.rosterTouch({
      sessionId: childId,
      title,
      addedBy: selfId,
      createdBy: selfId,
      parentSession: selfId,
      forkedFrom: source.sessionId,
    });
    this.#scheduleSave();
    void this.#audit({
      event: 'branch',
      action: 'forked',
      taskId: task.taskId,
      sessionId: childId,
      parent: source.sessionId,
      boundary: cut,
      from: selfId,
      time: new Date(this.clock()).toISOString(),
    });
    const warnings = [];
    if (this.config.branchMaxEvents > 0 && cut > this.config.branchMaxEvents) {
      warnings.push(`the cut copies ${cut + 1} events into the branch; that is a large context`);
    }
    if (!wrote) warnings.push('the branch header message could not be written — this branch does not know it is a branch');
    if (!renamed) warnings.push('the branch title was not set (no session-title service in this Host)');
    return {
      taskId: task.taskId,
      sessionId: childId,
      parentSession: source.sessionId,
      boundary: cut,
      title,
      headerWritten: wrote,
      started: goal !== '',
      ...warnings.length === 0 ? {} : { warnings },
      note: `Branched ${source.sessionId} at seq ${cut} into ${childId}. The branch was told where it came from${goal === '' ? '' : ' and started on its own goal'}; talk to it with mps_send.`,
    };
  }

  /**
   * Re-point one Session's leader, and persist it at once.
   *
   * The leader is *derived*, never stored: `createdBy` beats the branch parent. Nothing in the Host lets a caller write
   * `createdBy`, so this is the one supported way to change it — it writes the
   * roster row and flushes to disk immediately, instead of leaving the change
   * to a debounced save that the next turn would overwrite with its in-memory
   * snapshot.
   *
   * Passing `leader: null` clears the author, which puts the Session back
   * outside the tree (its own root, `level` 1) instead of inventing a parent.
   * @param {object} [input] - `{to, leader, sender, signal}`.
   * @returns {Promise<object>} the before/after leaders.
   */
  async setLeader(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) this.#reject('no_sender', 'changing a leader needs the calling Session', { from: null });
    const target = await this.resolveTarget(input.to, {
      selfId,
      signal: input.signal,
      // `mps_memo` / `mps_set_info` re-point the caller's OWN row, which needs self addressing
      // even when the profile forbids it for message delivery.
      ...(input.allowSelf === true ? { allowSelf: true } : {}),
    });
    const raw = input.leader;
    const clear = raw === null || raw === undefined || raw === '';
    let leaderId = '';
    let leaderTitle = '';
    if (!clear) {
      const leader = await this.resolveTarget(raw, { selfId, signal: input.signal });
      leaderId = leader.sessionId;
      leaderTitle = firstString(leader.title, leader.name) ?? '';
      if (leaderId === target.sessionId) {
        this.#reject('leader_self', 'a Session cannot lead itself', { sessionId: leaderId });
      }
      // Walk up from the proposed leader: reaching the target would close a loop.
      let cursor = leaderId;
      const guard = new Set();
      while (cursor !== '' && !guard.has(cursor) && guard.size < 64) {
        if (cursor === target.sessionId) {
          this.#reject('leader_cycle', `"${leaderId}" already reports, through its own chain, to "${target.sessionId}" — that would close a loop`, {
            sessionId: target.sessionId,
            leader: leaderId,
          });
        }
        guard.add(cursor);
        cursor = this.#authorOf(cursor);
      }
    }
    const dryRun = input.dryRun === true;
    const entry = this.roster.entries.get(target.sessionId);
    if (entry === undefined && !dryRun) {
      await this.rosterTouch({ sessionId: target.sessionId, title: target.title, addedBy: selfId });
    }
    const row = this.roster.entries.get(target.sessionId);
    if (row === undefined && !dryRun) this.#reject('leader_no_roster', `could not register "${target.sessionId}" in the roster`, { sessionId: target.sessionId });
    const before = firstString(row?.createdBy) ?? '';
    let wrote = false;
    if (!dryRun) {
      row.parentSession = clear ? '' : leaderId;
      row.createdBy = leaderId;
      // 3.9.2 — both fields are this process's decision; the save must keep them
      // even if another process wrote the row meanwhile.
      this.#markRosterDirty(target.sessionId, ['parentSession', 'createdBy']);
      this.#rosterTrace(
        `pid=${process.pid} op=set-leader sessionId=${target.sessionId} by=${selfId} `
        + `createdBy ${before} -> ${leaderId} parentSession -> ${row.parentSession} rows=${this.roster.entries.size}`,
      );
      wrote = await this.persistNow();
      void this.#audit({
        event: 'leader',
        action: clear ? 'cleared' : 'set',
        sessionId: target.sessionId,
        from: before,
        to: leaderId,
        by: selfId,
        time: new Date(this.clock()).toISOString(),
      });
    }
    // A dry run stops before the write and keeps every check above it: a rehearsal
    // that skips the refusals would advertise a change a real call then rejects.
    const tree = await this.#hierarchyFromHost();
    return {
      sessionId: target.sessionId,
      title: firstString(target.title, target.name) ?? '',
      before,
      leader: leaderId,
      leaderTitle,
      level: tree.levelOf(target.sessionId),
      persisted: wrote === true,
      dryRun,
      note: dryRun
        ? (clear
          ? `dry run: "${target.sessionId}" would no longer report to anyone; nothing was written.`
          : `dry run: "${target.sessionId}" would report to "${leaderId}"; nothing was written.`)
        : clear
          ? `"${target.sessionId}" no longer reports to anyone.`
          : `"${target.sessionId}" now reports to "${leaderId}"; the change is on disk (${wrote === true ? 'flushed' : 'scheduled'}).`,
    };
  }

  /**
   * Write the branch's first durable message.
   *
   * `developer/message` cannot be appended outside a turn — DSH validates the
   * role against the event type — so the header is a `user`-role message with an
   * agent source, which is what makes the Web UI render it as a non-human card.
   * @param {string} sessionId - branch Session.
   * @param {string} text - header body.
   * @param {object} options - `{wake}`: start the branch's first turn.
   * @returns {Promise<boolean>} whether the header landed.
   */
  async #writeBranchHeader(sessionId, text, options = {}) {
    try {
      // `resolveAgent` is the documented way to reach a live Agent (the notice
      // path uses it); `readAgent` covers a Host that only exposes the store.
      // Bounded as well: this path has a fallback (`readAgent`), so a Host that
      // stops answering costs a deadline, not the whole call.
      let agent;
      try {
        const resolved = typeof this.sessionsApi.resolveAgent === 'function'
          ? await settleWithin(() => this.sessionsApi.resolveAgent(sessionId), this.config.hostCallTimeoutMs)
          : undefined;
        agent = resolved?.state === 'answer' ? resolved.value?.agent : undefined;
      } catch {
        agent = undefined;
      }
      if (agent === undefined) agent = readAgent(this.ctx, sessionId);
      if (agent === undefined) return false;
      const message = createInboundMessage({
        text,
        source: { kind: NOTICE_SOURCE_KIND, form: 'relay', branchOf: options.branchOf ?? sessionId },
      });
      if (options.wake === true && typeof agent.followup === 'function') {
        agent.followup(message);
      } else if (typeof agent.inject === 'function') {
        agent.inject(message);
      } else if (typeof agent.followup === 'function') {
        agent.followup(message);
      } else {
        return false;
      }
      await this.#flushTarget(agent);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: branch header for ${sessionId} was not written: ${detail}`);
      return false;
    }
  }

  /**
   * Name a branch Session, when the Host mounts a title service.
   * @param {string} sessionId - branch Session.
   * @param {string} title - requested title.
   * @returns {Promise<boolean>} whether the title was written.
   */
  async #renameBranch(sessionId, title) {
    const titles = this.ctx.get?.('sessionTitle', false);
    if (titles === undefined || titles === null || typeof titles.rename !== 'function') return false;
    const live = this.sessionStore?.get?.(sessionId);
    if (live === undefined || live === null) return false;
    try {
      titles.rename(live, title);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: branch title for ${sessionId} was not set: ${detail}`);
      return false;
    }
  }

  /**
   * Capture a finished ask turn as its answer.
   *
   * The side Session of an ask exists for exactly one exchange, so its first
   * completed turn is the answer: the last assistant text becomes the task's
   * evidence and the task goes `ready`, which fires the ordinary completion
   * receipt. Nothing is captured for a Session this core did not create.
   * @param {object} session - Session whose turn ended.
   * @returns {void}
   */
  #captureAskAnswer(session) {
    const sessionId = typeof session?.id === 'string' ? session.id : '';
    if (sessionId === '') return;
    const task = [...this.taskLedger.tasks.values()].find((row) => row.kind === 'ask'
      && row.ephemeralSessionId === sessionId
      && (row.status === 'open' || row.status === 'in_progress'));
    if (task === undefined) return;
    const answer = lastAssistantText(session);
    if (answer === '') return;
    try {
      const before = task.status;
      const view = this.taskLedger.update({ taskId: task.taskId, by: sessionId, status: 'ready', evidence: [answer] });
      this.#scheduleSave();
      void this.#pushCompletionReceipt({ before, task: view, by: sessionId, sender: { id: sessionId } });
      void this.#audit({
        event: 'ask',
        action: 'answered',
        taskId: task.taskId,
        sessionId,
        chars: answer.length,
        time: new Date(this.clock()).toISOString(),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: ask ${task.taskId} answer was not recorded: ${detail}`);
    }
  }

  /**
   * Archive the disposable Session a task created for itself.
   *
   * The id always comes from `task.ephemeralSessionId`, which this core writes
   * only for Sessions it created — a real target Session can never appear here,
   * which is what keeps "archive my side Session" from ever archiving the work
   * someone was doing.
   * @param {object} task - task view carrying `ephemeralSessionId`.
   * @param {string} reason - why it is being archived (audited).
   * @returns {Promise<boolean>} whether the Host archived it.
   */
  async #archiveEphemeral(task, reason) {
    const sessionId = typeof task?.ephemeralSessionId === 'string' ? task.ephemeralSessionId : '';
    if (sessionId === '' || task?.archiveOnClose !== true) return false;
    const registry = this.workspacesApi;
    if (registry === undefined || registry === null || typeof registry.archiveSession !== 'function') return false;
    try {
      // `stopActivity` is required: the side Session may still be finishing the
      // turn that produced the answer, and the Host refuses to archive a live one.
      await registry.archiveSession(sessionId, { stopActivity: true });
      void this.#audit({
        event: 'archive',
        action: 'archived',
        sessionId,
        taskId: task.taskId ?? null,
        reason,
        time: new Date(this.clock()).toISOString(),
      });
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: could not archive side Session ${sessionId}: ${detail}`);
      return false;
    }
  }


  /**
   * Ask, answer, cancel, or list questions that need a human decision.
   * @param {object} input - attention operation.
   * @param {object} input.sender - calling Session `{id, title, cwd}`.
   * @param {'ask'|'list'|'answer'|'cancel'} input.action - operation.
   * @param {string} [input.taskId] - task the question blocks, for `ask`.
   * @param {string} [input.question] - one concrete question.
   * @param {string[]} [input.options] - bounded choices.
   * @param {string} [input.recommendation] - suggested answer.
   * @param {string} [input.attentionId] - question to answer or cancel.
   * @param {string} [input.answer] - the human's decision.
   * @param {string} [input.reason] - why a question is no longer needed.
   * @param {string} [input.status] - filter for `list`.
   * @param {number} [input.limit] - maximum rows, for `list`.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} attention view, operation note, or a listing.
   */
  async attention(input = {}) {
    const sender = input.sender ?? {};
    const selfId = firstString(sender.id);
    if (selfId === undefined) {
      this.#reject('no_sender', 'an attention operation needs the calling Session', { from: null });
    }
    const action = firstString(input.action) ?? 'list';
    const at = () => new Date(this.clock()).toISOString();
    if (action === 'list') {
      const listed = this.attentionLedger.list({ status: input.status, taskId: input.taskId, limit: input.limit });
      return {
        attentions: listed.attentions,
        total: listed.total,
        note: listed.total === 0
          ? 'No question is waiting for an answer.'
          : `${listed.total} question(s) waiting; relay each one to the user without rewriting it.`,
      };
    }
    if (action === 'ask') {
      const attention = this.attentionLedger.create({
        taskId: input.taskId,
        question: input.question,
        options: input.options,
        recommendation: input.recommendation,
        askedBy: selfId,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'attention',
        action: 'asked',
        attentionId: attention.attentionId,
        taskId: attention.taskId,
        from: selfId,
        time: at(),
      });
      // Best effort: surface the question on the main Session immediately, so
      // the user sees it without polling. A workspace with no registered main
      // still stores the attention and the caller relays it itself.
      let delivered = false;
      let deliveryError;
      try {
        const mains = this.roleRegistry.mains({ cwd: sender.cwd });
        const main = mains[0] ?? (this.roleRegistry.mains().length === 1 ? this.roleRegistry.mains()[0] : undefined);
        if (main !== undefined && main.sessionId !== selfId) {
          await this.send({
            to: main.sessionId,
            kind: 'question',
            message: attentionMessage(attention, sender),
            payload: { attention },
            sender,
            signal: input.signal,
          });
          delivered = true;
        }
      } catch (error) {
        deliveryError = error instanceof Error ? error.message : String(error);
      }
      return {
        attention,
        delivered,
        ...deliveryError === undefined ? {} : { deliveryError },
        note: delivered
          ? 'Asked; the question was forwarded to the main Session for the user.'
          : 'Asked; relay it to the user yourself (no main Session received it).',
      };
    }
    if (action === 'answer') {
      const attention = this.attentionLedger.answer({
        attentionId: input.attentionId,
        answer: input.answer,
        answeredBy: selfId,
      });
      this.#scheduleSave();
      void this.#audit({
        event: 'attention',
        action: 'answered',
        attentionId: attention.attentionId,
        taskId: attention.taskId,
        from: selfId,
        time: at(),
      });
      // An answer to a task-level question only records the answer: the core
      // never reconfigures a Session.
      return { attention, delivered: false, note: 'Answer recorded; the blocked task is in_progress again.' };
    }
    if (action === 'cancel') {
      const attention = this.attentionLedger.cancel({ attentionId: input.attentionId, reason: input.reason, by: selfId });
      this.#scheduleSave();
      void this.#audit({
        event: 'attention',
        action: 'cancelled',
        attentionId: attention.attentionId,
        taskId: attention.taskId,
        from: selfId,
        time: at(),
      });
      return { attention, delivered: false, note: 'Question cancelled; the blocked task is in_progress again.' };
    }
    this.#reject('invalid_action', `unknown attention action "${action}"; expected ask, list, answer, or cancel`, { action });
  }

  /**
   * Resolve one Session id to its live row, when it still exists.
   * @param {string} sessionId - Session to look up.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object|undefined>} the row, when listed.
   */
  async #rowById(sessionId, signal) {
    try {
      const rows = await this.rows(signal);
      return rows.find((row) => row.sessionId === sessionId);
    } catch {
      return undefined;
    }
  }

  /**
   * Workspace tree a directory belongs to, when one is registered.
   * @param {string|undefined} cwd - Session working directory.
   * @returns {string|undefined} the registered workspace root.
   */
  #workspaceRootFor(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return undefined;
    const registry = this.workspacesApi;
    const listed = registry !== undefined && typeof registry.list === 'function' ? registry.list() : [];
    for (const item of Array.isArray(listed) ? listed : []) {
      const root = typeof item?.path === 'string' ? item.path : undefined;
      if (root !== undefined && samePath(root, cwd)) return root;
    }
    return undefined;
  }

  /**
   * Resolve `to: "main"` to the coordinating Session of the caller's workspace.
   * @param {object|undefined} sender - calling Session `{id, cwd}`.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object>} the delivery target row.
   */
  async #resolveMainTarget(sender, signal) {
    const local = this.roleRegistry.mains({ cwd: sender?.cwd });
    if (local.length === 1) return this.#targetFromRole(local[0], signal);
    if (local.length > 1) {
      this.#reject(
        'ambiguous_main',
        `several main Sessions are registered for "${String(sender?.cwd)}": ${local.map((record) => record.sessionId).join(', ')}; name one by sessionId`,
        { candidates: local.map((record) => record.sessionId) },
      );
    }
    const all = this.roleRegistry.mains();
    if (all.length === 1) return this.#targetFromRole(all[0], signal);
    if (all.length === 0) {
      this.#reject(
        'no_main',
        'no main Session is registered: address the Session the user talks to by its sessionId (mps_list shows which one that is), or pass to: "main" after one was spawned with mps_new { role: "main", preset: "wisteria" }',
        { from: sender?.id ?? null },
      );
    }
    this.#reject(
      'ambiguous_main',
      `several main Sessions exist and none belongs to your workspace: ${all.map((record) => record.sessionId).join(', ')}; name one of those ids, or register your workspace main Session first`,
      { candidates: all.map((record) => record.sessionId) },
    );
  }

  /**
   * Turn a stored role into a delivery target row.
   * @param {object} record - role record.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object>} the target row.
   */
  async #targetFromRole(record, signal) {
    const row = await this.#rowById(record.sessionId, signal);
    if (row !== undefined) return row;
    // A registered main that the Host no longer lists can still be the Session
    // the user is talking to (for example while it starts up); address it by id.
    return {
      sessionId: record.sessionId,
      title: record.title,
      cwd: record.cwd ?? record.workspace,
      running: false,
      agentAvailable: true,
      targetable: true,
      isSubagent: false,
      updatedAt: this.clock(),
      searchText: '',
    };
  }

  /**
   * Admit a short question through the same path as other notices.
   *
   * The retired question tools used to call `sessionController.prompt()` directly,
   * which creates a human `user` message and therefore a full user bubble. This
   * wrapper routes an already-resolved target through `#admit`, so the message
   * carries the durable `agent-message` source (rendered as an agent card, never
   * a user bubble).
   *
   * @param {object} input - question request.
   * @returns {Promise<object>} the admission receipt.
   */
  async admitQuestion(input = {}) {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    if (sessionId === '') throw new Error('admitQuestion needs a target sessionId');
    const key = randomUUID();
    const admitted = await this.#admit({
      target: { sessionId, cwd: '', title: '' },
      sender: { id: typeof input.senderId === 'string' ? input.senderId : '', title: '', cwd: '' },
      text: typeof input.text === 'string' ? input.text : '',
      messageId: `ask:${key}`,
      thread: { threadId: `th-ask-${key}`, hop: 1 },
      signal: input.signal,
    });
    return { admitted, sessionId };
  }

  /**
   * Report one message up the chain, or ask a superior one question.
   *
   * This is what those tools became: a message that reaches a
   * Session higher in the reporting tree without occupying the caller's
   * context. A level is `rootLevel` plus the number of authors above the
   * Session, and every row reports to whoever created it — no per-Session
   * hierarchy attribute is ever written, and no preset name is a rank (2.4.0).
   *
   * @param {object} input - send request.
   * @param {string} input.message - the question or report body.
   * @param {string} [input.to] - target sessionId or roster name; omitted = my leader.
   * @param {object} input.sender - `{id}` of the calling Session.
   * @param {boolean} [input.allowDownward] - internal: accepted for compatibility, no longer limits reach.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} receipt plus `{target, level, leader}`.
   */
  /**
   * Where a message goes when the caller names no target.
   *
   * There is exactly one answer to that question, so there is exactly one
   * resolver: a send with `to` omitted and a leaderless report both call it, and
   * can therefore never disagree. The chain is the caller's own leader (who
   * created it, else its branch parent), then the main brain (`mainbrain.json`
   * pointer, else the config pointer, else the first preset in
   * `mainBrainPresets` with a roster row in service). Two refusals keep a "report" from looking
   * delivered when nothing moves: `leaderless_self` when the caller IS the main
   * brain, `leaderless_no_leader` when no tier yields anybody — and that note
   * lists reachable Sessions, because a bare "pass `to`" leaves nothing to pass.
   *
   * @param {string} selfId - the calling Session.
   * @param {{signal?: AbortSignal}} [options] - cancellation.
   * @returns {Promise<{ok: true, sessionId: string, source: string}|{ok: false, code: string, note: string, sessionId: string, source: string}>} the recipient, or why there is none.
   */
  async resolveDefaultRecipient(selfId, options = {}) {
    const id = typeof selfId === 'string' ? selfId : '';
    const tree = await this.#hierarchyFromHost();
    if (id !== '' && tree.recordedAuthorOf(id) === id) {
      // 2.3.0: a self-referential row (a roster row whose `createdBy` is itself)
      // used to fall through to the main brain. It is a refusal now: resolving to
      // the caller is `self_send_disabled`, never a silent redirect upward.
      throw new BusError(
        'self_send_disabled',
        "the leader chain resolved to this Session itself (a self-referential roster row); sending to yourself is disabled. Name the Session you want, or fix the row's `createdBy`.",
        { target: id, via: 'leader' },
      );
    }
    const ownLeader = tree.leaderOf(id);
    if (ownLeader !== '') return { ok: true, sessionId: ownLeader, source: 'leader' };
    const mainBrainId = this.#mainBrainTarget();
    if (mainBrainId === '') {
      return {
        ok: false,
        code: 'leaderless_no_leader',
        source: 'none',
        sessionId: '',
        note: await this.#noRecipientNote(),
      };
    }
    if (mainBrainId === id) {
      return {
        ok: false,
        code: 'leaderless_self',
        source: 'self',
        sessionId: '',
        note: '你就是主脑（mainbrain.json 指针指向你，或你是 mainBrainPresets 里第一个在岗的预设），没有上级可报。要派活/收证据/关单用 mps_task，要通知别人用 mps_send 显式给 to。',
      };
    }
    return { ok: true, sessionId: mainBrainId, source: 'mainbrain' };
  }

  /**
   * Resolve `mps_send`'s `to` — one parameter, three forms.
   *
   *   - omitted / `"leader"`: {@link Core#resolveDefaultRecipient}'s chain;
   *   - `"latest"`: the peer of the newest recorded message (either direction),
   *     falling back to the leader chain when the ledger has no such message;
   *   - anything else: an explicit reference, resolved by `send` itself.
   *
   * The keywords are checked before id/name matching on purpose: a Session whose
   * title happens to be "leader" must not steal the reserved word, and a title is
   * still reachable by sessionId.
   *
   * @param {string} reference - the raw `to` value.
   * @param {string} selfId - the calling Session.
   * @param {{signal?: AbortSignal}} [options] - cancellation.
   * @returns {Promise<{ok: true, sessionId: string, source: string, evidence?: object}|{ok: false, code: string, note: string, source: string}>} the recipient, or why there is none.
   */
  async resolveRecipient(reference, selfId, options = {}) {
    const raw = typeof reference === 'string' ? reference.trim() : '';
    const keyword = raw.toLowerCase();
    // 2.3.0: whichever form resolves a target, the result must not be the caller.
    // A self-resolving `leader` (a self-referential roster row) and a `latest`
    // that lands on the caller are refused — never redirected to the main brain,
    // never quietly stepped over to the next-newest peer.
    const refuseSelf = (resolved) => {
      if (resolved && resolved.ok !== false && resolved.sessionId === selfId) {
        throw new BusError(
          'self_send_disabled',
          `\`to: "${raw}"\` resolved to this Session itself; sending to yourself is disabled. Name the Session you want, or omit \`to\` to reach your leader.`,
          { target: selfId, via: resolved.source },
        );
      }
      return resolved;
    };
    if (raw === '' || keyword === 'leader') return refuseSelf(await this.resolveDefaultRecipient(selfId, options));
    // `"self"` is not an id to match: it says out loud what the guard forbids, so
    // it is refused here instead of being looked up as a Session name.
    if (keyword === 'self') {
      throw new BusError('self_send_disabled', 'sending to your own Session is disabled; "self" is not a recipient — name the Session you want, or omit `to` to send to your leader.', { target: selfId });
    }
    if (keyword === 'latest') {
      const last = this.ledger.lastPeer(selfId);
      if (last === null) {
        const fallback = await this.resolveDefaultRecipient(selfId, options);
        return { ...fallback, via: 'latest→leader' };
      }
      // The evidence names the ledger entry the answer came from, so a wrong
      // "latest" can be traced to one message instead of being re-guessed.
      return refuseSelf({
        ok: true,
        sessionId: last.sessionId,
        source: 'latest',
        evidence: {
          messageId: last.messageId,
          at: new Date(last.at).toISOString(),
          from: last.from,
          to: last.to,
          direction: last.direction,
        },
      });
    }
    return refuseSelf({ ok: true, sessionId: raw, source: 'explicit' });
  }

  /**
   * The sentence a "no recipient" refusal carries: why nobody was found, and
   * which Sessions could have been named. A list is not decoration — the caller
   * has just failed to name anybody, so it must be handed something nameable.
   * @returns {Promise<string>} the note.
   */
  async #noRecipientNote() {
    const presets = this.config.mainBrainPresets;
    const onDuty = [];
    for (const entry of this.roster.entries.values()) {
      if (entry.archived === true || entry.state === 'archived') continue;
      if (typeof entry.sessionId !== 'string' || entry.sessionId === '') continue;
      onDuty.push(entry);
      if (onDuty.length >= 8) break;
    }
    const where = presets.length === 0
      ? '既没有 mainbrain.json 指针，也没有配置兜底预设'
      : `既没有 mainbrain.json 指针，清单 [${presets.join(', ')}] 里也没有在岗的预设`
    const lead = `找不到主脑：${where}。`
      + '用 mps_send 显式给 to，或写 mainbrain.json 指向一个会话。';
    const candidates = onDuty
      .map((entry) => `${entry.title || entry.name || entry.sessionId} (${entry.sessionId}, ${entry.preset || 'unknown'})`)
      .join('; ');
    return candidates === '' ? lead : `${lead}在岗的候选：${candidates}。`;
  }

  async sendLeader(input = {}) {
    const message = firstString(input.message);
    if (message === undefined) {
      throw new BusError('leader_message_required', 'mps_send needs a non-empty message');
    }
    const selfId = firstString(input.sender?.id) ?? '';
    const reference = firstString(input.to);
    let ownLeader = '';
    if (reference === undefined) {
      // One resolution for both tools and this core path, so `mps_send` without
      // `to` and a leaderless report can never disagree about where it goes.
      const resolved = await this.resolveDefaultRecipient(selfId, { signal: input.signal });
      if (resolved.ok !== true) {
        return {
          ok: false,
          code: resolved.code,
          note: resolved.note,
          admitted: null,
          sessionId: '',
          target: null,
          level: this.layoutRootLevel,
          leader: null,
        };
      }
      ownLeader = resolved.sessionId;
    }
    const target = reference === undefined
      ? await this.resolveTarget(ownLeader, { selfId, signal: input.signal })
      : await this.resolveTarget(reference, { selfId, signal: input.signal });
    // Levels never limit reach (1.7.0). Every Session now sits in a tree, so the
    // only thing `level` reports here is how deep the target is (2.4.0).
    const tree = await this.#hierarchyFromHost();
    const targetPlace = this.#governanceOf(target.sessionId, tree);
    const targetLevel = targetPlace.level;
    // A report addressed at the caller itself is not a report: it would look
    // delivered while nothing moves. Same stable code the push path uses.
    if (target.sessionId === selfId && this.config.allowSelf !== true) {
      throw new BusError('self_send_disabled', 'sending to your own Session is disabled (allowSelf: false); a report to yourself would look delivered while nothing moves', {
        target: target.sessionId,
      });
    }
    const key = randomUUID();
    const admitted = await this.#admit({
      target: { sessionId: target.sessionId, cwd: target.cwd ?? '', title: target.title ?? '' },
      sender: { id: selfId, title: '', cwd: '' },
      text: message,
      messageId: `leader:${key}`,
      thread: { threadId: `th-leader-${key}`, hop: 1 },
      signal: input.signal,
    });
    await this.rosterTouch({ sessionId: target.sessionId, title: target.title, invoked: true, addedBy: selfId, row: target });
    return {
      admitted,
      sessionId: target.sessionId,
      target: { sessionId: target.sessionId, title: target.title ?? '', preset: target.preset ?? '' },
      level: targetLevel,
      leader: targetPlace.leader,
    };
  }

  /**
   * The author recorded for one Session, as a plain address.
   *
   * Precedence, highest first: `createdBy` — the author the caller wrote when it
   * created this Session, in the roster row or on the record — then the branch
   * parent the Host put in the header (`parentSession`). Nothing else:
   * `mainBrainId` says *which* Session is the main brain, it is never a default
   * superior, and no preset name is consulted anywhere on this path (2.4.0).
   * @param {string} sessionId - the Session.
   * @param {object} [row] - the raw Session row, when the caller already has it.
   * @returns {string} the recorded author, or '' when nobody recorded one.
   */
  #authorOf(sessionId, row) {
    const entry = this.roster.entries.get(sessionId);
    const author = firstString(row?.createdBy, entry?.createdBy);
    if (author !== undefined) return author;
    return firstString(row?.parentSession, row?.parentSessionId, entry?.parentSession) ?? '';
  }

  /**
   * Build the tree over every Session this core knows about.
   *
   * The ids are the Host's rows *and* the roster's rows, unfiltered: a tree must
   * not change shape because one listing excludes subagents, archived rows or a
   * probe. `tree.js` owns the walk, the cycle cut and the visibility rule, so
   * `mps_list`, `mps_memo` and the graph all read one hierarchy.
   * @param {object[]} rows - the Host's Session rows.
   * @returns {object} the hierarchy.
   */
  #hierarchy(rows) {
    const byId = new Map();
    for (const row of rows ?? []) {
      if (typeof row?.sessionId === 'string' && row.sessionId !== '') byId.set(row.sessionId, row);
    }
    const ids = [...new Set([...byId.keys(), ...this.roster.entries.keys()])];
    // Read fresh on every call (3.1.0): the file is user state, and an edit must
    // not need a restart. 3.9.1: one read resolves the ruler *and* the leader
    // pattern together, so the two can never come from different snapshots of
    // the file, and the file is touched once per list instead of twice.
    const layout = resolveLayout({
      config: this.config.rootLevel,
      file: this.layoutFile,
      read: this.layoutFile === undefined
        ? () => ({ ok: false, reasons: ['missing'], path: '', rootLevel: null, leaderPattern: null })
        : undefined,
    });
    // Each warning is said once per process: a silently ignored setting is the
    // kind of thing that reads as a bug later, and a warning every list call
    // would bury everything else.
    const seen = this.layoutWarnings ?? (this.layoutWarnings = new Set());
    for (const warning of layout.warnings) {
      if (!seen.has(warning)) {
        seen.add(warning);
        this.logger?.warn?.(warning);
      }
    }
    const titleOfRow = (id) => firstString(byId.get(id)?.title, byId.get(id)?.name, this.roster.entries.get(id)?.title, this.roster.entries.get(id)?.name) ?? '';
    return makeHierarchy({
      rootLevel: layout.rootLevel,
      // The main brain is 0 by identity (3.1.0): `tree.js` reads it off this id,
      // never off `rootLevel`, so a configured number can never produce a
      // second 0.
      mainBrainId: this.#mainBrainTarget(),
      // A tree whose root matches `leaderPattern` starts its tree at 1.
      isLeadRoot: (rootId) => layout.matchLeader(rootId, titleOfRow(rootId)),
      ids,
      authorOf: (id) => this.#authorOf(id, byId.get(id)),
      isKnown: (id) => byId.has(id) || this.roster.entries.has(id),
      warn: (message) => this.logger?.warn?.(message),
    });
  }

  /**
   * The same tree, built from a fresh Host listing.
   * A Host that cannot list yields a roster-only tree — the roster still knows
   * who created whom, so the answer degrades instead of failing.
   * @returns {Promise<object>} the hierarchy.
   */
  async #hierarchyFromHost() {
    let rows = [];
    try {
      rows = await this.rows();
    } catch {
      rows = [];
    }
    return this.#hierarchy(rows);
  }

  /**
   * The Session a report goes to when the caller has no leader: the main brain.
   *
   * Three tiers, in this order (2.4.0):
   *   1. the pointer — an explicitly configured `mainBrainId`, or the value an
   *      earlier run wrote into `<DSH_HOME>/session-core/mainbrain.json`;
   *   2. `mainBrainPresets` (config, default `wisteria`): the first
   *      preset in the list that has a live roster row, tested in list order;
   *   3. '' — nobody, and the caller answers `leaderless_no_leader` with the
   *      on-duty candidates spelled out.
   *
   * No preset name is hard-coded on this path: either the pointer decides, or
   * the configured list does. The built-in default id is not treated as a
   * pointer — a home that never named a main brain asks the list instead of
   * trusting a literal that may name a Session this home has never seen.
   * @returns {string} the main brain's sessionId, or '' when none is configured.
   */
  #mainBrainTarget() {
    if (this.mainBrainSource !== 'default') {
      const pointer = firstString(this.config.mainBrainId);
      if (pointer !== undefined) return pointer;
    }
    // Rows record archiving as `state`, so an `archived` boolean is checked too.
    for (const preset of this.config.mainBrainPresets) {
      for (const entry of this.roster.entries.values()) {
        if (entry.archived === true || entry.state === 'archived') continue;
        if (entry.preset !== preset) continue;
        return entry.sessionId;
      }
    }
    return '';
  }

  /**
   * Place one Session in the tree: `{level, ancestorDepth, leader, governed, rootId}`.
   *
   * A thin adapter over `tree.js`, kept because several call sites want the place
   * and the edge together. `leader` is '' for a root: every Session belongs to
   * exactly one tree and the root is the row with nobody above it. A root is not
   * "outside the tree" any more — that distinction died with the preset ladder.
   * @param {string} sessionId - the Session.
   * @param {object} tree - the hierarchy the caller already built.
   * @returns {{level: number, ancestorDepth: number, leader: string, governed: boolean, rootId: string}} the place.
   */
  #governanceOf(sessionId, tree) {
    const leader = tree.leaderOf(sessionId);
    return {
      level: tree.levelOf(sessionId),
      ancestorDepth: tree.ancestorDepthOf(sessionId),
      leader,
      governed: leader !== '',
      rootId: tree.rootOf(sessionId),
    };
  }

  /**
   * Admit one core message into an already-resolved target.
   * @param {object} input - delivery request.
   * @returns {Promise<object>} the delivery receipt.
   */
  async deliver(input) {
    const { target, sender } = input;
    const kind = KIND_SET.has(input.kind) ? input.kind : undefined;
    const closing = input.closing === true;
    const requestedMaxHops = clampInteger(input.maxHops, 0, 1, 64);
    const body = typeof input.message === 'string' ? input.message : '';
    const crossWorkspace = !sameWorkspace(target.cwd, sender?.cwd);
    const scopes = normalizeScopes(input.writeScopes);
    /** Every refusal is audited and carries a stable code. */
    const reject = (code, message, details = {}) => this.#reject(code, message, {
      from: sender?.id ?? null,
      to: target.sessionId,
      chars: body.length,
      crossWorkspace,
      ...details,
    });

    if (typeof sender?.id !== 'string' || sender.id === '') {
      reject('no_sender', 'a pushed message needs a calling Session so the receiver can answer');
    }
    if (body.trim() === '') reject('empty_message', 'the message must contain non-whitespace text');
    const spoolDir = this.config.spoolLongMessages ? this.#spoolDir() : undefined;
    const needsSpool = body.length > this.config.maxMessageChars;
    if (needsSpool && spoolDir === undefined) {
      reject(
        'message_too_long',
        `the message is ${body.length} characters, above the configured limit of ${this.config.maxMessageChars} and spooling is unavailable`,
        { limit: this.config.maxMessageChars },
      );
    }
    if (target.sessionId === sender.id && !this.config.allowSelf) {
      reject('self_send_disabled', 'sending to your own Session is disabled (allowSelf: false); use mps_new to start a new Session instead');
    }
    if (crossWorkspace && !this.config.allowCrossWorkspace && input.crossWorkspaceAllowed !== true) {
      reject(
        'cross_workspace_disabled',
        `cross-workspace delivery is disabled (allowCrossWorkspace: false); "${target.sessionId}" works in ${target.cwd ?? '(unknown)'}`,
      );
    }
    if (input.kind !== undefined && kind === undefined) {
      reject(
        'invalid_kind',
        `unknown message kind "${String(input.kind)}"; expected one of ${KIND_VALUES.join(', ')}`,
        { kind: String(input.kind) },
      );
    }

    // Structured hand-offs: `payload` carries machine-readable facts (a commit
    // hash, an amount, a field table) and `attachments` names files the receiver
    // should read by path, so neither side has to paste long content into prose.
    let payload;
    let payloadBytes = 0;
    if (input.payload !== undefined && input.payload !== null) {
      if (typeof input.payload !== 'object' || Array.isArray(input.payload)) {
        reject('invalid_payload', 'payload must be a JSON object (not an array or a primitive)');
      }
      let serialized;
      try {
        serialized = JSON.stringify(input.payload);
      } catch {
        reject('invalid_payload', 'payload must be JSON-serializable');
      }
      payloadBytes = Buffer.byteLength(serialized ?? '', 'utf8');
      if (payloadBytes > this.config.maxPayloadChars) {
        reject(
          'payload_too_large',
          `the payload is ${payloadBytes} bytes, above the configured limit of ${this.config.maxPayloadChars}; attach large data as a file instead`,
          { limit: this.config.maxPayloadChars },
        );
      }
      payload = input.payload;
    }
    const attachments = normalizeAttachments(input.attachments, sender?.cwd, this.config.maxAttachments, reject);

    // The hop budget belongs to the conversation, not to either Session: sending
    // to a peer that never wrote to us starts a fresh thread at hop 1, so one
    // busy conversation can never exhaust another one's budget.
    const thread = this.ledger.next({
      senderId: sender.id,
      targetId: target.sessionId,
      replyTo: typeof input.replyTo === 'string' ? input.replyTo : undefined,
      threadId: typeof input.threadId === 'string' ? input.threadId : undefined,
      newThread: input.newThread === true,
      closing,
    });
    const budget = Math.max(
      this.config.maxHops,
      this.ledger.thread(thread.threadId)?.maxHops ?? 0,
      requestedMaxHops,
    );
    // The task rides along with the hop: a follow-up inherits the thread's task,
    // so a receiver never has to guess which requirement an answer belongs to.
    const task = this.#taskForDelivery(input.taskId ?? this.ledger.thread(thread.threadId)?.taskId);
    const taskId = task?.taskId;
    if (thread.hop > budget && input.force !== true && closing !== true) {
      reject(
        'hop_budget_exhausted',
        `thread ${thread.threadId} is at hop ${thread.hop}, above its budget of ${budget}; these Sessions look like they are bouncing. Send a conclusion, close the thread with closing: true, raise the budget with max_hops, or pass force: true to continue deliberately.`,
        { threadId: thread.threadId, hop: thread.hop, maxHops: budget },
      );
    }

    // One delivery shape only: the message enters the target's inbox and the
    // target reads it at its next turn. There is no second mode.
    const messageId = this.idFactory();
    const at = this.clock();
    const time = new Date(at).toISOString();
    const spooled = needsSpool ? await this.#spool(messageId, body) : undefined;
    if (needsSpool && spooled === undefined) {
      reject('message_too_long', `the message is ${body.length} characters and could not be spooled`, {
        limit: this.config.maxMessageChars,
      });
    }
    const preview = spooled === undefined
      ? body
      : `(long message: ${body.length} characters stored at ${spooled.path} — first 200 characters: ${body.slice(0, 200).replace(/\s+/g, ' ')}… — read that file before answering)`;
    const text = renderEnvelope({
      fromId: sender.id,
      fromTitle: sender.title,
      fromCwd: sender.cwd,
      hop: thread.hop,
      maxHops: budget,
      hopRemaining: Math.max(0, budget - thread.hop),
      messageId,
      replyTo: thread.replyTo,
      threadId: thread.threadId,
      taskId,
      taskTitle: task?.title,
      time,
      writeScopes: scopes,
      kind,
      closing,
      payload,
      attachments,
      bodyFile: spooled?.path,
      bodyBytes: spooled?.bytes,
      text: preview,
    });

    const timeZone = safeTimeZone();
    let injection = { injected: 'unknown', deliveredAtHead: false, headReason: 'unknown' };
    try {
      injection = await this.#admit({
        target,
        sender,
        text,
        messageId,
        thread,
        timeZone,
        signal: input.signal,
        resolvedAgent: input.resolvedAgent,
      });
    } catch (error) {
      // A coded refusal already says what happened and whether a retry is safe;
      // wrapping it in `delivery_failed` would bury that under one generic code.
      if (error instanceof BusError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      this.#reject('delivery_failed', `delivery to "${target.sessionId}" failed: ${detail}`, {
        threadId: thread.threadId,
        hop: thread.hop,
      });
    }

    this.ledger.record({
      threadId: thread.threadId,
      hop: thread.hop,
      messageId,
      fromId: sender.id,
      toId: target.sessionId,
      at,
      maxHops: budget,
      taskId,
      kind,
      closing,
      preview: body.slice(0, 120).replace(/\s+/g, ' '),
    });
    if (task !== undefined) {
      this.taskLedger.touch({
        taskId: task.taskId,
        from: sender.id,
        kind,
        messageId,
        threadId: thread.threadId,
        preview: body.slice(0, 120).replace(/\s+/g, ' '),
      });
    }
    // The archive is for people: who told whom what, kept 30 days. It runs
    // AFTER the receipt exists and swallows every error, so a full disk can
    // cost an archive line but never a delivery. See chief/message-archive.js.
    if (this.config.messages.enabled) {
      const archived = recordDelivery({
        messageId,
        at,
        sender,
        target,
        threadId: thread.threadId,
        taskId,
        kind,
        closing,
        hop: thread.hop,
        message: body,
        delivery: injection,
      });
      if (!archived.ok) this.#warnArchive(archived);
    }
    this.#scheduleSave();
    void this.#audit({
      event: 'deliver',
      messageId,
      threadId: thread.threadId,
      replyTo: thread.replyTo ?? null,
      from: sender.id,
      fromCwd: sender.cwd ?? null,
      to: target.sessionId,
      toCwd: target.cwd ?? null,
      kind: kind ?? null,
      task: taskId ?? null,
      closing,
      injected: injection.injected,
      hop: thread.hop,
      maxHops: budget,
      chars: body.length,
      presentation: 'notice',
      writeScopes: scopes,
      spooled: spooled !== undefined,
      payloadBytes,
      attachments: attachments.length,
      created: input.created === true,
      crossWorkspace,
      time,
    });

    return {
      delivered: true,
      sessionId: target.sessionId,
      title: target.title ?? null,
      cwd: target.cwd ?? null,
      messageId,
      threadId: thread.threadId,
      ...thread.replyTo === undefined ? {} : { replyTo: thread.replyTo },
      hop: thread.hop,
      hopBudget: budget,
      hopRemaining: Math.max(0, budget - thread.hop),
      kind: kind ?? null,
      closing,
      ...task === undefined ? {} : { task: { taskId: task.taskId, title: task.title, status: task.status } },
      injected: injection.injected,
      // 3.20.14: a source that could not be dropped after the batch landed is a
      // duplicate, and the receipt names it. The older meaning — "this delivery
      // was itself a duplicate" — still sets the same flag.
      duplicate: injection.injected === 'duplicate' || injection.duplicate === true,
      ...injection.duplicated === undefined ? {} : { duplicated: injection.duplicated },
      // 2.6.0: what the delivery did to a running target, and what it settled
      // for when it could not interrupt. `merged` names the messages whose text
      // was folded into this one, so a caller can tell it replaced something.
      interrupted: injection.interrupted === true,
      // 2.6.1: `interrupted` says what was done to the target; `deliveredAtHead`
      // says where the message actually landed. They differ whenever an
      // interrupt fell back, so a caller that asked for the head of the next
      // turn can tell a clean insert from a message that merely queued.
      deliveredAtHead: injection.deliveredAtHead === true,
      ...injection.deliveredAtHead === true ? {} : { deliveredAtHeadReason: String(injection.headReason ?? 'unknown') },
      ...injection.merged === undefined ? {} : { merged: injection.merged },
      // 2.8.2: an entry the inbox keeps would otherwise ride along on every
      // interrupt. `repeats` counts the ones this batch held back because an
      // earlier batch already carried them, so a caller can see that the target's
      // inbox still holds a notice that will read twice, rather than guessing.
      ...injection.repeats === undefined ? {} : { repeats: injection.repeats },
      ...injection.repeatedIds === undefined ? {} : { repeatedIds: injection.repeatedIds },
      // 2.9.3: the batch was full; this many queued messages stayed in the inbox
      // and will be delivered normally. Without it a caller reads "delivered" as
      // "everything landed now".
      ...injection.deferred === undefined ? {} : { deferred: injection.deferred },
      ...injection.degraded === undefined ? {} : { degraded: injection.degraded },
      ...injection.reason === undefined ? {} : { reason: injection.reason },
      ...injection.failed === undefined ? {} : { failed: injection.failed },
      ...injection.lost === undefined ? {} : { lost: injection.lost },
      // 3.20.2 (P2): the row's `running` is a roster snapshot that a finished turn
      // leaves stale. The Agent was already probed while delivering, so the receipt
      // reports that answer; a delivery that never reached the Agent keeps the
      // snapshot and says `targetRunningStale: true` instead of pretending.
      targetRunning: injection.liveBusy === undefined ? target.running === true : injection.liveBusy === true,
      ...injection.liveBusy === undefined ? { targetRunningStale: true } : {},
      // 3.7.0: how long this send waited for the target to finish on its own.
      // Always present, `0` when the wait window is off or was not needed, so a
      // caller can read "I asked to wait" and "it actually waited" apart.
      waitedMs: typeof input.waitedMs === 'number' ? input.waitedMs : 0,
      ...(input.waitSkipped === undefined ? {} : { waitSkipped: input.waitSkipped }),
      crossWorkspace,
      created: input.created === true,
      spooled: spooled !== undefined,
      note: deliverNote(target, {
        sameWorkspace: !crossWorkspace,
        scopes,
        kind,
        closing,
        injected: injection.injected,
      }),
    };
  }

  /**
   * Admit one delivery into the target, choosing the presentation its transcript
   * should use.
   *
   * The message goes to the live Agent with an `agent-message` source. That
   * source is what tells the Web UI the text was not typed by the person
   * sitting at this Session, so it renders as a left, full-width "task message
   * received" card instead of the right-aligned user bubble. DSH's own
   * schedule, tool-jobs, subagent, and Agent Teams plugins deliver
   * plugin-sourced messages through the same Agent API. A Host without that API
   * cannot be delivered to at all: the legacy prompt path is gone (1.2.6), so
   * {@link ChiefCore#admit} fails with `E_ADMIT_UNAVAILABLE` instead of quietly
   * posting a `role=user` message.
   *
   * @param {object} input - admission request.
   * @param {object} input.target - resolved target row.
   * @param {object} input.sender - `{id, title, cwd}` of the calling Session.
   * @param {string} input.text - rendered envelope.
   * @param {string} input.messageId - core message identity (also the retry key).
   * @param {object} input.thread - thread ledger context.
   * @param {string|undefined} input.timeZone - client time zone for the prompt path.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<{injected: string}>} how the target took the message.
   */
  async #admit(input) {
    // One presentation only. The old `bubble` path (an ordinary `user` prompt
    // through `sessionController.prompt()`) was removed in 1.2.6: a task message
    // must never look like the human typed it, and leaving the switch behind
    // meant a config edit could silently bring the bubble back.
    const result = await this.#admitAsNotice(input);
    if (result !== false) return result;
    const error = new Error(
      'this Host cannot take an agent-sourced message: it exposes no sessionController.resolveAgent/Agent.followup, and the legacy prompt path has been removed',
    );
    error.code = 'E_ADMIT_UNAVAILABLE';
    throw error;
  }

  /**
   * Admit one message through the Agent API with a non-user source.
   *
   * The `agent-message` + `form: 'relay'` pair is the vocabulary DSH declares
   * for "another agent addressed this Session": the Client renders a non-human
   * notification and names the sending Session. The core message id travels in
   * the durable source, so a retry after a transport failure can be recognised
   * in the target's own inbox or log instead of double-posting.
   *
   * @param {object} input - admission request; see {@link ChiefCore#admit}.
   * @returns {Promise<false|{injected: string}>} false when this Host cannot do agent-sourced delivery.
   */
  async #admitAsNotice(input) {
    const controller = this.sessionsApi;
    if (typeof controller.resolveAgent !== 'function') return false;
    input.signal?.throwIfAborted?.();
    // 3.7.0: a send that already resolved the Agent for its wait window hands it
    // down here, so "at most one resolveAgent" holds for the whole call.
    let agent = input.resolvedAgent;
    if (agent === undefined) {
      const resolved = await this.#hostAnswer(
        () => controller.resolveAgent(input.target.sessionId),
        'resolveAgent() for the target',
        input.target.sessionId,
      );
      if (resolved === null || typeof resolved !== 'object') return false;
      if ('error' in resolved && resolved.error !== undefined) throw resolved.error;
      agent = resolved.agent;
    }
    if (agent === undefined || agent === null || typeof agent.followup !== 'function') return false;
    if (this.#alreadyAdmitted(agent, input.messageId)) {
      return { injected: 'duplicate', deliveredAtHead: false, headReason: 'duplicate', liveBusy: agentIsRunning(agent, input.target) };
    }
    const source = {
      kind: NOTICE_SOURCE_KIND,
      form: 'relay',
      senderSessionId: input.sender.id,
      busMessageId: input.messageId,
      threadId: input.thread.threadId,
      hop: input.thread.hop,
    };
    // 1.7.0: the delivery body names the sender on its FIRST line. The source
    // object already carries `senderSessionId`, but the model only ever reads
    // content[0].text — so a receiver could not tell who wrote to it without
    // guessing from prose. Added here, once, so every delivery path (send,
    // report, hand-off) gets the same line and no tool can forget it.
    const senderId = typeof input.sender?.id === 'string' ? input.sender.id : '';
    const senderTitle = typeof input.sender?.title === 'string' ? input.sender.title.trim() : '';
    const threadId = typeof input.thread?.threadId === 'string' ? input.thread.threadId : '';
    // 3.13.0: the envelope's own first line already names the sender (and the
    // task, thread, message id and time), so the delivery layer only adds an
    // attribution line for bodies that do not carry one.
    const attribution = senderId === '' || /^【来自/u.test(input.text)
      ? ''
      : `【来自 ${senderTitle === '' ? senderId : `${senderTitle} · ${senderId}`}${threadId === '' ? '' : ` · thread ${threadId}`}】\n`;
    const message = createInboundMessage({ text: `${attribution}${input.text}`, source });
    // 2.6.0: a busy target is interrupted instead of queued behind. An idle one
    // is never touched by `cancel` — `cancel()` clears the whole inbox even when
    // the Agent is idle, so the status check is the guard, not an optimisation.
    const busy = agentIsRunning(agent, input.target);
    const running = this.config.sendInterrupt === true && busy;
    if (!running) {
      agent.followup(message);
      await this.#flushTarget(agent);
      // 2.6.1: say where the message landed, not just that it was delivered.
      // An idle target reads this at the start of its next turn with nothing in
      // front of it, so it is at the head. A target that is running with
      // interrupts switched off finishes that turn first, so the message is
      // queued behind it — delivered, but not at the head, and the receipt
      // names the reason instead of leaving the caller to guess.
      return busy
        ? { injected: 'followup', interrupted: false, deliveredAtHead: false, headReason: 'interrupts-off', liveBusy: true }
        : { injected: 'followup', interrupted: false, deliveredAtHead: true, liveBusy: false };
    }
    return { ...(await this.#interruptInsert({ agent, message, input })), liveBusy: true };
  }

  /**
   * Interrupt the target's running turn, then put this message at the head of
   * the next one (2.6.0).
   *
   * The order is fixed and none of it may be skipped:
   *
   *   1. snapshot which of this sender's own unread notices this batch replaces,
   *   2. `cancel({kind:'hook'}, {keepInbox:true})`,
   *   3. wait for the Agent to actually settle,
   *   4. remove the not-yet-claimed entries this batch supersedes,
   *   5. `followup()` the merged batch (the new body, plus the originals it
   *      replaced so no instruction disappears),
   *   6. wake the driver if the Agent did not pick the turn up by itself.
   *
   * Failure handling is per phase, never "degrade to queue" as a blanket:
   * before the cancel a plain queue is still a correct delivery; after the
   * cancel the only correct move is to restore and redeliver, because the
   * target's inbox was already touched. Losing it entirely is the one outcome
   * that must be reported to the caller (`failed: 'lost'`).
   *
   * @param {object} input - `{agent, message, input}` for one delivery.
   * @returns {Promise<object>} the admission result carried into the receipt.
   */
  async #interruptInsert({ agent, message, input }) {
    const targetId = input.target.sessionId;
    const senderId = typeof input.sender?.id === 'string' ? input.sender.id : '';
    // Phase 1: snapshot. A failure here leaves nothing touched, so a plain queue
    // is a correct delivery rather than a degradation the caller must care about
    // beyond the label.
    let pending;
    try {
      pending = this.#supersededNotices(agent, senderId, input.messageId);
    } catch (error) {
      agent.followup(message);
      await this.#flushTarget(agent);
      return { injected: 'followup', interrupted: false, deliveredAtHead: false, headReason: 'pre-cancel', degraded: 'pre-cancel' };
    }
    const blocked = this.#interruptGate(targetId, senderId);
    if (blocked !== undefined) {
      agent.followup(message);
      await this.#flushTarget(agent);
      return { injected: 'followup', interrupted: false, deliveredAtHead: false, headReason: blocked, degraded: blocked };
    }
    // 3.20.14: at a turn boundary an abort has no step to stop and the teardown
    // is already running, so the interrupt costs a turn and buys nothing — and
    // this is exactly the instant where the followup can be spliced away. The
    // gate is deliberately narrow: a running turn that has finished no step,
    // and no claimed entry a batch would have to make whole.
    if (this.#atTurnBoundary(agent, pending) === true) {
      agent.followup(message);
      this.interruptStats.boundarySkipped += 1;
      await this.#flushTarget(agent);
      return { injected: 'followup', interrupted: false, deliveredAtHead: false, headReason: 'turn-boundary' };
    }
    // Phase 2: cancel. `keepInbox` is mandatory: without it the target's whole
    // inbox is cleared, including messages from other Sessions that are none of
    // this delivery's business. The cause is an object literal so the kernel
    // copies exactly `{kind, reason}` and nothing invented.
    // The clock reading the settle measurement needs: "how long after the
    // cancel did the idle bar resolve" is only answerable from this point.
    const cancelAt = this.clock();
    try {
      agent.cancel({ ...INTERRUPT_CAUSE }, { keepInbox: true });
    } catch (error) {
      agent.followup(message);
      await this.#flushTarget(agent);
      return { injected: 'followup', interrupted: false, deliveredAtHead: false, headReason: 'pre-cancel', degraded: 'pre-cancel' };
    }
    this.#recordInterrupt(targetId, senderId);
    this.interruptStats.turns += 1;
    const merged = [];
    let carried = [];
    /** Entries this batch did not carry because it hit `sendBatchLimit` (2.9.3). */
    let deferred = 0;
    /** Ids of entries this batch held back: an earlier interrupt already carried them. */
    const repeated = [];
    /** Ids whose source could not be removed after delivery: they will read twice. */
    const duplicates = [];
    try {
      // Phase 3: the abort is asynchronous (the kernel reports 0–12 ms to return
      // and ~100 ms to settle), so the inbox must not be edited until it is idle.
      await this.#whenIdle(agent);
      // Phase 4: drop only what this batch replaces. A claimed entry may be
      // half-read by the aborted turn; removing it would make it vanish, so it
      // stays in the inbox and its text is carried into the batch instead.
      //
      // `remove()` returning anything but `true` means "not removed": the entry
      // is still in the inbox where this delivery can no longer read it. Carry
      // its text anyway — a reader that sees a sentence twice is a nuisance, a
      // reader that never sees it is a lost message, and losing one is not a
      // trade this code is allowed to make.
      // How much one batch may carry (2.9.3). Entries past the limit are left in
      // the inbox and delivered normally: `remove()` is only called while there is
      // budget, so nothing removed is ever left uncarried — a removed entry is gone
      // from the inbox and would be lost.
      this.#noteIdleSettle(agent, cancelAt);
      // 3.20.14: decide first, hand the batch over second, delete the sources
      // last. The order is the fix: while a delivery is in flight the message
      // must exist in at least one place, so nothing is removed before the
      // followup that carries it has been accepted. Before this, `remove()`
      // ran first and a turn boundary could splice the followup away, leaving
      // only a splice record — the incident behind t-152d60a1a1cd.
      const limit = this.config.sendBatchLimit;
      for (const entry of pending.unclaimed) {
        if (merged.length >= limit) {
          deferred += 1;
          continue;
        }
        merged.push(entry);
      }
      // Phase 5: one followup, so the target reads one instruction set rather
      // than the old message and then its replacement. Claimed entries stay in
      // the inbox but their text rides along: the aborted turn may have read
      // only half of them, so the batch is what makes them whole.
      //
      // An entry that has already ridden along in an earlier batch is left out:
      // it is still waiting in the inbox (that is why it is here again), so its
      // text is not lost, and folding it in a second time would put the same
      // paragraph in the conversation once per interrupt. The memory is per
      // target and bounded, and the receipt says how many were held back.
      const candidate = [...merged, ...pending.claimed];
      carried = [];
      for (const entry of candidate) {
        const entryId = typeof entry?.id === 'string' ? entry.id : '';
        if (entryId !== '' && this.#carriedTimes(targetId, entryId) > 0) {
          repeated.push(entryId);
          this.#noteCarried(targetId, [entry]);
          continue;
        }
        // Budget applies to what rides along: a kept or claimed entry is still in
        // the inbox, so leaving it out costs a delivery, not the message.
        if (carried.length >= limit) {
          deferred += 1;
          continue;
        }
        carried.push(entry);
      }
      if (carried.length > 0) this.#noteCarried(targetId, carried);
      agent.followup(this.#mergeBatch(message, carried));
      // The batch is accepted, so the sources can go. A removal that does not
      // return true means the new turn already took the entry: its text is then
      // read twice. Duplication is allowed (2.8.1), disappearance is not — and
      // it is reported rather than silent, so "why did this appear twice" is
      // answerable from the receipt.
      for (const entry of merged) {
        const removed = typeof agent.inbox?.remove === 'function' ? agent.inbox.remove(entry.id) : false;
        if (removed !== true && duplicates.length < 20) duplicates.push(entryIdOf(entry));
      }
      // Phase 6: an interrupted Agent does not restart its own driver, so the
      // new turn has to be woken explicitly when the followup did not do it.
      if (!agentIsRunning(agent, { running: false }) && typeof agent.wakeDriver === 'function') agent.wakeDriver();
    } catch (error) {
      // Nothing was removed yet (that is the point of the order), so every
      // entry this batch would have carried is still in the inbox. Put the new
      // message there too, so a failed followup cannot be the one place that
      // loses it.
      let queued = false;
      try {
        if (typeof agent.inbox?.prepend === 'function') {
          agent.inbox.prepend('next-turn', message);
          queued = true;
        }
      } catch {
        queued = false;
      }
      await this.#flushTarget(agent);
      const reason = error instanceof Error ? error.message : String(error);
      if (!queued) {
        const lost = [message?.id, ...merged.map((entry) => entry.busMessageId)].filter((id) => typeof id === 'string' && id !== '');
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-core: interrupt to "${targetId}" lost ${lost.length} message(s): ${lost.join(', ')}`);
        }
        return { injected: 'lost', interrupted: true, deliveredAtHead: false, headReason: 'lost', failed: 'lost', lost, reason };
      }
      return { injected: 'followup', interrupted: true, deliveredAtHead: false, headReason: 'followup-failed', degraded: 'followup-failed-queued', reason };
    }
    await this.#flushTarget(agent);
    return {
      injected: 'followup',
      interrupted: true,
      deliveredAtHead: true,
      ...carried.length === 0 ? {} : { merged: carried.map((entry) => entry.busMessageId).filter((id) => typeof id === 'string' && id !== '') },
      // `repeats` counts the texts held back because an earlier batch already
      // carried them; `repeatedIds` names up to twenty of them. A non-zero value
      // means the target's inbox still holds a notice that will read twice once
      // it drains — visible in the receipt instead of silent.
      ...repeated.length === 0 ? {} : { repeats: repeated.length, repeatedIds: repeated.slice(0, 20) },
      // `deferred` counts entries this batch did not carry because the batch was
      // full. They are still in the inbox and will be delivered normally — said
      // out loud so a caller does not read "delivered" as "all of it landed now".
      ...deferred === 0 ? {} : { deferred },
      // 3.20.14: these were carried and could not be dropped from the inbox, so
      // the target will read them twice. Named, not counted, so the receipt
      // answers "which one" without a ledger dive.
      ...duplicates.length === 0 ? {} : { duplicate: true, duplicated: duplicates },
    };
  }

  /**
   * The unread notices this delivery replaces.
   *
   * Only notices this same sender posted to this target count: another
   * Session's message is not this delivery's to drop. Claimed entries are
   * reported separately because their text must survive (they may be half-read).
   * @param {object} agent - live target Agent.
   * @param {string} senderId - sender's Session id.
   * @param {string} ownMessageId - the message being delivered now.
   * @returns {{unclaimed: object[], claimed: object[]}} inbox entries by state.
   */
  #supersededNotices(agent, senderId, ownMessageId) {
    const unclaimed = [];
    const claimed = [];
    const inbox = agent?.inbox;
    if (inbox === null || typeof inbox !== 'object') return { unclaimed, claimed };
    for (const bucket of ['nextTurn', 'nextStep']) {
      const entries = Array.isArray(inbox[bucket]) ? inbox[bucket] : [];
      for (const entry of entries) {
        const source = entry?.source;
        if (source === null || typeof source !== 'object' || Array.isArray(source)) continue;
        if (source.kind !== NOTICE_SOURCE_KIND) continue;
        if (source.senderSessionId !== senderId) continue;
        const busMessageId = typeof source.busMessageId === 'string' ? source.busMessageId : '';
        if (busMessageId === '' || busMessageId === ownMessageId) continue;
        if (typeof entry.id !== 'string' || entry.id === '') continue;
        const record = { id: entry.id, busMessageId, message: entry };
        if (this.claimedMessages.has(busMessageId)) claimed.push(record);
        else unclaimed.push(record);
      }
    }
    return { unclaimed, claimed };
  }

  /**
   * One body that carries the new message and everything it replaced.
   *
   * Superseding a queued instruction must not silently delete it: the removed
   * entries are appended under a marked section so the target still sees every
   * instruction, in one delivery, with the newest one first.
   * @param {object} message - the new inbound message.
   * @param {object[]} replaced - inbox entries this batch replaced.
   * @returns {object} the inbound message to admit.
   */
  #mergeBatch(message, replaced) {
    if (replaced.length === 0) return message;
    const body = messageBody(message);
    // One entry, one section (3.20.14): a batch can hold the same text twice when
    // a source could not be dropped, and printing it twice would make the target
    // read one instruction as two.
    const seen = new Set();
    const sections = [];
    for (const entry of replaced) {
      const id = entryIdOf(entry);
      if (seen.has(id)) continue;
      seen.add(id);
      sections.push(`[${id}]\n${messageBody(entry.message)}`);
    }
    return {
      ...message,
      content: [{ type: 'text', text: `${body}\n\n—— 以下消息已被本条取代，原文保留 ——\n\n${sections.join('\n\n')}` }],
    };
  }

  /**
   * Put one question to the Host and refuse to wait for it forever (3.6.2).
   *
   * `resolveAgent()` has no deadline of its own, so a Host that stops answering
   * turns one send into a tool call that never returns. This bounds it and, when
   * the deadline wins, throws `E_TARGET_UNREACHABLE` — a code that means "the
   * target was not modified; retrying is safe but costs one more hop", which is
   * true here because both callers ask for the Agent *before* they write
   * anything to it (3.6.3: "nothing was sent" overclaimed — the hop was already
   * recorded, so the sentence says what the caller can actually act on).
   * @param {() => Promise<unknown>|unknown} work - the question.
   * @param {string} what - what was asked, quoted in the refusal.
   * @param {string} sessionId - the Session the question was about.
   * @returns {Promise<unknown>} the Host's answer.
   */
  async #hostAnswer(work, what, sessionId) {
    const outcome = await settleWithin(work, this.config.hostCallTimeoutMs);
    if (outcome.state === 'answer') return outcome.value;
    if (outcome.state === 'error') throw outcome.error;
    this.#reject(
      'E_TARGET_UNREACHABLE',
      `the Host did not answer ${what} within ${this.config.hostCallTimeoutMs} ms; `
      + 'the target was not modified; retrying is safe but costs one more hop',
      { target: sessionId, waitedMs: this.config.hostCallTimeoutMs },
    );
  }

  /**
   * Whether the target is running a turn that has not finished a single step.
   *
   * Read from the Session's own event log, not from a status flag: the flag says
   * "running", which is true both for a turn doing work and for one that has
   * just started and not yet produced anything. Only the second is a boundary.
   * No events at all means "cannot tell", which is not a boundary.
   * @param {object} agent - live target Agent.
   * @param {{claimed: object[]}} pending - snapshot from {@link #supersededNotices}.
   * @returns {boolean} true when an interrupt would abort a turn that has done nothing.
   */
  #atTurnBoundary(agent, pending) {
    if (Array.isArray(pending?.claimed) && pending.claimed.length > 0) return false;
    const events = agent?.session?.snapshotEvents?.();
    if (!Array.isArray(events) || events.length === 0) return false;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const type = events[index]?.type;
      if (typeof type !== 'string') continue;
      // Work has already happened in this turn: interrupting it is meaningful.
      if (type === 'step/end') return false;
      if (type === 'turn/start') return true;
      if (type === 'turn/end') return false;
    }
    return false;
  }

  /**
   * Measure how early the idle bar resolves relative to the turn it waits for.
   *
   * The numbers behind 3.20.14: `whenIdle()` reports idle while the turn is still
   * tearing down, so anything that deletes from the inbox right after it races
   * the teardown. Kept as data (and one warning when `MPS_INTERRUPT_TRACE` is
   * set) rather than as a comment, because the gap is a property of the Host,
   * not of this file.
   * @param {object} agent - live target Agent.
   * @param {number} cancelAt - clock reading taken just before `cancel()`.
   * @returns {void}
   */
  #noteIdleSettle(agent, cancelAt) {
    const settledAt = this.clock();
    const events = agent?.session?.snapshotEvents?.();
    let lastTurnEndAgoMs = null;
    if (Array.isArray(events)) {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type !== 'turn/end') continue;
        if (typeof event.time === 'number') lastTurnEndAgoMs = Math.max(0, settledAt - event.time);
        break;
      }
    }
    this.lastIdleSettle = {
      settledMs: Math.max(0, settledAt - cancelAt),
      lastTurnEndAgoMs,
      sampledAt: new Date(settledAt).toISOString(),
    };
    if (process.env.MPS_INTERRUPT_TRACE === '1' && typeof this.logger.warn === 'function') {
      const gap = lastTurnEndAgoMs === null ? 'not in view' : `${lastTurnEndAgoMs} ms before it`;
      this.logger.warn(`session-core: whenIdle settled ${this.lastIdleSettle.settledMs} ms after cancel; `
        + `the last turn/end was ${gap}`);
    }
  }

  /**
   * Wait for a cancelled Agent to settle before touching its inbox.
   *
   * `whenIdle()` returns in 0 ms when the Agent is already idle, so this is a
   * cheap barrier, not a poll. A Host double without the method still needs one
   * microtask turn so a synchronous `cancel()` cannot interleave with the inbox
   * edits.
   * @param {object} agent - live target Agent.
   * @returns {Promise<void>} resolves once the Agent is idle or the wait times out.
   *   "Idle" is the Host's word and it arrives early: on 2026-12-04 the bar
   *   resolved 19 ms before the turn it was waiting on logged `turn/end`, which
   *   is why 3.20.14 moved the inbox edits behind the followup instead of
   *   trusting this barrier to mean "the turn is over".
   */
  async #whenIdle(agent) {
    if (typeof agent.whenIdle !== 'function') {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      return;
    }
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 5000); });
    try {
      await Promise.race([Promise.resolve(agent.whenIdle()), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * How many interrupt batches have already carried one entry to one target.
   * @param {string} targetId - target Session id.
   * @param {string} entryId - the inbox entry's id.
   * @returns {number} 0 when this entry has never ridden along.
   */
  #carriedTimes(targetId, entryId) {
    return this.carriedNotices.get(targetId)?.get(entryId) ?? 0;
  }

  /**
   * Record that these entries rode along in a batch (again, for repeats).
   *
   * The count is what makes "this is the third interrupt that would have carried
   * it" sayable. Bounded twice: per target by {@link MAX_CARRIED_NOTICES} entries
   * and by the number of targets remembered, both FIFO, so neither can grow with
   * uptime.
   * @param {string} targetId - target Session id.
   * @param {object[]} entries - inbox entries folded into the batch.
   * @returns {void}
   */
  #noteCarried(targetId, entries) {
    let seen = this.carriedNotices.get(targetId);
    if (seen === undefined) {
      if (this.carriedNotices.size >= MAX_CARRIED_NOTICES) {
        const oldestTarget = this.carriedNotices.keys().next();
        if (!oldestTarget.done) this.carriedNotices.delete(oldestTarget.value);
      }
      seen = new Map();
      this.carriedNotices.set(targetId, seen);
    }
    for (const entry of entries) {
      const entryId = typeof entry?.id === 'string' ? entry.id : '';
      if (entryId === '') continue;
      const times = (seen.get(entryId) ?? 0) + 1;
      // An entry that is retried keeps its original position: the map is a FIFO
      // of first carry, so a notice the inbox never releases cannot keep itself
      // alive at the expense of every newer one.
      seen.set(entryId, times);
      while (seen.size > MAX_CARRIED_NOTICES) {
        const oldest = seen.keys().next();
        if (oldest.done) break;
        seen.delete(oldest.value);
      }
    }
  }

  /**
   * Which breaker, if any, stops this delivery from interrupting.
   * @param {string} targetId - target Session id.
   * @param {string} senderId - sender Session id.
   * @returns {'cooldown'|'ping-pong'|undefined} the breaker that fired, if any.
   */
  #interruptGate(targetId, senderId) {
    const now = this.clock();
    const slot = this.interrupts.get(targetId);
    if (slot !== undefined) {
      if (now - slot.last < this.config.sendCooldownSeconds * 1000) return 'cooldown';
      const recent = slot.at.filter((at) => now - at < INTERRUPT_WINDOW_MS);
      if (recent.length >= this.config.sendInterruptsPerMinute) return 'cooldown';
    }
    const key = pairKey(senderId, targetId);
    const pair = (this.interruptPairs.get(key) ?? []).filter((at) => now - at < INTERRUPT_WINDOW_MS);
    if (pair.length >= this.config.sendPingPongPerMinute) return 'ping-pong';
    return undefined;
  }

  /**
   * Remember one interrupt for both breakers.
   * @param {string} targetId - target Session id.
   * @param {string} senderId - sender Session id.
   * @returns {void}
   */
  #recordInterrupt(targetId, senderId) {
    const now = this.clock();
    const slot = this.interrupts.get(targetId) ?? { at: [], last: 0 };
    slot.at = [...slot.at.filter((at) => now - at < INTERRUPT_WINDOW_MS), now];
    slot.last = now;
    this.interrupts.set(targetId, slot);
    const key = pairKey(senderId, targetId);
    this.interruptPairs.set(key, [...(this.interruptPairs.get(key) ?? []).filter((at) => now - at < INTERRUPT_WINDOW_MS), now]);
  }

  /**
   * Whether this exact core message already sits in the target's inbox or log.
   * @param {object} agent - live target Agent.
   * @param {string} messageId - core message id.
   * @returns {boolean} true when the delivery already landed.
   */
  #alreadyAdmitted(agent, messageId) {
    const matches = (message) => {
      const source = message?.source;
      return source !== null && typeof source === 'object' && !Array.isArray(source) && source.busMessageId === messageId;
    };
    const inbox = agent.inbox;
    if (inbox !== null && typeof inbox === 'object') {
      if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.some(matches)) return true;
      if (Array.isArray(inbox.nextStep) && inbox.nextStep.some(matches)) return true;
    }
    const session = agent.session;
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined;
    if (!Array.isArray(events)) return false;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'user/message' && matches(event.data)) return true;
    }
    return false;
  }

  /**
   * Persist the target Session's buffered events, the inbox splice included.
   *
   * Durability is best-effort: the message is already admitted to the live
   * Agent, so failing the delivery after this point would report a failure the
   * target cannot undo and leave the caller retrying a message that already
   * landed. A failed flush is logged, not thrown.
   * @param {object} agent - live target Agent.
   * @returns {Promise<void>} resolves after the flush attempt.
   */
  async #flushTarget(agent) {
    const store = this.sessionStore;
    if (store === undefined || typeof store.flush !== 'function' || agent.session === undefined) return;
    const outcome = await settleWithin(() => store.flush(agent.session), this.config.hostCallTimeoutMs);
    if (outcome.state === 'answer') return;
    const detail = outcome.state === 'error'
      ? (outcome.error instanceof Error ? outcome.error.message : String(outcome.error))
      : `no answer within ${this.config.hostCallTimeoutMs} ms`;
    if (typeof this.logger.warn === 'function') {
      this.logger.warn(`session-core: delivered to "${agent.id}" but the Session flush failed: ${detail}`);
    }
  }

  /**
   * Report one archive failure, at most once a minute.
   *
   * The archive sits on the delivery path's tail, so the realistic failure —
   * a full disk — repeats on every message. One warning a minute says "still
   * broken" without drowning the host log.
   *
   * @param {{code?:string}} failure - what `recordDelivery` returned.
   * @returns {void}
   */
  #warnArchive(failure) {
    this.#archiveWarn ??= throttleWarnings(this.logger);
    this.#archiveWarn(`session-core: delivery archive is not being written (${String(failure?.code ?? 'unknown')})`);
  }

  /**
   * Audit one refusal, then throw it as a coded error.
   * @param {string} code - stable reason code.
   * @param {string} message - human-readable explanation.
   * @param {object} context - facts recorded in the audit record.
   * @returns {never} always throws.
   */
  #reject(code, message, context) {
    void this.#audit({ event: 'reject', code, ...context, time: new Date(this.clock()).toISOString() });
    throw new BusError(code, message, context);
  }

  /**
   * Resolve the live Session object for an id, resuming its Agent when cold.
   * @param {string} sessionId - Session id.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<object|undefined>} the live Session, or `undefined`.
   */
  async #liveSession(sessionId, signal) {
    const attached = this.sessionStore?.get?.(sessionId);
    if (attached !== undefined) return attached;
    if (typeof this.sessionsApi.resolveAgent !== 'function') return undefined;
    const found = await this.#hostAnswer(
      () => this.sessionsApi.resolveAgent(sessionId),
      'resolveAgent() to resume the target',
      sessionId,
    );
    if (found === undefined || found === null) return undefined;
    if (typeof found !== 'object') return undefined;
    if ('error' in found) throw found.error;
    // `resolveAgent` answers with a live Agent, or with `{agent}` for one it resumed.
    return found.session ?? found.agent?.session;
  }

  /**
   * Resolve a `since` reference for incremental reads.
   * @param {string|number|undefined} since - core message id, ISO timestamp, or epoch ms.
   * @returns {number|undefined} epoch milliseconds, or `undefined` for a full read.
   */
  #resolveSince(since) {
    if (since === undefined || since === null) return undefined;
    if (typeof since === 'number' && Number.isFinite(since)) return since;
    if (typeof since !== 'string' || since.trim() === '') return undefined;
    const text = since.trim();
    // A message id is the most precise reference the model has: it is what the
    // envelope printed, and the ledger already knows when it was sent.
    const known = this.ledger.message(text);
    if (known !== undefined) return known.at;
    const parsed = Date.parse(text);
    if (Number.isNaN(parsed)) {
      throw new BusError('invalid_since', `"${text}" is neither a known core message id nor a date the Host can parse`);
    }
    return parsed;
  }

  /**
   * The Harness home this core was created in.
   *
   * Captured once at construction rather than read per call: a debounced write
   * scheduled here must land in the home that owned it, never in whatever home
   * the process points at by the time the timer fires.
   * @returns {string|undefined} absolute home path, or undefined when unset.
   */
  #home() {
    return this.home;
  }

  /** Directory that spooled long bodies are written to. */
  #spoolDir() {
    const home = this.#home();
    return home === undefined ? undefined : join(home, 'session-core', 'spool');
  }

  /**
   * Write an over-limit body to disk and describe it for the envelope.
   * @param {string} messageId - message id, used as the file name.
   * @param {string} body - the full body.
   * @returns {Promise<{path: string, bytes: number}|undefined>} the spool descriptor.
   */
  async #spool(messageId, body) {
    const dir = this.#spoolDir();
    if (dir === undefined) return undefined;
    try {
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${messageId}.md`);
      await writeFile(path, body, 'utf8');
      return { path, bytes: Buffer.byteLength(body, 'utf8') };
    } catch (error) {
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: could not spool a long message: ${String(error)}`);
      }
      return undefined;
    }
  }

  /**
   * Load the persisted ledger, and record whether that actually worked.
   *
   * A missing file is a normal first run. Anything else — empty, unparsable,
   * unreadable — is a damaged record: the bytes are copied aside, the reason is
   * remembered in `stateHealth`, and `#saveState` refuses to overwrite it. The
   * 2026-11-29 03:46 incident is exactly this path taken the other way: a failed
   * read followed by a debounced write of the empty in-memory snapshot.
   */
  #loadState() {
    const home = this.#home();
    if (home === undefined) {
      this.stateHealth = { loaded: false, reason: 'no-home', weight: 0, at: this.clock() };
      return;
    }
    const { file } = statePaths(home);
    const snapshot = readStateSync(file);
    if (!snapshot.ok) {
      const damaged = snapshot.reason !== 'missing';
      const quarantined = damaged ? quarantineStateSync(file) : undefined;
      this.stateHealth = { loaded: false, reason: snapshot.reason, weight: 0, at: this.clock() };
      if (damaged) {
        this.#warn(
          `session-core: state.json could not be read (${snapshot.reason}, ${snapshot.bytes} byte(s)) — refusing to overwrite it; continuing with empty in-memory ledgers`
          + (quarantined === undefined ? '' : `; a copy was kept at ${quarantined}`),
        );
      }
      return;
    }
    const data = snapshot.data;
    try {
      this.ledger.restore(data?.ledger);
      this.leaseLedger.restore(data?.leases);
      this.roleRegistry.restore(data?.roles);
      this.taskLedger.restore(data?.tasks);
      this.attentionLedger.restore(data?.attentions);
      this.stateHealth = { loaded: true, reason: 'ok', weight: stateWeight(data), at: this.clock() };
    } catch (error) {
      // The JSON parsed but a block refused to restore: keep the file, keep the
      // reason, and let #saveState refuse to overwrite it.
      this.stateHealth = { loaded: false, reason: 'restore', weight: 0, at: this.clock() };
      this.#warn(`session-core: state.json parsed but could not be restored (${String(error)}) — refusing to overwrite it`);
    }
  }

  /**
   * Does the file on disk already hold exactly these bytes?
   *
   * Used by 3.20.9 to skip a roster save whose content would not change. A
   * read failure answers `false`: not knowing what is there is never a licence
   * to assume it matches, and the caller then writes as it always did.
 *
 * The read that fed the merge is an EARLIER snapshot on purpose: this
 * comparison answers "does the file already hold what I am about to write",
 * so it has to look at the bytes there right now. That is why it reads a
 * second time instead of reusing the earlier text.
   *
   * @param {string} file - absolute path to the roster file.
   * @param {string} expected - the serialised table this save would write.
   * @returns {boolean} true only when the file's bytes equal `expected`.
   */
  #diskHoldsBytes(file, expected) {
    try {
      return readFileSync(file, 'utf8') === expected;
    } catch {
      return false;
    }
  }

  /** Persist the ledger after a short delay, so a burst of sends writes once. */
  #scheduleSave() {
    // Every write funnels through here, which makes it the one and only place
    // the boot sweep can start from: the first write after boot sweeps, the
    // rest do nothing. Both kinds of record share this flag on purpose.
    this.sweeper?.noteWrite();
    if (!this.persist || this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.#saveState();
      void this.#saveRoster();
    }, 500);
    if (typeof this.saveTimer?.unref === 'function') this.saveTimer.unref();
  }

  /**
   * Run one disk write behind every write this core already queued.
   *
   * Two saves really can overlap — a debounced burst plus an explicit
   * `persistNow()` — and a single shared `<file>.tmp` name made the loser's
   * rename fail with ENOENT, because the winner had already moved that temp
   * file into place. Each write now uses its own temp name, and this chain
   * keeps the renames ordered so the newest snapshot is the one that lands.
   *
   * 3.9.2 note — on today's implementation this gate is **not observable**:
   * `writeStateAtomic()` in `state-store.js` only calls `*Sync` functions
   * (`mkdirSync`/`writeFileSync`/`renameSync`) and never yields, so two saves
   * inside one process can never be in flight at the same time. The lost-update
   * bug 3.9.2 fixed came from *two Host processes* sharing one DSH_HOME, and
   * 3.9.2's real fix is the merge-before-write in `#saveRoster`. This chain is
   * kept deliberately: the moment a write becomes asynchronous (a `fs.promises`
   * port, a network store), it becomes the first gate again — do not delete it
   * on the grounds that no test can make it fail.
   * @param {() => Promise<void>} task - the write to run.
   * @returns {Promise<void>} resolves when this write finished (never rejects).
   */
  #queuedWrite(task) {
    const run = this.writeChain.then(task, task).catch((error) => {
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: could not persist a ledger file: ${String(error)}`);
      }
    });
    this.writeChain = run;
    return run;
  }

  /**
   * Write the ledger: rotated first, guarded, then atomic.
   *
   * Three rules, in order (see `state-store.js` for why each exists):
   *   1. an unreadable file is never overwritten;
   *   2. the previous file is copied to `state.json.<stamp>.bak` first;
   *   3. a snapshot with fewer records than the file already holds is refused,
   *      because a second Host process that loaded earlier would otherwise
   *      silently destroy the newer records.
   *
   * A failure never affects a delivery.
   */
  async #saveState() {
    if (!this.persist) return false;
    const home = this.#home();
    if (home === undefined) return false;
    let saved = false;
    await this.#queuedWrite(async () => {
      try {
        const { dir, file } = statePaths(home);
        const disk = readStateSync(file);
        // Rule 1 — a failed read is evidence, not licence.
        if (!disk.ok && disk.reason !== 'missing') {
          this.stateHealth = { loaded: false, reason: disk.reason, weight: this.stateHealth.weight, at: this.clock() };
          this.#warn(`session-core: refusing to overwrite state.json (${disk.reason}, ${disk.bytes} byte(s)) — the file on disk could not be read`);
          return;
        }
        const payload = {          version: 3,
          ledger: this.ledger.toJSON(),
          leases: this.leaseLedger.toJSON(),
          roles: this.roleRegistry.toJSON(),
          tasks: this.taskLedger.toJSON(),
          attentions: this.attentionLedger.toJSON(),
        };
        // Rule 3 — never shrink the record set. A file holding more records than
        // this process knows means another Host advanced it. Skipping the save
        // satisfies the letter of the rule and breaks its purpose: the process
        // then never persists again (observed: "holds 63 record(s) but this
        // process only knows 62 — skipping this save" every sweep for hours, so a
        // task moved to `pending` never landed). Merge the two snapshots instead —
        // memory wins on conflicts unless the disk copy is provably newer, and
        // disk-only records are carried over only when this save would shrink.
        let snapshot = payload;
        if (disk.ok) {
          const diskWeight = stateWeight(disk.data);
          const memoryWeight = stateWeight(payload);
          if (process.env.MERU_STATE_ALLOW_SHRINK !== '1') {
            const merged = memoryWeight < diskWeight
              ? mergeStateSnapshots(payload, disk.data)
              : mergeStateSnapshots(payload, disk.data, { carryDiskOnly: false });
            const mergedWeight = stateWeight(merged);
            if (mergedWeight < diskWeight) {
              this.#warnThrottled(
                'state-shrink',
                `session-core: state.json holds ${diskWeight} record(s) but this process only knows ${memoryWeight} and a merge reached only ${mergedWeight} — skipping this save so the file is not shrunk (set MERU_STATE_ALLOW_SHRINK=1 to force)`,
              );
              return;
            }
            snapshot = merged;
            if (memoryWeight < diskWeight) {
              this.#warnThrottled(
                'state-merge',
                `session-core: merged ${mergedWeight - memoryWeight} record(s) from state.json before saving (this process knew ${memoryWeight}, the file held ${diskWeight})`,
                { level: 'info' },
              );
            }
          }
          // Rule 2 — keep the previous file before replacing it.
          rotateStateSync(file, { keep: this.stateBackups });
        }
        await writeStateAtomic({ dir, file, payload: snapshot, seq: ++this.writeSeq });
        this.stateHealth = { loaded: true, reason: 'ok', weight: stateWeight(snapshot), at: this.clock() };
        saved = true;
      } catch (error) {
        this.#warn(`session-core: could not persist the thread ledger: ${String(error)}`);
      }
    });
    return saved;
  }

  /** One warning line, without assuming a particular logger shape. */
  #warn(message) {
    if (typeof this.logger?.warn === 'function') this.logger.warn(message);
  }

  /**
   * Say the same thing at most once per window, per kind.
   *
   * The sweeper and the debounced save both run on a timer, so a condition that
   * persists (a merged snapshot, a refused save) would otherwise print the same
   * line every minute for hours — the persisted-state warning did exactly that
   * and buried everything else in the log.
   *
   * @param {string} kind - throttle key.
   * @param {string} message - line to print.
   * @param {object} [options] - `level` (`warn` | `info`), `minutes` window.
   * @returns {boolean} whether the line was actually printed.
   */
  #warnThrottled(kind, message, { level = 'warn', minutes = 15 } = {}) {
    const now = Date.now();
    const window = minutes * 60_000;
    const last = this.warnThrottle.get(kind) ?? 0;
    if (now - last < window) return false;
    this.warnThrottle.set(kind, now);
    const sink = level === 'info' ? this.logger?.info : this.logger?.warn;
    if (typeof sink === 'function') {
      sink.call(this.logger, message);
    } else if (typeof this.logger?.warn === 'function') {
      this.logger.warn(message);
    }
    return true;
  }

  /**
   * Is the roster write trace switched on?
   *
   * The switch is a marker file rather than a config key on purpose: a config key
   * is read once at load, and the question "who overwrote my roster" is asked
   * about a Host that is already running. Creating `<home>/storages/roster-trace.on`
   * starts tracing on the next write; deleting it stops it. Absent = off.
   * @returns {boolean} whether writes should be traced right now.
   */
  #rosterTraceOn() {
    const home = this.#home();
    if (home === undefined) return false;
    try {
      return existsSync(join(home, 'storages', 'roster-trace.on'));
    } catch {
      return false;
    }
  }

  /**
   * Append one line to the roster write trace, best-effort.
   *
   * A failure here must never affect a roster write, so every error is swallowed
   * and reported once through the logger instead.
   * @param {string} line - one trace line, without the timestamp.
   * @returns {void}
   */
  #rosterTrace(line) {
    if (!this.#rosterTraceOn()) return;
    const target = this.rosterTracePath;
    try {
      appendFileSync(target, `${new Date(this.clock()).toISOString()} ${line}\n`, 'utf8');
    } catch (error) {
      if (!this.rosterTraceFailed) {
        this.rosterTraceFailed = true;
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-core: roster trace is on but cannot be written to ${target}: ${String(error)}`);
        }
      }
    }
  }

  /** Load the persisted roster (empty when the file does not exist yet). */
  #loadRoster() {
    const home = this.#home();
    if (home === undefined) return;
    try {
      const data = JSON.parse(readFileSync(rosterPath(home), 'utf8'));
      const droppedProxies = this.roster.restore(data);
      if (droppedProxies > 0) {
        // 2.3.0 removed the temporary reporting proxy. An old file may still carry
        // `leaderTemp`; it was dropped on load, so the row reports to `createdBy`
        // again. Persist the cleaned table through the normal write path.
        this.#warn(`session-core: dropped legacy leaderTemp on ${droppedProxies} roster row(s) — reporting follows createdBy now`);
        void this.#saveRoster();
      }
      // One-time migration (1.1.2): every row 1.1.1 and earlier wrote carried an
      // empty `createdBy`, which made each enrolled seat look like it had no
      // creator and therefore sat "outside the tree". The fact is that the rooted
      // the Session at the root spawned them. Mutate the live table and persist through the normal
      // write path — never rewrite the file behind the Host's back, it holds the
      // authoritative copy and would overwrite the file on its next save.
      this.#loadBranchIndex(home);
      // One-time migration (1.4.0/1.4.1): the roster keeps no identity of its
      // own. It stored a `name` and then a `title`, and both drifted from the
      // Session title that users actually see. A name is one datum with one
      // authority — the Session title, read live. Rows keep everything else.
      const retired = this.roster.retireIdentity();
      if (retired.name > 0 || retired.title > 0) {
        if (typeof this.logger.info === 'function') {
          this.logger.info(`session-core: identity retired — removed name ${retired.name}, title ${retired.title}`);
        }
        void this.#saveRoster();
      }
      const createdBefore = new Map([...this.roster.entries].map(([id, row]) => [id, row.createdBy]));
      const filled = this.roster.backfillCreatedBy(this.config.mainBrainId);
      if (filled > 0) {
        // 3.9.2 — mark exactly the rows and the field this migration filled, so
        // the merge keeps them without claiming ownership of anything else.
        for (const [id, row] of this.roster.entries) {
          if (createdBefore.get(id) !== row.createdBy) this.#markRosterDirty(id, ['createdBy']);
        }
        if (typeof this.logger.info === 'function') {
          this.logger.info(`session-core: backfilled createdBy on ${filled} roster row(s)`);
        }
        void this.#saveRoster();
      }
    } catch {
      // No roster file yet: the table starts empty and grows on first use.
    }
  }

  /**
   * Lineage of branch Sessions, and the one-time `forkedFrom` backfill.
   *
   * Two facts name a branch and neither is in the Session header: our roster row
   * (`forkedFrom`, written by every path since 1.2.7) and the hand-off sidecar
   * `<DSH_HOME>/handoff-fork/history.json`, which `dsh-handoff-fork` has written
   * for every fork it made — including the native fork button. The sidecar is
   * read here once per Host start; the rows are the authority afterwards.
   *
   * The backfill only fills empty values (`RosterLedger.backfillForkedFrom`) and
   * reports its counts + the pairs it wrote, because the file it changes is the
   * one the running Host holds in memory.
   *
   * @param {string} home - `DSH_HOME`.
   * @returns {void}
   */
  #loadBranchIndex(home) {
    const ids = this.branchIds;
    for (const row of this.roster.list({ includeArchived: true }).entries) {
      if (typeof row.forkedFrom === 'string' && row.forkedFrom !== '') ids.add(row.sessionId);
    }
    let parents = new Map();
    try {
      const raw = JSON.parse(readFileSync(join(home, 'handoff-fork', 'history.json'), 'utf8'));
      for (const entry of Array.isArray(raw?.entries) ? raw.entries : []) {
        const child = firstString(entry?.child);
        const parent = firstString(entry?.parent);
        if (child === undefined || parent === undefined || child === parent) continue;
        parents.set(child, parent);
        ids.add(child);
      }
    } catch {
      // No sidecar (no fork ever made, or a different Host home): nothing to add.
      parents = new Map();
    }
    try {
      const forkedBefore = new Map([...this.roster.entries].map(([id, row]) => [id, row.forkedFrom]));
      const summary = this.roster.backfillForkedFrom(parents);
      if (summary.filled > 0 || summary.skipped > 0 || summary.failed > 0) {
        for (const [id, row] of this.roster.entries) {
          if (forkedBefore.get(id) !== row.forkedFrom) this.#markRosterDirty(id, ['forkedFrom']);
        }
        const line = `session-core: forkedFrom backfill — filled ${summary.filled}, skipped ${summary.skipped}, failed ${summary.failed}`;
        if (summary.list.length > 0) {
          try {
            writeFileSync(
              join(home, 'storages', 'agent-roster.backfill-forkedFrom.json'),
              `${JSON.stringify({ generatedAt: new Date(this.clock()).toISOString(), pairs: summary.list }, null, 2)}\n`,
              'utf8',
            );
          } catch (error) {
            if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: could not write the forkedFrom backfill report: ${String(error)}`);
          }
        }
        if (typeof this.logger.info === 'function') this.logger.info(line);
        void this.#saveRoster();
      }
    } catch (error) {
      if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: forkedFrom backfill failed: ${String(error)}`);
    }
  }

  /**
   * Whether a Session is a branch of another Session.
   *
   * A branch is the only Session whose ledger can carry an `[evt a–b]` pointer:
   * the hand-off artifact is cut from the parent's events. `mps_expand` is
   * therefore gated on this — to every other Session the tool would be a way to
   * read an unrelated ledger, and the pointer is the only thing that makes it
   * meaningful.
   *
   * Synchronous on purpose: it runs inside a tool's `when` predicate, once per
   * model step. The index is built at load and updated as rows are touched.
   *
   * @param {string} [sessionId] - the Session to test.
   * @returns {boolean} `true` for a fork child.
   */
  isBranchSession(sessionId) {
    const id = firstString(sessionId);
    if (id === undefined) return false;
    if (this.branchIds.has(id)) return true;
    const row = this.roster.get(id);
    if (row === undefined) return false;
    if (typeof row.forkedFrom === 'string' && row.forkedFrom !== '') {
      this.branchIds.add(id);
      return true;
    }
    return false;
  }

  /**
   * Record that this process changed some fields of one roster row (3.9.2).
   *
   * Only the fields named here survive the next save's merge; everything else
   * defers to the copy on disk. Called by the four write paths that really make
   * a decision: `rosterTouch`, `mps_set_info`'s leader branch, and the two
   * load-time backfills.
   *
   * @param {string} sessionId - the row.
   * @param {string[]} fields - the fields this process owns now.
   * @returns {void}
   */
  #markRosterDirty(sessionId, fields) {
    const id = firstString(sessionId);
    if (id === undefined || fields.length === 0) return;
    let dirty = this.rosterDirty.get(id);
    if (dirty === undefined) {
      dirty = new Set();
      this.rosterDirty.set(id, dirty);
    }
    for (const field of fields) dirty.add(field);
    this.rosterGeneration += 1;
  }

  /** Write the roster atomically; a failure never affects a delivery. */
  /**
   * Persist the roster while holding the cross-process lock (3.12.0).
   *
   * The lock covers one critical section only — read the file, merge, rotate,
   * write, read back — never a whole tool call. A refused lock is surfaced to
   * the caller (`rosterWriteBlocked`) instead of being logged and forgotten:
   * "scheduled" must not be reported as "written".
   *
   * @param {{catchUp?:boolean}} [options] - pass-through.
   * @returns {Promise<boolean>} true only when the file was written and read back.
   */
  async #saveRoster(options = {}) {
    if (!this.persist) return false;
    const home = this.#home();
    if (home === undefined) return false;
    try {
      const outcome = await withFileLock(rosterPath(home), () => this.#saveRosterUnlocked(options), {
        logger: this.logger,
        ...this.config.fileLock,
      });
      this.rosterWriteBlocked = undefined;
      // The catch-up is fired here, outside the lock, so it can take the lock
      // itself instead of deadlocking on the section that just finished.
      if (outcome?.catchUp === true) void this.#saveRoster({ catchUp: true });
      return outcome?.saved === true;
    } catch (error) {
      if (error?.code === 'E_LOCK_BUSY' || error?.code === 'E_LOCK_UNAVAILABLE') {
        this.rosterWriteBlocked = { code: error.code, message: error.message };
        this.#warn(`session-core: the roster write was refused, nothing was written: ${error.message}`);
        return false;
      }
      throw error;
    }
  }

  async #saveRosterUnlocked({ catchUp = false } = {}) {
    if (!this.persist) return false;
    const home = this.#home();
    if (home === undefined) return false;
    let saved = false;
    const generationAtStart = this.rosterGeneration;
    await this.#queuedWrite(async () => {
      try {
        const dir = join(home, 'storages');
        await mkdir(dir, { recursive: true });
        const file = rosterPath(home);
        // What this process owned at the moment the write began. Fields added
        // while the write is in flight stay dirty for the one catch-up save.
        const dirtyAtStart = new Map([...this.rosterDirty].map(([id, fields]) => [id, new Set(fields)]));
        // Rule 1 (3.6.3) — a failed read is evidence, not licence. The roster is
        // the only record of who reports to whom; a file that cannot be read may
        // hold rows this process never loaded, and writing over it destroys them.
        const disk = readStateSync(file);
        if (!disk.ok && disk.reason !== 'missing') {
          this.#warn(
            `session-core: refusing to overwrite ${file} (${disk.reason}, ${disk.bytes} byte(s)) — the roster on disk could not be read`,
          );
          return;
        }
        // 3.9.2 — merge the file back in before writing it. Writing the in-memory
        // table wholesale is how a second Host process lost rows: its stale copy
        // replaced everything another process had written since. The merge adopts
        // rows only on disk, lets this process's dirty fields win, and defers
        // every other field to the disk copy.
        let adopted = 0;
        let updated = 0;
        let conflicts = 0;
        if (disk.ok && Array.isArray(disk.data?.entries)) {
          const merged = mergeRoster({
            memory: this.roster.entries,
            diskEntries: disk.data.entries,
            dirty: this.rosterDirty,
          });
          adopted = merged.adopted;
          updated = merged.updated;
          conflicts = merged.conflicts;
        }
        // Rule 2 (3.6.3) — never shrink. After the merge this is a backstop: the
        // table can only have grown, so tripping it means the merge could not run.
        if (disk.ok && Array.isArray(disk.data?.entries) && disk.data.entries.length > this.roster.entries.size) {
          this.#warn(
            `session-core: the roster on disk holds ${disk.data.entries.length} row(s) but this process knows `
            + `${this.roster.entries.size} — refusing to shrink it`,
          );
          return;
        }
        // 3.20.9 — a save whose merged table serialises to exactly what the
        // file already holds is not a save. Every delivery touches one row's
        // `lastInvokedAt`, and every task change rides the same 500 ms tick, so
        // the roster was rewritten (and rotated) for content that had not
        // changed. The comparison costs one extra read: the read above fed the
        // merge and is therefore an older snapshot, while this one asks what the
        // file holds right now — the question "is it already what I would write"
        // cannot be answered from a snapshot taken before I decided.
        const seq = ++this.writeSeq;
        const payload = this.roster.toJSON();
        const json = JSON.stringify(payload);
        const clearDecided = () => {
          // The fields captured when the write began are on disk — or already
          // equivalent to it. Anything changed while that was in flight stays
          // dirty for the catch-up; clearing it here would let the disk win
          // over a decision not yet saved.
          for (const [id, fields] of dirtyAtStart) {
            const live = this.rosterDirty.get(id);
            if (live === undefined) continue;
            for (const field of fields) live.delete(field);
            if (live.size === 0) this.rosterDirty.delete(id);
          }
        };
        if (disk.ok === true && this.#diskHoldsBytes(file, json)) {
          this.rosterSaveSkipped += 1;
          this.#rosterTrace(
            `pid=${process.pid} seq=${seq} op=save-skipped rows=${this.roster.entries.size} `
            + `bytes=${Buffer.byteLength(json, 'utf8')} dirty=${dirtyAtStart.size}`,
          );
          clearDecided();
          if (conflicts > 0) {
            this.#warn(
              `session-core: the roster merged ${conflicts} field(s) that another process changed too; `
              + 'the copy on disk won where this process had not touched the field',
            );
          }
          saved = true;
          return;
        }
        // Rule 3 (3.6.3) — keep the previous file before replacing it.
        if (disk.ok) rotateStateSync(file, { keep: this.stateBackups });
        // The pid belongs in the temp name: two Host processes sharing one
        // DSH_HOME each count from 1, so `agent-roster.json.1.tmp` collided and the
        // loser's rename died with ENOENT (`agent-roster.json.1.tmp` ->
        // `agent-roster.json`, seen at 04:11 and 04:26 on 2026-11-29).
        this.#rosterTrace(
          `pid=${process.pid} seq=${seq} op=save rows=${this.roster.entries.size} `
          + `sha=${shortSha(json)} disk=${disk.ok ? shortSha(JSON.stringify(disk.data)) : 'none'} `
          + `adopted=${adopted} updated=${updated} conflicts=${conflicts} `
          + `dirty=${dirtyAtStart.size} catchUp=${catchUp ? 1 : 0}`,
        );
        await writeStateAtomic({ dir, file, payload, seq });
        // Read the file back and compare serialised bytes. A rename that landed
        // a different body (a stale writer, a truncated write) must not be
        // reported as a successful save.
        const check = verifyStateText(file, json);
        if (!check.ok) {
          this.#warn(
            `session-core: ${file} did not read back as written `
            + `(${check.reason === 'mismatch' ? `sha ${check.actual} != ${check.expected}` : check.reason}); `
            + 'the roster save is reported as failed',
          );
          return;
        }
        this.#rosterTrace(`pid=${process.pid} seq=${seq} op=save-done rows=${this.roster.entries.size}`);
        clearDecided();
        if (conflicts > 0) {
          this.#warn(
            `session-core: the roster merged ${conflicts} field(s) that another process changed too; `
            + 'the copy on disk won where this process had not touched the field',
          );
        }
        saved = true;
      } catch (error) {
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-core: could not persist the agent roster: ${String(error)}`);
        }
      }
    });
    // Exactly one catch-up, never a chain: a save that spanned a mutation runs
    // once more so the newest table lands, and a mutation during *that* save
    // waits for the next debounced write instead of extending the loop.
    // The caller runs it, not this function: we are still inside the lock here,
    // and a nested acquisition of the same file is refused by design (3.12.0).
    if (catchUp === true) {
      this.rosterCatchUpPending = false;
      return { saved, catchUp: false };
    }
    if (saved === true && this.rosterCatchUpPending === false && this.rosterGeneration !== generationAtStart) {
      this.rosterCatchUpPending = true;
      return { saved, catchUp: true };
    }
    return { saved, catchUp: false };
  }

  /**
   * Persist the task state and the roster right now, bypassing the debounce.
   * Used by tests and by a graceful shutdown; a delivery never waits on it.
   * @returns {Promise<boolean>} true only when both files were written and read
   *   back as written; a refused or failed write makes this false, so a caller
   *   can tell the user "scheduled" instead of "on disk".
   */
  async persistNow() {
    const stateOk = await this.#saveState();
    const rosterOk = await this.#saveRoster();
    return stateOk === true && rosterOk === true;
  }

  /**
   * Insert or refresh one agent in the roster after a lead-side action.
   *
   * Deliberately fed only by the tool layer's four entry points, never by the
   * core's own receipts: an agent answering or reporting must not enroll itself.
   * Missing metadata never fails the caller — the row is written with what is
   * known and the touch is best-effort.
   *
   * @param {object} input - the touch.
   * @param {string} input.sessionId - the target Session.
   * @param {string} [input.title] - known title, avoiding a second list call.
   * @param {boolean} [input.invoked] - count this as a lead invocation.
   * @param {string} [input.domain] - owning domain, when known.
   * @param {string} [input.description] - description, when set.
   * @param {string} [input.addedBy] - the lead Session that caused it.
   * @param {object} [input.row] - the target row, when the caller already has it.
   *   3.20.2: `mps_send` knows the target row, so the touch no longer re-lists the
   *   whole table just to learn the title and preset it was handed anyway.
   * @returns {Promise<void>} resolves after the in-memory upsert + a scheduled save.
   */
  async rosterTouch({ sessionId, title, invoked = false, domain, description, positions, addedBy, createdBy, parentSession, forkedFrom, row }) {
    const id = firstString(sessionId);
    if (id === undefined) return;
    let meta = {};
    try {
      meta = await this.#rosterMeta(id, row);
    } catch {
      meta = {};
    }
    const now = this.clock();
    const before = this.roster.entries.get(id);
    const beforeCreatedBy = before?.createdBy ?? '(no-row)';
    const beforeParentSession = before?.parentSession ?? '(no-row)';
    try {
      this.roster.upsert({
        sessionId: id,
        title: firstString(title) ?? meta.title,
        preset: meta.preset,
        state: meta.state,
        domain,
        description,
        positions,
        lastInvokedAt: invoked === true ? now : undefined,
        lastActivityAt: meta.lastActivityAt,
        addedBy: firstString(addedBy),
        createdBy: firstString(createdBy),
        parentSession: firstString(parentSession),
        forkedFrom: firstString(forkedFrom),
      });
      if (firstString(forkedFrom) !== undefined) this.branchIds.add(id);
      const after = this.roster.entries.get(id);
      // The row this touch just wrote reached memory from `upsert`, not from the
      // disk — so if a leader set through `mps_set_info` turns back into '' after
      // an unrelated touch, this line is where it happened.
      this.#rosterTrace(
        `pid=${process.pid} op=touch sessionId=${id} addedBy=${firstString(addedBy) ?? '-'} `
        + `createdBy ${beforeCreatedBy} -> ${after?.createdBy ?? '(gone)'} `
        + `parentSession ${beforeParentSession} -> ${after?.parentSession ?? '(gone)'} `
        + `rows=${this.roster.entries.size}`,
      );
      // 3.9.2 — say which fields this touch decided, so the next save keeps them
      // against a disk copy another process may have written meanwhile.
      const decided = [];
      if (typeof domain === 'string') decided.push('domain');
      if (typeof description === 'string') decided.push('description');
      if (typeof positions === 'string') decided.push('positions');
      if (typeof createdBy === 'string') decided.push('createdBy');
      if (typeof parentSession === 'string') decided.push('parentSession');
      if (typeof forkedFrom === 'string') decided.push('forkedFrom');
      if (invoked === true) decided.push('lastInvokedAt');
      this.#markRosterDirty(id, decided);
      this.#scheduleSave();
    } catch (error) {
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: could not update the agent roster for ${id}: ${String(error)}`);
      }
    }
  }

  /**
   * The roster as a tool-facing listing: active-only by default, newest
   * invocation first, every field shown at once (the table stays tiny).
   * @param {object} [options] - listing options.
   * @param {boolean} [options.includeArchived] - include archived/unknown rows.
   * @param {string} [options.query] - case-insensitive filter over the row text.
   * @returns {{total: number, shown: number, entries: object[], note: string}} the listing.
   */
  rosterList({ includeArchived = false, query = '' } = {}) {
    const listed = this.roster.list({ includeArchived, query });
    const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '');
    const entries = listed.entries.map((entry) => ({
      // A Session has one name: its title, read from the Host's own cache.
      name: this.#titleFromCache(entry.sessionId),
      sessionId: entry.sessionId,
      preset: entry.preset,
      domain: entry.domain,
      description: entry.description,
      state: entry.state,
      lastInvokedAt: iso(entry.lastInvokedAt),
      lastActivityAt: iso(entry.lastActivityAt),
      addedAt: iso(entry.addedAt),
      addedBy: entry.addedBy,
    }));
    return {
      total: listed.total,
      shown: listed.shown,
      entries,
      note: listed.shown === 0
        ? (includeArchived
          ? 'The roster is empty; it fills in as you send, assign, ask, or rename.'
          : 'No active agent is on the roster; pass include_archived to review archived records.')
        : `${listed.shown} agent(s) shown, newest invocation first.`,
    };
  }

  /**
   * The preset a Session is really composed with.
   *
   * The live header is frozen at creation and its in-memory events are frozen at
   * load, so a Session whose preset was changed with `mps_set_preset` keeps
   * reporting the old id. Read the ledger first, the projection cache second.
   *
   * @param {{sessionId?: string, cwd?: string, preset?: string}} row - a row's identifiers.
   * @returns {string} the preset id, or the row's own value when nothing is on disk.
   */
  #currentPresetOf(row) {
    const header = typeof row?.preset === 'string' ? row.preset : '';
    const sessionId = typeof row?.sessionId === 'string' ? row.sessionId : '';
    const cwd = typeof row?.cwd === 'string' ? row.cwd : '';
    if (sessionId === '' || this.home === undefined) return header;
    let ledgerPath = '';
    try {
      ledgerPath = resolveLedgerPath({ home: this.home, cwd, sessionId });
    } catch {
      ledgerPath = '';
    }
    const projcachePath = join(this.home, 'storages', 'session_projcache', 'sessions', sessionId + '.json');
    try {
      return resolveCurrentPreset({ sessionId, ledgerPath, projcachePath, liveHeaderPreset: header }).preset || header;
    } catch {
      return header;
    }
  }

  /**
   * The roster as the hierarchy view `mps_list` shows every preset.
   *
   * `level`, `leader` and `subordinates` are derived on every call from who
   * created whom — `createdBy` and the branch parent — so nothing about the
   * tree is stored. `mainBrainId`
   * only says which Session is the main brain; it never re-parents anybody.
   *
   * @param {object} [options] - listing options.
   * @param {boolean} [options.includeArchived] - include archived/unknown rows.
   * @param {string} [options.query] - case-insensitive filter over the row text.
   * @param {boolean} [options.skipBusy] - 3.20.2: ask the Host nothing about running.
   *   The write tools need a row, not its activity, and one "is it running" per row
   *   is the whole P1 cost of `mps_memo` / `mps_set_preset` / `mps_set_info`. Rows
   *   then say `busy: false` + `busyStale: true`, and `subs.unknown` counts them —
   *   "nobody asked" is reported as unknown, never as idle. Listings never pass it.
   * @returns {Promise<{total: number, shown: number, entries: object[], note: string}>} the listing.
   */
  async listSessions({
    includeArchived = false,
    includeSubagents = false,
    query = '',
    workspace = '',
    preset = '',
    level,
    limit = 50,
    viewer = null,
    skipBusy = false,
  } = {}) {
    // The table mirrors what the caller may see. Subagent rows are kept back by
    // default — a subagent is not a conversation the user can open — and joined
    // in only when the caller asks for them with includeSubagents:true.
    const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '');
    let rows = [];
    try {
      rows = await this.rows();
    } catch {
      rows = [];
    }
    // Busy is a question only the Host can answer: a row carries a snapshot
    // from the last roster save, so a Session that just started a turn still
    // reads idle there. 0.5.0: asked ONCE per row, bounded, and in three states —
    // the second pass that re-asked every visible row, and the bare
    // `Promise.all` that fired 162 questions at once, are both gone. The
    // answer is `true`, `false`, or `null` (the Host did not say), and `null`
    // is carried to the payload instead of being rounded to "idle".
    const activityOf = new Map();
    const selfId = typeof viewer?.sessionId === 'string' ? viewer.sessionId : '';
    const answers = skipBusy === true
      ? rows.map(() => false)
      : await mapLimit(rows, LIST_QUESTION_CONCURRENCY, (row) => this.#busyAnswerFor(row, selfId));
    rows.forEach((row, index) => {
      activityOf.set(row.sessionId, answers[index] === undefined ? null : answers[index]);
    });
    const archived = this.#archivedSessionIds();
    // One hierarchy for the whole call, built from the UNFILTERED rows plus the
    // roster. A Session's level and leader must not change because a filter, a
    // page size or `includeSubagents` happened to hide its parent.
    const tree = this.#hierarchy(rows);
    const needle = String(query ?? '').trim().toLowerCase();
    const wantedWorkspace = String(workspace ?? '').trim().toLowerCase();
    const wantedPreset = String(preset ?? '').trim();
    const wantedLevel = Number.isInteger(level) ? level : undefined;
    const isSubagentRow = (row) => row.delegationDepth > 0 || row.parentSession !== undefined;

    // subs.total / subs.busy per leader id, subagents included. `busy` still
    // counts only Sessions that answered "running"; 0.5.0 adds `unknown` so the
    // readers can tell "none of them is running" from "the Host did not say".
    const subsOf = new Map();
    for (const row of rows) {
      const leader = tree.leaderOf(row.sessionId);
      if (typeof leader !== 'string' || leader === '') continue;
      const bucket = subsOf.get(leader) ?? { total: 0, busy: 0, unknown: 0 };
      bucket.total += 1;
      const answer = activityOf.get(row.sessionId);
      if (answer === true) bucket.busy += 1;
      if (answer === null) bucket.unknown += 1;
      subsOf.set(leader, bucket);
    }

    const visible = rows.filter((row) => {
      const subagent = isSubagentRow(row);
      if (subagent && includeSubagents !== true) return false;
      if (typeof row.cwd !== 'string') return false;
      // An empty cwd marks an internal probe the UI never shows. A subagent
      // inherits the parent workspace, so it may legitimately come without one.
      if (row.cwd === '' && !subagent) return false;
      // `blank` means the record never started a turn, i.e. there is no
      // transcript to open. Listing those would show ghost Sessions the user
      // cannot read, so a readable transcript is a hard precondition.
      if (row.blank === true) return false;
      const isArchived = archived.has(row.sessionId);
      if (isArchived && includeArchived !== true) return false;
      return true;
    });

    const base = visible.map((row) => {
      const entry = this.roster.entries.get(row.sessionId);
      const headerPreset = entry?.preset !== undefined && entry.preset !== 'unknown'
        ? entry.preset
        : (row.preset ?? 'unknown');
      const presetName = this.#currentPresetOf({ sessionId: row.sessionId, cwd: row.cwd, preset: headerPreset });
      // The preset name is reported as-is; the place in the tree comes from the
      // hierarchy, never from the preset (2.4.0).
      const gov = this.#governanceOf(row.sessionId, tree);
      const named = typeof row.title === 'string' && row.title !== ''
        ? row.title
        : (typeof entry?.title === 'string' ? entry.title : '');
      const fallbackName = named !== '' ? named : '(未命名 ' + row.sessionId.slice(0, 8) + ')';
      const lastActivityAt = entry?.lastActivityAt !== undefined && entry.lastActivityAt > 0
        ? entry.lastActivityAt
        : row.updatedAt;
      const parent = typeof row.parentSession === 'string' ? row.parentSession : '';
      const sub = subsOf.get(row.sessionId) ?? { total: 0, busy: 0, unknown: 0 };
      return {
        name: fallbackName,
        sessionId: row.sessionId,
        preset: presetName,
        level: gov.level,
        leader: gov.leader,
        // 2.4.0: every row has a place in exactly one tree, so no row is
        // "leaderless" any more. The field stays for schema compatibility.
        leaderless: false,
        domain: entry?.domain ?? '',
        description: entry?.description ?? '',
        positions: entry?.positions ?? '',
        state: archived.has(row.sessionId) ? 'archived' : (entry?.state ?? 'active'),
        busy: activityOf.get(row.sessionId) === true,
        // 0.5.0: `busy: false` with `busyStale: true` means "not known to be
        // busy", not "known to be idle" — the Host missed the 1.5 s deadline.
        busyStale: activityOf.get(row.sessionId) === null,
        targetable: row.targetable === true,
        cwd: row.cwd,
        origin: isSubagentRow(row) ? 'subagent' : 'session',
        // Blood parent (header.parentSession). `leader` stays the DERIVED
        // superior: never fake a leader to make indentation work.
        parent,
        subs: { total: sub.total, busy: sub.busy, unknown: sub.unknown },
        lastInvokedAt: iso(entry?.lastInvokedAt ?? 0),
        lastActivityAt: iso(lastActivityAt ?? 0),
        addedAt: iso(entry?.addedAt ?? 0),
        subordinates: [],
        searchText: [row.sessionId, row.cwd, row.title ?? ''].join('\n').toLowerCase(),
      };
    });

    // Visibility (2.9.0): every caller sees every Session. The hierarchy is still
    // computed — levels, depths, roots and the tree are all in the row — but it
    // describes *where a Session sits*, it no longer decides what a listing shows.
    //
    // This replaced the 2.4.0 rule (`subtree(s) ∪ { x : level(x) < level(s) } ∪
    // roots`) because that rule was wrong about how the roster is used: the
    // Sessions people needed were siblings on another tree, and there was no way
    // to ask for them. `listVisibility: 'hierarchy'` restores the old rule for
    // anyone who wants it back.
    const viewerId = typeof viewer?.sessionId === 'string' ? viewer.sessionId : '';
    // No viewer at all means an internal caller (name resolution, the graph
    // host): it is not a tool call, so it sees the whole table.
    const hasViewer = viewer !== null && viewer !== undefined;
    const narrow = this.config.listVisibility === 'hierarchy';
    const place = hasViewer && narrow ? tree.visibilityFor(viewerId) : null;
    const visibleIds = place === null ? null : new Set(place.visibleIds);
    const scoped = visibleIds === null ? base : base.filter((row) => visibleIds.has(row.sessionId));

    const filtered = scoped.filter((row) => {
      if (wantedWorkspace !== '' && !row.cwd.toLowerCase().includes(wantedWorkspace)) return false;
      if (wantedPreset !== '' && row.preset !== wantedPreset) return false;
      if (wantedLevel !== undefined && row.level !== wantedLevel) return false;
      if (needle !== '' && !row.searchText.includes(needle)) return false;
      return true;
    });
    filtered.sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)));
    const total = filtered.length;
    const shown = Math.max(0, Math.min(filtered.length, limit));
    const rowsOut = filtered.slice(0, shown);
    const children = new Map();
    for (const row of filtered) {
      // A root has no leader: it is filed under nobody, not even under itself.
      if (row.leader === '' || row.leader === null || row.leader === undefined) continue;
      const list = children.get(row.leader) ?? [];
      list.push(row.name);
      children.set(row.leader, list);
    }
    const entries = rowsOut.map(({ searchText, ...row }) => ({ ...row, subordinates: children.get(row.sessionId) ?? [] }));
    // The note used to explain `level`, a field this listing no longer carries:
    // describing a field the payload does not have only misleads the reader, so
    // the sentence went away with it (1.3.5). `level` is still reported by
    // mps_memo and mps_set_info, where it is part of the answer.
    const scopeNote = place === null || scoped.length === base.length
      ? ''
      : ' Visible to you: ' + scoped.length + ' of ' + base.length + ' row(s) — your own subtree and every Session above you in the tree.';
    const unknownNote = hasViewer && tree.isKnown(viewerId) === false
      ? ' Your own row is not in this table, so only your own subtree is listed (fail-closed).'
      : '';
    const unknownCount = base.reduce((count, row) => count + (activityOf.get(row.sessionId) === null ? 1 : 0), 0);
    return {
      total,
      shown,
      entries,
      // 0.5.0: busy is answered for the WHOLE table, not for the page, so
      // `subs.busy` keeps meaning what it always meant. Saying so in the payload
      // is what makes the scope a fact rather than an assumption.
      activityScope: 'all',
      // Rows whose busy answer the Host did not deliver in time. `busy: false`
      // on those means "not known to be busy"; this count is the size of that gap.
      busyUnknown: unknownCount,
      note: total === 0
        ? 'No Session matches this filter. Sessions appear here once the user can open them in the UI: not archived, with a working directory; subagent rows are included under their parent.' + unknownNote
        : shown + ' of ' + total + ' visible Session(s), newest activity first.' + scopeNote + unknownNote,
    };
  }

  /**
   * Look up one Session's live metadata (title, preset, state, last activity).
   * @param {string} sessionId - the Session id.
   * @param {object} [knownRow] - the row, when the caller already listed it (3.20.2).
   * @returns {Promise<{title?: string, preset?: string, state: string, lastActivityAt?: number}>} the metadata.
   */
  async #rosterMeta(sessionId, knownRow) {
    let row = knownRow;
    if (row === undefined) {
      try {
        const rows = await this.rows();
        row = rows.find((candidate) => candidate.sessionId === sessionId);
      } catch {
        row = undefined;
      }
    }
    const archived = this.#archivedSessionIds();
    let state;
    if (archived !== undefined && archived.has(sessionId)) state = 'archived';
    else if (row !== undefined) state = 'active';
    else state = 'unknown';
    return {
      title: row?.title,
      preset: row?.preset,
      state,
      lastActivityAt: row?.updatedAt,
    };
  }

  /**
   * The Host's archived Session ids, when the registry exposes them.
   * @returns {Set<string>|undefined} the ids, or undefined when unknowable.
   */
  #archivedSessionIds() {
    try {
      const api = this.workspacesApi;
      if (api === undefined || api === null) return new Set();
      const raw = typeof api.archivedSessionIds === 'function' ? api.archivedSessionIds() : api.archivedSessionIds;
      if (Array.isArray(raw)) return new Set(raw.filter((id) => typeof id === 'string'));
    } catch {
      return new Set();
    }
    return new Set();
  }

  /**
   * Is this `report` call a claim in disguise? (3.14.0)
   *
   * `claim` and `report` with `status: "in_progress"` must do byte-identical
   * work, so the alias and the new spelling share this one answer. Anything that
   * changes more than "I take it" — evidence, criteria, a timeout, or assigning
   * it to someone else — is not a claim and takes the general update path.
   *
   * @param {object} input - the task call arguments.
   * @param {string} selfId - the calling Session.
   * @returns {boolean}
   * @private
   */
  #isClaimReport(input, selfId) {
    if (input.status !== 'in_progress') return false;
    if (input.evidence !== undefined || input.acceptance !== undefined || input.constraints !== undefined) return false;
    if (input.timeoutMinutes !== undefined) return false;
    return input.assignee === undefined || input.assignee === selfId;
  }

  /**
   * Is this `report` call only a timeout reset? (3.14.0)
   * @param {object} input - the task call arguments.
   * @returns {boolean}
   * @private
   */
  #isTimeoutReport(input) {
    return input.timeoutMinutes !== undefined
      && input.status === undefined
      && input.note === undefined
      && input.evidence === undefined
      && input.acceptance === undefined
      && input.constraints === undefined
      && input.assignee === undefined;
  }

  /**
   * Where the caller sits in the roster (3.14.0, `mps_task where: true`).
   *
   * Four blocks — me, my leader, everything below me, and my peers — built from
   * the same rows and the same hierarchy the list uses, so it can never disagree
   * with `mps_list`. A block that cannot be answered says so in `missing` rather
   * than guessing: a Session with no recorded leader is reported as such, not
   * promoted to the main brain.
   *
   * @param {string} sessionId - the calling Session.
   * @returns {Promise<object>} `{me, leader, descendants, siblings, missing, note}`.
   * @private
   */
  async #positionOf(sessionId) {
    let rows = [];
    try {
      rows = await this.rows();
    } catch {
      rows = [];
    }
    const tree = this.#hierarchy(rows);
    const byId = new Map(rows.map((row) => [row.sessionId, row]));
    const describe = (row) => ({
      sessionId: row.sessionId,
      title: firstString(row.title) ?? firstString(this.roster.entries.get(row.sessionId)?.title) ?? '',
      preset: this.#currentPresetOf({ sessionId: row.sessionId, cwd: row.cwd, preset: row.preset ?? 'unknown' }),
      leader: tree.leaderOf(row.sessionId) ?? '',
      level: tree.levelOf(row.sessionId),
      subagent: row.delegationDepth > 0 || row.parentSession !== undefined,
    });
    const childrenOf = new Map();
    for (const row of rows) {
      const leader = tree.leaderOf(row.sessionId);
      if (typeof leader !== 'string' || leader === '') continue;
      const bucket = childrenOf.get(leader);
      if (bucket === undefined) childrenOf.set(leader, [row]);
      else bucket.push(row);
    }
    const subtree = [];
    const walk = (id) => {
      for (const child of childrenOf.get(id) ?? []) {
        subtree.push(child);
        walk(child.sessionId);
      }
    };
    walk(sessionId);
    const mine = byId.get(sessionId);
    const leaderId = mine === undefined ? '' : (tree.leaderOf(sessionId) ?? '');
    const leaderRow = leaderId === '' ? undefined : byId.get(leaderId);
    const siblings = leaderId === '' ? [] : (childrenOf.get(leaderId) ?? []).filter((row) => row.sessionId !== sessionId);
    // Nothing here is invented: every empty block is named, so a reader can tell
    // "no leader is recorded" from "the roster could not be read at all".
    const missing = [];
    if (rows.length === 0) missing.push('roster');
    if (mine === undefined) missing.push('me');
    if (mine !== undefined && leaderId === '') missing.push('leader');
    if (mine !== undefined && leaderId !== '' && leaderRow === undefined) missing.push('leader');
    if (mine !== undefined && leaderId === '') missing.push('siblings');
    return {
      me: mine === undefined ? null : describe(mine),
      leader: leaderRow === undefined ? null : describe(leaderRow),
      descendants: subtree.map(describe),
      siblings: siblings.map(describe),
      missing,
      note: missing.length === 0
        ? `${subtree.length} below, ${siblings.length} peer(s); this Session is ${leaderId === '' ? 'a tree root' : `under ${leaderId}`}.`
        : `cannot answer: ${missing.join(', ')} — the roster does not record ${missing.includes('leader') ? 'a leader for this Session' : 'this part'}.`,
    };
  }

  /**
   * The ledger as a tree: Sessions on the roster, with their cards (3.14.0).
   *
   * Grouping is by the roster hierarchy, not by task ids, because the question
   * this answers is "who is holding what" — a card belongs to the Session that
   * owns or is assigned to it.
   *
   * @param {object} input - `{taskId?, session_id?, status?}`; no id means the
   *   whole tree from the caller.
   * @param {string} selfId - the calling Session.
   * @returns {Promise<object>} `{anchor, groups, total, note}`.
   * @private
   */
  async #taskGroups(input, selfId) {
    let rows = [];
    try {
      rows = await this.rows();
    } catch {
      rows = [];
    }
    const tree = this.#hierarchy(rows);
    const anchored = firstString(input.taskId) !== undefined
      ? firstString(this.taskLedger.get(input.taskId).owner, this.taskLedger.get(input.taskId).assignee)
      : firstString(input.sessionId);
    const anchorId = anchored ?? selfId;
    const listed = this.taskLedger.list({ status: input.status ?? 'all', limit: 500 });
    const bySession = new Map();
    for (const task of listed.tasks) {
      for (const sessionId of [task.owner, task.assignee]) {
        if (typeof sessionId !== 'string' || sessionId === '') continue;
        const bucket = bySession.get(sessionId);
        if (bucket === undefined) bySession.set(sessionId, [task]);
        else bucket.push(task);
      }
    }
    // Flattened, not nested: the caller wants "who holds what", and a flat list
    // stays readable inside a tool result and inside a JSON schema.
    const card = (task) => ({ taskId: task.taskId, title: task.title, status: task.status, owner: task.owner ?? '', assignee: task.assignee ?? '' });
    const groups = rows
      .filter((row) => row.sessionId === anchorId || isWithin(row.sessionId))
      .map((row) => ({
        sessionId: row.sessionId,
        title: firstString(row.title) ?? '',
        preset: this.#currentPresetOf({ sessionId: row.sessionId, cwd: row.cwd, preset: row.preset ?? 'unknown' }),
        leader: tree.leaderOf(row.sessionId) ?? '',
        level: tree.levelOf(row.sessionId),
        tasks: (bySession.get(row.sessionId) ?? []).map(card),
      }))
      .sort((left, right) => left.level - right.level || left.sessionId.localeCompare(right.sessionId));
    function isWithin(sessionId) {
      let cursor = sessionId;
      for (let hops = 0; hops < 64; hops += 1) {
        const leader = tree.leaderOf(cursor);
        if (leader === undefined || leader === '') return false;
        if (leader === anchorId) return true;
        cursor = leader;
      }
      return false;
    }
    const count = listed.tasks.length;
    const held = groups.reduce((sum, group) => sum + group.tasks.length, 0);
    return {
      anchor: anchorId,
      groups,
      total: count,
      note: count === 0
        ? 'the ledger holds no task for this tree'
        : `${held} card row(s) over ${groups.length} Session(s) under ${anchorId}${anchored === undefined ? ' (you)' : ''}.`,
    };
  }

  /**
   * The messages around one message id (3.14.0, `mps_task action: "context"`).
   *
   * This is what `mps_read` did, moved into the ledger tool so that "look at the
   * message" and "look at the card" are one tool instead of two. `mps_read`
   * keeps working; the name is no longer scheduled for removal.
   *
   * @param {object} input - `{session?, messageId?, limit?, maxChars?, task_id?}`.
   * @param {string} selfId - the calling Session.
   * @returns {Promise<object>} `{sessionId, returned, messages, note, ...}`.
   * @private
   */
  async #messageContext(input, selfId) {
    const target = await this.resolveTarget(firstString(input.session, input.thread, selfId), { selfId, allowSelf: true, signal: input.signal });
    const limit = clampInteger(input.limit, 20, 1, 100);
    const wanted = firstString(input.messageId);
    let fetched;
    try {
      fetched = await this.#readEvents(target.sessionId, input.signal, Math.min(Math.max(limit * 4, 60), 400));
    } catch (error) {
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: cannot read the transcript of "${target.sessionId}": ${error instanceof Error ? error.message : String(error)}`);
      }
      fetched = undefined;
    }
    if (fetched === undefined) {
      return {
        sessionId: target.sessionId,
        title: target.title ?? null,
        messageId: wanted ?? null,
        returned: 0,
        messages: [],
        note: 'This Host exposes no Session transcript reader, so the context cannot be read. Ask the Session directly with mps_send.',
      };
    }
    const events = fetched.events;
    let end = events.length;
    if (wanted !== undefined) {
      const at = events.findIndex((event) => eventMessageId(event) === wanted);
      if (at < 0) {
        this.#reject('message_not_found', `no message "${wanted}" in the transcript of "${target.sessionId}"`, { sessionId: target.sessionId, messageId: wanted });
      }
      end = at + 1;
    }
    const entries = [];
    const taskFilter = firstString(input.taskId);
    for (let index = end - 1; index >= 0 && entries.length < limit; index -= 1) {
      const entry = toTranscriptEntry(events[index]);
      if (entry === undefined) continue;
      if (taskFilter !== undefined && entry.taskId !== taskFilter) continue;
      entries.push(entry);
    }
    entries.reverse();
    const messages = createMessageSearch(events.slice(0, end), entries, { full: input.full === true }).map((entry) => ({
      role: entry.role,
      at: new Date(entry.time).toISOString(),
      viaBus: entry.viaBus === true,
      ...entry.taskId === undefined ? {} : { taskId: entry.taskId },
      text: entry.text,
    }));
    const newest = messages.at(-1);
    return {
      sessionId: target.sessionId,
      title: target.title ?? null,
      messageId: wanted ?? null,
      returned: messages.length,
      messages,
      note: messages.length === 0
        ? `no message text before ${wanted ?? 'the end of the transcript'}`
        : `${messages.length} message(s) ending at ${newest === undefined ? '?' : newest.at}.`,
    };
  }

  /**
   * Attach the current title of the assignee and owner to a task view.
   *
   * A Session's only name is its title, and task rows store bare sessionIds, so
   * a rename can never break a historical assignment — the title is joined here.
   *
   * @param {object} view - a task ledger view.
   * @returns {object} the view with `assigneeName` / `ownerName` when known.
   */
  #withRosterNames(view) {
    if (view === null || typeof view !== 'object') return view;
    const assignee = typeof view.assignee === 'string' ? this.#knownTitle(view.assignee) : '';
    const owner = typeof view.owner === 'string' ? this.#knownTitle(view.owner) : '';
    return {
      ...view,
      ...assignee === '' ? {} : { assigneeName: assignee },
      ...owner === '' ? {} : { ownerName: owner },
    };
  }

  /**
   * The title a Session carries, read from the Host's projection cache.
   *
   * The roster keeps the last title the plug-in saw (written on every touch),
   * so it answers instantly; the projection cache is the Host's own copy and
   * covers Sessions the roster has never met. A miss stays empty — never guessed.
   *
   * @param {string} sessionId - the Session to look up.
   * @returns {string} the title, or "" when unknown.
   */
  #knownTitle(sessionId) {
    return this.#titleFromCache(sessionId);
  }

  /**
   * The title a Session currently carries, read from the projection cache.
   *
   * Titles are the only name a Session has (the roster `name` field is
   * retired), and a task view is built outside the listing path, so this reads
   * the one file the Host keeps current. A miss is reported as "" — never guessed.
   *
   * @param {string} sessionId - the Session to look up.
   * @returns {string} the title, or "" when it has none.
   */
  #titleFromCache(sessionId) {
    const home = this.#home();
    if (home === undefined) return '';
    try {
      const file = join(home, 'storages', 'session_projcache', 'sessions', sessionId + '.json');
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      const value = doc?.record?.rows?.title?.val ?? doc?.rows?.title?.val;
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  }

  /**
   * Register the Session-event hooks this core needs.
   * @param {object} ctx - plugin context carrying `on`.
   * @returns {void}
   */
  attach(ctx) {
    if (typeof ctx?.on !== 'function') return;
    // The answer to an `ask` is the first turn the disposable side Session
    // finishes: capture it here, where the Session object (and therefore its
    // transcript) is already in hand. No per-turn receipt is pushed from here:
    // reporting "still in_progress after this turn" on every turn/end is exactly
    // the inverted behaviour this version removes. Completion receipts are
    // pushed from the ledger update path instead (see `#pushCompletionReceipt`),
    // where the status transition is actually known.
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return;
      try {
        this.#captureAskAnswer(session);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: ask capture failed: ${detail}`);
      }
    });
    // A claim is the kernel's own "this message is being consumed now" signal:
    // it fires when the target splices the message into a turn. Remembering the
    // bus id is what lets `mps_threads` (and the delivery path) tell "still
    // waiting in the inbox" from "already read", without polling a transcript.
    ctx.on('agent/inbox/claimed', (payload) => {
      try {
        const message = payload?.message;
        const busMessageId = message?.source?.busMessageId;
        if (typeof busMessageId !== 'string' || busMessageId === '') return;
        this.claimedMessages.delete(busMessageId);
        this.claimedMessages.set(busMessageId, this.clock());
        while (this.claimedMessages.size > MAX_CLAIMED_MESSAGES) {
          const oldest = this.claimedMessages.keys().next();
          if (oldest.done === true) break;
          this.claimedMessages.delete(oldest.value);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: cannot record an inbox claim: ${detail}`);
      }
    });
    // Timeout sweeper: ONE interval for the whole ledger, not one timer per task.
    // A plain interval is chosen over a Host schedule task on purpose — the
    // deadline is pure arithmetic on a persisted field, so it must keep firing
    // whether or not a Session is running, and it must die with this plugin
    // rather than leave a job behind in the Host's own schedule store. `unref`
    // keeps the timer from holding the process open; `dispose` clears it.
    if (this.config.taskTimeouts === true) {
      this.timeoutTimer = setInterval(() => { void this.sweepTimeouts(); }, TIMEOUT_SWEEP_MS);
      if (typeof this.timeoutTimer?.unref === 'function') this.timeoutTimer.unref();
      ctx.on('dispose', () => {
        if (this.timeoutTimer !== undefined) clearInterval(this.timeoutTimer);
        this.timeoutTimer = undefined;
      });
    }
    // Receipts still waiting out their merge window are sent rather than lost
    // when the plugin unloads; a merge window must never swallow an event.
    ctx.on('dispose', () => {
      for (const to of [...this.receiptBatches.keys()]) void this.#flushReceiptBatch(to);
    });
    // The task card goes in front of the model's input for the turn, not into
    // the system prompt: a Section is assembled per scope and cannot know which
    // Session is about to run, while `agent/pre-step` carries the Agent (and
    // therefore the Session id). A card is injected once per turn, on its first
    // step, and never when the turn already contains one.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decided = await next();
      try {
        return this.#injectClockLine(payload, this.#injectTaskCard(payload, decided));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-core: cannot inject per-turn context: ${detail}`);
        }
        return decided;
      }
    });
  }

  /**
   * Insert the current task card in front of a turn's messages.
   *
   * Read-only with respect to the Host: it only returns a new decision, and a
   * turn that already starts with a card keeps its own.
   * @param {object} payload - `agent/pre-step` payload.
   * @param {object} decided - decision returned by the rest of the chain.
   * @returns {object} the (possibly rewritten) decision.
   */
  /**
   * Append the one-line clock to a turn, at most once per turn.
   *
   * The kernel module this replaces kept the "already injected" fact in a
   * Session projection; this keeps it in memory, keyed by Session and turn, and
   * resets naturally because a new turn has a new number. A turn that already
   * carries a clock message (a fork of one, for instance) is left alone.
   * @param {object} payload - `agent/pre-step` payload.
   * @param {object} decided - decision returned by the rest of the chain.
   * @returns {object} the (possibly extended) decision.
   */
  #injectClockLine(payload, decided) {
    if (this.config.clockLine !== true) return decided;
    if (decided === null || typeof decided !== 'object' || decided.kind !== 'enter') return decided;
    if (payload?.signal?.aborted === true) return decided;
    const sessionId = sessionIdOf(payload.agent);
    const turn = typeof payload.turn === 'number' ? payload.turn : undefined;
    if (sessionId === '' || turn === undefined) return decided;
    if (this.#clockTurns.get(sessionId) === turn) return decided;
    const messages = Array.isArray(decided.messages) ? decided.messages : [];
    this.#rememberClockTurn(sessionId, turn);
    if (messages.some((message) => message?.source?.kind === CLOCK_SOURCE_KIND)) return decided;
    const now = new Date();
    const text = formatClockLine(now.getTime(), localOffsetMinutes(now));
    const message = createInboundMessage({ text, source: { kind: CLOCK_SOURCE_KIND } });
    return { ...decided, messages: [...messages, message] };
  }

  /** Remember which turn already got its clock line, keeping the map bounded. */
  #rememberClockTurn(sessionId, turn) {
    if (this.#clockTurns.size >= MAX_CLOCK_TURNS && !this.#clockTurns.has(sessionId)) {
      const oldest = this.#clockTurns.keys().next();
      if (oldest.done !== true) this.#clockTurns.delete(oldest.value);
    }
    this.#clockTurns.set(sessionId, turn);
  }

  #injectTaskCard(payload, decided) {
    if (this.config.taskCards !== true) return decided;
    if (decided === null || typeof decided !== 'object' || decided.kind !== 'enter') return decided;
    if (typeof payload?.step !== 'number' || payload.step !== 1) return decided;
    const sessionId = typeof payload.agent?.id === 'string' ? payload.agent.id : '';
    if (sessionId === '') return decided;
    const messages = Array.isArray(decided.messages) ? decided.messages : [];
    if (messages.some((message) => message?.source?.kind === TASK_CARD_SOURCE_KIND)) return decided;
    const card = this.#taskCardFor(sessionId);
    if (card === undefined) return decided;
    const message = createInboundMessage({
      text: card.text,
      source: { kind: TASK_CARD_SOURCE_KIND, taskIds: card.taskIds },
    });
    return { ...decided, messages: [message, ...messages] };
  }

  /**
   * Build the task card for one Session, when it has live work.
   *
   * A Session is either the owner of a requirement or the Session executing it.
   * The executor gets the full card (criteria, red lines, last progress); the
   * coordinator gets the list of live requirements it owns, which is what keeps
   * ten parallel requirements distinguishable.
   * @param {string} sessionId - Session about to run a turn.
   * @returns {{text: string, taskIds: string[]}|undefined} the card, or undefined.
   */
  #taskCardFor(sessionId) {
    const active = this.taskLedger.list({ status: 'active', limit: 100 }).tasks;
    const assigned = active.filter((task) => task.assignee === sessionId || task.sessionId === sessionId);
    if (assigned.length > 0) {
      return { text: this.#executorCardText(assigned), taskIds: assigned.map((task) => task.taskId) };
    }
    const owned = active.filter((task) => task.owner === sessionId);
    if (owned.length === 0) return undefined;
    return { text: this.#coordinatorCardText(owned), taskIds: owned.map((task) => task.taskId) };
  }

  /**
   * Card for the Session that executes a requirement.
   * @param {object[]} tasks - live tasks assigned/bound to this Session.
   * @returns {string} model-facing card text.
   */
  #executorCardText(tasks) {
    const primary = tasks[0];
    const lines = [
      `[session-core task card] You are working on ${primary.taskId} "${primary.title}" (${primary.status}).`,
      'Every mps_send you make must carry task_id: "' + primary.taskId + '", and a finished requirement is reported with mps_task action=update (status=ready with evidence, then done) plus a mps_send kind=conclusion carrying the same task_id.',
    ];
    if (primary.acceptance.length > 0) {
      lines.push('Acceptance criteria (the user judges the result by these):');
      for (const entry of primary.acceptance) lines.push(`- ${entry}`);
    } else {
      lines.push('Acceptance criteria: none recorded — ask the user for them with ask_user_question before treating the work as done.');
    }
    if (primary.constraints.length > 0) {
      lines.push('Constraints and red lines:');
      for (const entry of primary.constraints) lines.push(`- ${entry}`);
    }
    if (primary.last !== undefined) {
      const minutes = Math.max(0, Math.round((this.clock() - Date.parse(primary.last.at)) / 60000));
      lines.push(`Last exchange: ${primary.last.preview ?? '(no preview)'} — ${minutes}m ago${primary.last.from === undefined ? '' : `, from ${primary.last.from}`}.`);
    }
    if (tasks.length > 1) {
      lines.push(`Other live tasks bound to you: ${tasks.slice(1).map((task) => `${task.taskId} "${task.title}"`).join('; ')}.`);
    }
    return lines.join('\n');
  }

  /**
   * Card for the coordinator Session that owns requirements.
   * @param {object[]} tasks - live tasks owned by this Session.
   * @returns {string} model-facing card text.
   */
  #coordinatorCardText(tasks) {
    const lines = [`[session-core task card] Live requirements you own (${tasks.length}):`];
    for (const task of tasks.slice(0, 6)) {
      const age = Math.max(0, Math.round((this.clock() - Date.parse(task.updatedAt)) / 60000));
      const who = task.assignee === undefined ? 'unassigned' : task.assignee;
      lines.push(`- ${task.taskId} "${task.title}" — ${task.status}, ${who}, last ${age}m ago${task.sessionId === undefined ? '' : `, session ${task.sessionId}`}`);
    }
    if (tasks.length > 6) lines.push(`- … and ${tasks.length - 6} more (mps_task action=list status=active).`);
    lines.push(
      'Rules: put task_id on every message; open a requirement with mps_task action=create including acceptance criteria and constraints; review one requirement with mps_read task=<id> or mps_find task=<id>; delegate with mps_new task_id=<id> so one requirement is one Session.',
    );
    return lines.join('\n');
  }

  /**
   * Push a completion receipt when a requirement first reaches `ready` or `done`.
   *
   * A requirement is opened by a lead and normally finished by a different
   * Session, so the event worth reporting is the **status transition**, not the
   * turn: the executor reports `ready` (with evidence) and the owner is told —
   * once — that the work can be reviewed, instead of being pinged on every
   * turn end with "still in_progress".
   *
   * Rules, all deliberate:
   *   - only `ready` and `done` count; `blocked` is not a completion;
   *   - only the first entry into that status, keyed by `taskId:status`, so a
   *     repeated report never duplicates the message;
   *   - never for the owner's own update (closing your own task is not news);
   *   - best-effort: a refused delivery is logged at warn level only and never
   *     touches the update that just succeeded.
   *
   * @param {object} input - receipt input.
   * @param {string} input.before - status before the update.
   * @param {object} input.task - task view after the update.
   * @param {string} input.by - Session that performed the update.
   * @param {object} [input.sender] - caller identity carried on the message.
   * @param {string} [input.note] - note supplied with this very update.
   * @returns {Promise<void>} resolves after the receipt was pushed or skipped.
   */
  async #pushCompletionReceipt({ before, task, by, sender, note }) {
    if (this.config.taskReceipts !== true) return;
    try {
      const status = task?.status;
      if (status !== 'ready' && status !== 'done') return;
      if (before === status) return;
      const owner = typeof task?.owner === 'string' ? task.owner : '';
      if (owner === '' || owner === by) return;
      const key = `${task.taskId}:${status}`;
      if (this.completionReceipts.has(key)) return;
      this.completionReceipts.add(key);
      if (this.completionReceipts.size > 512) this.completionReceipts.delete(this.completionReceipts.values().next().value);

      const lines = [`[completion] ${task.taskId} "${task.title}" — now ${status}.`];
      const evidence = Array.isArray(task.evidence) ? task.evidence : [];
      if (evidence.length === 0) {
        lines.push('evidence: 无 evidence（空口报）');
      } else {
        lines.push('evidence:');
        for (const entry of evidence) {
          const shown = String(entry);
          lines.push(`- ${shown.length > this.config.receiptMaxChars ? `${shown.slice(0, this.config.receiptMaxChars)}…` : shown}`);
        }
      }
      const noteText = typeof note === 'string' ? note.trim() : '';
      if (noteText !== '') lines.push(`note: ${noteText}`);
      lines.push(`review with mps_read task=${task.taskId}; close with mps_task action=update status=done evidence=<proof>.`);

      await this.#dispatchReceipt({
        to: owner,
        key,
        body: lines.join('\n'),
        sender: sender ?? { id: by },
        taskId: task.taskId,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: completion receipt for ${task?.taskId ?? '?'} was not delivered: ${detail}`);
      }
    }
  }

  /**
   * One timeout sweep: report every live task whose total time limit has passed.
   *
   * Public because both the interval and the tests drive it. The notice is
   * claimed (`markTimeoutNotified`) *before* the send, so a failing delivery can
   * never become a message every 60 seconds; the failure itself is logged.
   *
   * @returns {Promise<number>} how many tasks were reported.
   */
  async sweepTimeouts() {
    if (this.config.taskTimeouts !== true) return 0;
    let reported = 0;
    try {
      const due = this.taskLedger.dueTimeouts(this.clock());
      if (due.length === 0) return 0;
      for (const task of due) {
        this.taskLedger.markTimeoutNotified(task.taskId);
        reported += 1;
        await this.#pushTimeoutReceipt(task);
        // A question that timed out has no answer coming: leaving it `open`
        // would keep a dead side Session alive forever. `work` rows are left
        // alone — their owner decides whether a late answer still counts.
        if (task.kind === 'ask' || task.kind === 'branch') {
          try {
            const closed = this.taskLedger.update({
              taskId: task.taskId,
              by: task.owner,
              status: 'dropped',
              note: '[timeout] 超过总时限，未收到答复，任务关闭',
            });
            await this.#archiveEphemeral(closed, 'timeout');
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (typeof this.logger.warn === 'function') this.logger.warn(`session-core: timed-out ${task.kind} ${task.taskId} could not be closed: ${detail}`);
          }
        }
      }
      this.#scheduleSave();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: timeout sweep failed: ${detail}`);
      }
    }
    return reported;
  }

  /**
   * Tell one task's owner that it missed its total time limit.
   * @param {object} task - task view that is due.
   * @returns {Promise<void>} resolves after the message was attempted.
   */
  async #pushTimeoutReceipt(task) {
    try {
      const owner = typeof task?.owner === 'string' ? task.owner : '';
      if (owner === '') return;
      const minutes = typeof task.timeoutMinutes === 'number' ? task.timeoutMinutes : 0;
      const notes = Array.isArray(task.notes) ? task.notes : [];
      const evidence = Array.isArray(task.evidence) ? task.evidence : [];
      const lastNote = notes.length > 0 ? notes[notes.length - 1] : undefined;
      const raw = lastNote?.text ?? (evidence.length > 0 ? `evidence: ${evidence[evidence.length - 1]}` : '没有任何进展记录');
      const text = String(raw);
      const summary = text.length > 200 ? `${text.slice(0, 200)}…` : text;
      const body = [
        `[timeout] ${task.taskId} "${task.title}" — 超过 ${minutes} 分钟总时限，仍 ${task.status}。`,
        `last: ${summary}`,
        `mps_read task=${task.taskId}；如需延期用 mps_task action=set_timeout。`,
      ].join('\n');
      await this.#dispatchReceipt({
        to: owner,
        key: `${task.taskId}:timeout:${task.timeoutDeadline ?? ''}`,
        body,
        taskId: task.taskId,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: timeout receipt for ${task?.taskId ?? '?'} was not delivered: ${detail}`);
      }
    }
  }

  /**
   * Deliver one receipt, directly or through a short merge window.
   *
   * `receiptBatchMs` defaults to 0 — send now, one message per event, which is
   * what a single coordinator watching a handful of tasks wants. A deployment
   * with many executors finishing together can raise it: receipts addressed to
   * the same Session inside the window leave as **one** message, so ten
   * completions cost the owner one message instead of ten. Merging never
   * drops an event — every body keeps its own block — and the caller's dedupe
   * key still applies before anything is queued.
   * @param {object} input - receipt to deliver.
   * @param {string} input.to - recipient Session.
   * @param {string} input.key - dedupe key (unique per event).
   * @param {string} input.body - message body.
   * @param {object} [input.sender] - identity carried on the message.
   * @param {string} [input.taskId] - task the receipt is about.
   * @returns {Promise<void>} resolves once queued or delivered.
   */
  async #dispatchReceipt({ to, key, body, sender, taskId }) {
    const window = this.config.receiptBatchMs;
    if (!(typeof window === 'number' && window > 0)) {
      await this.send({ to, kind: 'conclusion', message: body, sender: sender ?? { id: to }, taskId });
      return;
    }
    let batch = this.receiptBatches.get(to);
    if (batch === undefined) {
      batch = { items: [], timer: undefined };
      this.receiptBatches.set(to, batch);
    }
    if (batch.items.some((item) => item.key === key)) return;
    batch.items.push({ key, body, sender, taskId });
    if (batch.timer === undefined) {
      batch.timer = setTimeout(() => { void this.#flushReceiptBatch(to); }, window);
      if (typeof batch.timer?.unref === 'function') batch.timer.unref();
    }
  }

  /**
   * Send whatever a recipient's merge window collected.
   * @param {string} to - recipient Session.
   * @returns {Promise<void>} resolves after the merged message was attempted.
   */
  async #flushReceiptBatch(to) {
    const batch = this.receiptBatches.get(to);
    if (batch === undefined) return;
    this.receiptBatches.delete(to);
    if (batch.timer !== undefined) clearTimeout(batch.timer);
    if (batch.items.length === 0) return;
    const first = batch.items[0];
    const message = batch.items.length === 1
      ? first.body
      : [`[receipts] ${batch.items.length} events arrived together:`, ...batch.items.map((item) => item.body)].join('\n\n');
    try {
      await this.send({
        to,
        kind: 'conclusion',
        message,
        sender: first.sender ?? { id: to },
        ...batch.items.length === 1 && first.taskId !== undefined ? { taskId: first.taskId } : {},
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (typeof this.logger.warn === 'function') {
        this.logger.warn(`session-core: merged receipts for ${to} were not delivered: ${detail}`);
      }
    }
  }


  /**
   * The conversations one Session participates in, and what each is waiting on.
   * @param {object} input - `{sender, limit}`.
   * @returns {{threads: object[], total: number}} newest thread first.
   */
  async threads(input) {
    const limit = clampInteger(input?.limit, 20, 1, 100);
    const selfId = input?.sender?.id;
    const all = typeof selfId === 'string' ? this.ledger.threadsOf(selfId) : [];
    const rows = [];
    for (const thread of all.slice(0, limit)) {
      const peer = thread.participants.find((id) => id !== selfId) ?? null;
      const budget = Math.max(this.config.maxHops, thread.maxHops ?? 0);
      const agent = peer === null ? undefined : await this.#peerAgent(peer);
      // A thread belongs to the requirement it was opened for; showing that on
      // the row is what lets a coordinator tell ten similar conversations apart.
      const task = this.#taskForDelivery(thread.taskId);
      const state = thread.closed === true
        ? 'closed'
        : thread.awaitingReplyFrom === selfId
          ? 'awaitingYou'
          : thread.awaitingReplyFrom === peer
            ? 'pending'
            : 'idle';
      rows.push({
        threadId: thread.id,
        peer,
        hop: thread.hop,
        hopBudget: budget,
        hopRemaining: Math.max(0, budget - thread.hop),
        lastMessageId: thread.lastMessageId,
        lastAt: new Date(thread.lastAt).toISOString(),
        lastAgeMinutes: Math.max(0, Math.round((this.clock() - thread.lastAt) / 60000)),
        ...task === undefined ? {} : { taskId: task.taskId, taskTitle: task.title, taskStatus: task.status },
        ...thread.lastKind === undefined ? {} : { lastKind: thread.lastKind },
        ...thread.lastPreview === undefined ? {} : { lastPreview: thread.lastPreview },
        lastMessageState: agent === undefined ? 'unknown' : this.#busMessageState(agent, thread.lastMessageId),
        ...agent === undefined ? {} : { peerRunning: agentIsRunning(agent, { running: false }) },
        closed: thread.closed === true,
        state,
        awaitingReplyFrom: thread.awaitingReplyFrom ?? null,
        // `pending` means this Session sent the last message and its peer has
        // not answered in this thread yet.
        pending: peer !== null && thread.awaitingReplyFrom === peer,
        awaitingYou: thread.awaitingReplyFrom === selfId,
      });
    }
    return { total: all.length, threads: rows };
  }

  /**
   * Live Agent record for a peer, when this Host can resolve one.
   * @param {string} sessionId - Session id to resolve.
   * @returns {Promise<object|undefined>} the live Agent, or undefined.
   */
  async #peerAgent(sessionId) {
    const controller = this.sessionsApi;
    if (typeof controller?.resolveAgent !== 'function') return undefined;
    try {
      const outcome = await settleWithin(() => controller.resolveAgent(sessionId), this.config.hostCallTimeoutMs);
      if (outcome.state !== 'answer') return undefined;
      const resolved = outcome.value;
      if (resolved === null || typeof resolved !== 'object' || 'error' in resolved) return undefined;
      return resolved.agent;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether one core message still waits in the target's inbox or was consumed.
   * @param {object} agent - live peer Agent.
   * @param {string} messageId - core message id.
   * @returns {'queued'|'consumed'|'unknown'} delivery state of that message.
   */
  #busMessageState(agent, messageId) {
    if (this.claimedMessages.has(messageId)) return 'consumed';
    const matches = (message) => {
      const source = message?.source;
      return source !== null && typeof source === 'object' && !Array.isArray(source) && source.busMessageId === messageId;
    };
    const inbox = agent.inbox;
    if (inbox !== null && typeof inbox === 'object') {
      if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.some(matches)) return 'queued';
      if (Array.isArray(inbox.nextStep) && inbox.nextStep.some(matches)) return 'queued';
    }
    const events = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined;
    if (Array.isArray(events)) {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type === 'user/message' && matches(event.data)) return 'consumed';
      }
    }
    return 'unknown';
  }

  /**
   * What a card's conversations actually carried, in both directions (3.14.0).
   *
   * `mps_find mode: "mentions"` answers one narrow question: given a task, what
   * was said about it and who said it — the messages I started and the ones sent
   * to me. Anything broader belongs to `mps_list` (which Session) or
   * `mps_task list` (which card), so this does not grow into a second search.
   *
   * @param {object} input - `{taskId, limit}`.
   * @param {string} selfId - the calling Session.
   * @returns {Promise<object>} `{mode, taskId, mentions, total, note}`.
   * @private
   */
  async #mentionsOf(input, selfId) {
    const taskId = firstString(input.taskId, input.task);
    if (taskId === undefined) {
      this.#reject('task_required', 'mode "mentions" needs a task_id: the card whose messages you want', { mode: 'mentions' });
    }
    const task = this.taskLedger.get(taskId);
    const limit = clampInteger(input.limit, 10, 1, 50);
    // Two sources, unioned: ids the card recorded, plus any thread of mine the
    // ledger tagged with this task. Either alone misses a real conversation.
    const threadIds = new Set(Array.isArray(task.threadIds) ? task.threadIds : []);
    for (const thread of this.ledger.threadsOf(selfId)) {
      if (thread.taskId === taskId) threadIds.add(thread.id);
    }
    const mentions = [];
    for (const threadId of threadIds) {
      const thread = this.ledger.thread(threadId);
      if (thread === undefined) continue;
      const fromMe = thread.lastFrom === selfId;
      mentions.push({
        threadId,
        direction: fromMe ? 'sent' : 'received',
        messageId: firstString(thread.lastMessageId) ?? '',
        from: firstString(thread.lastFrom) ?? '',
        to: firstString(thread.lastTo) ?? '',
        at: typeof thread.lastAt === 'number' ? new Date(thread.lastAt).toISOString() : '',
        preview: firstString(thread.lastPreview) ?? '',
        closed: thread.closed === true,
      });
    }
    mentions.sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0));
    return {
      mode: 'mentions',
      taskId,
      mentions: mentions.slice(0, limit),
      total: mentions.length,
      note: mentions.length === 0
        ? `${taskId} has no recorded conversation with or from this Session.`
        : `${mentions.length} message(s) on ${taskId}: ${mentions.filter((each) => each.direction === 'sent').length} sent, ${mentions.filter((each) => each.direction === 'received').length} received.`,
    };
  }

  /**
   * Which open cards this Session pushed a message into and left unanswered
   * (3.14.0, `mps_find mode: "interrupted"`).
   *
   * "Interrupted" is a ledger fact, not a guess: I spoke last in a thread that
   * belongs to a card, and the ledger still says someone else owes the reply.
   *
   * @param {object} input - `{limit}`.
   * @param {string} selfId - the calling Session.
   * @returns {Promise<object>} `{mode, tasks, total, note}`.
   * @private
   */
  async #interruptions(input, selfId) {
    const limit = clampInteger(input.limit, 10, 1, 50);
    const open = this.taskLedger.list({ status: 'open', limit: 500 }).tasks
      .concat(this.taskLedger.list({ status: 'in_progress', limit: 500 }).tasks);
    const seen = new Set();
    const tasks = [];
    for (const task of open) {
      if (seen.has(task.taskId)) continue;
      seen.add(task.taskId);
      for (const threadId of Array.isArray(task.threadIds) ? task.threadIds : []) {
        const thread = this.ledger.thread(threadId);
        if (thread === undefined) continue;
        // I spoke last, and the ledger still points the next word at someone else.
        if (thread.lastFrom !== selfId) continue;
        if (typeof thread.awaitingReplyFrom !== 'string' || thread.awaitingReplyFrom === selfId) continue;
        const lastAt = typeof thread.lastAt === 'number' ? thread.lastAt : 0;
        tasks.push({
          taskId: task.taskId,
          title: task.title,
          status: task.status,
          peer: thread.awaitingReplyFrom,
          threadId,
          lastAt: lastAt === 0 ? '' : new Date(lastAt).toISOString(),
          waitingMs: lastAt === 0 ? 0 : Math.max(0, this.clock() - lastAt),
        });
        break;
      }
    }
    tasks.sort((left, right) => right.waitingMs - left.waitingMs);
    return {
      mode: 'interrupted',
      tasks: tasks.slice(0, limit),
      total: tasks.length,
      note: tasks.length === 0
        ? 'no open card is waiting on a reply to a message this Session sent.'
        : `${tasks.length} open card(s) where this Session spoke last and the other side still owes a reply.`,
    };
  }

  /**
   * Find the Sessions whose conversations actually discuss a question.
   *
   * Routing a question to the right Session is a retrieval problem, not an
   * orchestration one: the Host indexes every Session's text, so the candidate
   * list is computed from what was really said — never from a title alone, and
   * never from a coordinator Session that would have to be kept warm and would
   * still know less than the index. Read-only: nothing here wakes a Session.
   *
   * @param {object} input - search request.
   * @param {string} input.question - what the caller needs answered.
   * @param {number} [input.limit] - maximum candidates.
   * @param {object} [input.sender] - `{id, cwd}` of the calling Session.
   * @param {AbortSignal} [input.signal] - cancellation.
   * @returns {Promise<object>} ranked candidates plus how they were found.
   */
  async find(input) {
    const mode = input?.mode === 'mentions' || input?.mode === 'interrupted' ? input.mode : undefined;
    const senderIn = input?.sender ?? {};
    const callerId = firstString(senderIn.id);
    if (mode === 'mentions') {
      if (callerId === undefined) this.#reject('no_sender', 'mps_find needs the calling Session', { from: null });
      return this.#mentionsOf(input, callerId);
    }
    if (mode === 'interrupted') {
      if (callerId === undefined) this.#reject('no_sender', 'mps_find needs the calling Session', { from: null });
      return this.#interruptions(input, callerId);
    }
    // 3.16.0: the tool answers "who did this, and when" by reading every ledger,
    // so `text` / `actions` / `both` — and a bare `question`, which is the same
    // as `text` — no longer go through the Host search backend at all.
    if (input?.mode === 'corpus') return this.#findCorpus(input);
    return this.#findOrigin(input);
  }

  /**
   * Search every ledger for a phrase, in message bodies or in tool calls (3.16.0).
   *
   * The scan itself lives in `message-index.js`; this method only supplies the
   * Session metadata a hit is reported with, the search window (default: one
   * week) and the budget that keeps one tool call from freezing a turn.
   * @param {object} input - the tool arguments.
   * @returns {Promise<object>} hits plus an honest coverage report.
   */
  async #findOrigin(input) {
    const question = typeof input?.question === 'string' ? input.question.trim() : '';
    if (question === '') {
      throw new BusError('empty_query', 'mps_find needs a question to search the Session corpus for');
    }
    const mode = input?.mode === 'actions' || input?.mode === 'both' ? input.mode : 'text';
    const now = this.clock();
    const since = sinceMoment(input?.since) ?? now - DEFAULT_FIND_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const until = sinceMoment(input?.until);
    const rows = await this.rows(input?.signal);
    const byId = new Map(rows.map((row) => [row.sessionId, row]));
    const result = await searchLedgers({
      home: this.home,
      describe: (sessionId) => describeSessionForFind(byId.get(sessionId), sessionId),
      question,
      mode,
      since,
      until,
      limit: clampInteger(input?.limit, DEFAULT_FIND_LIMIT, 1, DEFAULT_FIND_LIMIT),
      budgetMs: this.config.findBudgetMs,
      budgetBytes: this.config.findBudgetBytes,
      now: () => this.clock(),
      // 3.20.2: the scan yields between ledgers and stops when the call is
      // cancelled, instead of holding the Host thread for the whole budget.
      signal: input?.signal,
    });
    // 3.16.0: `from` is the window's real start even when nothing was asked for —
    // a caller may pass only `until`, and must still see what was actually read.
    const windowFrom = new Date(since).toISOString();
    const window = { from: windowFrom, since: windowFrom, until: until === undefined ? undefined : new Date(until).toISOString() };
    return {
      note: findNote(result, mode, question),
      question,
      mode,
      hits: result.hits,
      found: result.found,
      withheld: result.withheld,
      truncated: result.truncated,
      stopReason: result.stopReason === '' ? undefined : result.stopReason,
      scanned: result.scanned,
      window,
    };
  }

  /**
   * The pre-3.16.0 corpus search, kept reachable only by `mode: 'corpus'`.
   *
   * Nothing calls it any more: the tool face cannot reach this mode, because the
   * schema does not offer it. It is kept for one version and deleted in 3.17.0 —
   * removing a working path deserves its own review, not a ride inside this one.
   * @param {object} input - the tool arguments.
   * @returns {Promise<object>} the old result shape.
   */
  async #findCorpus(input) {
    const question = typeof input?.question === 'string' ? input.question.trim() : '';
    if (question === '') {
      throw new BusError('empty_query', 'mps_find needs a question to search the Session corpus for');
    }
    const limit = clampInteger(input.limit, this.config.findLimit, 1, 20);
    const sender = input.sender ?? {};
    const selfId = typeof sender.id === 'string' ? sender.id : undefined;
    const selfCwd = typeof sender.cwd === 'string' ? sender.cwd : undefined;
    const rows = await this.rows(input.signal);
    const byId = new Map(rows.map((row) => [row.sessionId, row]));
    const threadOf = new Map();
    if (selfId !== undefined) {
      for (const thread of this.ledger.threadsOf(selfId)) {
        const peer = thread.participants.find((id) => id !== selfId);
        if (peer !== undefined) threadOf.set(peer, thread);
      }
    }
    // Full-text search is an optional Host capability: the plugin must keep
    // working on a Host that does not mount the session-query backend.
    // A requirement knows which Sessions it touched; restricting the candidate
    // set to them turns "who should I ask" into "who worked on this task".
    const taskFilter = typeof input.task === 'string' && input.task.trim() !== ''
      ? this.taskLedger.get(input.task.trim())
      : undefined;
    const taskSessions = new Set();
    if (taskFilter !== undefined) {
      for (const id of [taskFilter.sessionId, taskFilter.assignee]) {
        if (typeof id === 'string' && id !== '') taskSessions.add(id);
      }
      for (const threadId of taskFilter.threadIds ?? []) {
        for (const id of this.ledger.thread(threadId)?.participants ?? []) taskSessions.add(id);
      }
      if (taskSessions.has(selfId)) taskSessions.delete(selfId);
    }
    const provider = this.ctx.get?.('sessionQuery');
    const searchable = provider !== undefined && typeof provider.searchSessions === 'function';
    let indexed = searchable;
    // Why the content index was unusable has to reach the caller: "全文索引
    // 不可用" alone tells them the ranking is a guess, not what to fix.
    let searchReason = searchable
      ? undefined
      : provider === undefined
        ? 'this Host exposes no `sessionQuery` service'
        : 'this Host\'s `sessionQuery` has no `searchSessions()`';
    let hits = [];
    if (searchable) {
      try {
        const page = await provider.searchSessions(
          { query: question, limit: Math.min(Math.max(limit * 3, 12), 60) },
          { signal: input.signal },
        );
        hits = Array.isArray(page?.items) ? page.items : [];
      } catch (error) {
        indexed = false;
        const detail = error instanceof Error ? error.message : String(error);
        searchReason = `content search failed: ${detail}`;
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-core: content search unavailable, falling back to metadata: ${detail}`);
        }
      }
    }
    const candidates = [];
    const seen = new Set();
    let matches = 0;
    for (const hit of hits) {
      const sessionId = hit?.header?.id;
      if (typeof sessionId !== 'string' || sessionId === selfId || seen.has(sessionId)) continue;
      const row = byId.get(sessionId);
      // Only Sessions the core can actually address are useful as a routing target.
      if (row === undefined || row.targetable !== true) continue;
      if (taskFilter !== undefined && !taskSessions.has(sessionId)) continue;
      seen.add(sessionId);
      matches += 1;
      if (candidates.length >= limit) continue;
      const match = hit.bestMatch ?? {};
      const matchedType = typeof match.type === 'string' ? match.type : undefined;
      candidates.push({
        sessionId,
        title: row.title,
        cwd: row.cwd,
        busy: row.running === true,
        live: hit.live === true,
        sameWorkspace: sameWorkspace(row.cwd, selfCwd),
        hasThread: threadOf.has(sessionId),
        snippet: cleanSnippet(match.snippet),
        matchedAt: typeof match.time === 'number' ? new Date(match.time).toISOString() : undefined,
        matchedType,
        why: matchedType === undefined ? '对话内容命中' : `对话内容命中（${matchedType}）`,
      });
    }
    let fallbackUsed = false;
    if (candidates.length === 0) {
      fallbackUsed = true;
      // No search backend, or nothing matched in content: rank what the metadata
      // can tell us so the caller still gets a shortlist instead of a dead end.
      const words = questionWords(question);
      const ranked = rows
        .filter((row) => row.sessionId !== selfId && row.targetable === true)
        .filter((row) => taskFilter === undefined || taskSessions.has(row.sessionId))
        .map((row) => ({ row, score: metadataScore(row, words) }))
        .sort((left, right) => right.score - left.score || right.row.updatedAt - left.row.updatedAt)
        .slice(0, limit);
      for (const entry of ranked) {
        candidates.push({
          sessionId: entry.row.sessionId,
          title: entry.row.title,
          cwd: entry.row.cwd,
          busy: entry.row.running === true,
          live: entry.row.agentAvailable === true,
          sameWorkspace: sameWorkspace(entry.row.cwd, selfCwd),
          hasThread: threadOf.has(entry.row.sessionId),
          why: entry.score > 0 ? '标题或工作目录命中' : '最近活跃（内容检索不可用）',
        });
      }
    }
    // Routing certainty is reported, never assumed. A single content match is a
    // clear answer; several matches, a metadata-only guess, or no match at all
    // are the caller's cue to put the choice in front of the user instead of
    // picking a Session (or creating one) on their own.
    const sure = indexed === true && fallbackUsed === false && matches === 1;
    const ambiguous = sure === false;
    let nextStep;
    if (candidates.length === 0) {
      nextStep = '没有可投递的候选：把问题交给用户确认该问哪个会话；不要自己挑一个，也不要 mps_new 新建会话。';
    } else if (indexed === true && fallbackUsed === true) {
      nextStep = '没有会话的对话真正讨论过这个问题，候选只是元数据猜测：把问题交给用户确认该问谁；不要自己挑，也不要 mps_new 新建会话。';
    } else if (indexed === false) {
      nextStep = '全文索引不可用，候选只按元数据排序：先用 mps_read 确认，或直接把选择交给用户；不要自己挑，也不要 mps_new 新建会话。';
    } else if (matches > 1 || candidates.length > 1) {
      nextStep = '有多个同等可能的候选：把候选连同命中片段交给用户选，不要自己决定问哪个。';
    } else {
      nextStep = '唯一明确候选：确认片段与问题对得上再 mps_send；对不上或不确定就问用户。';
    }
    return {
      query: question,
      ...taskFilter === undefined ? {} : { task: { taskId: taskFilter.taskId, title: taskFilter.title, status: taskFilter.status } },
      indexed,
      ...(searchReason === undefined ? {} : { searchNote: `全文索引不可用：${searchReason}` }),
      searched: rows.length,
      returned: candidates.length,
      candidates,
      ambiguous,
      nextStep,
      note: indexed
        ? '命中来自会话对话内容的全文索引；读取不会唤醒任何会话，确认后用 mps_send 提问。'
        : '全文索引不可用，候选按标题/工作目录/最近活跃度排序；建议先用 mps_read 确认再提问。',
    };
  }

  /** Normalize every visible Session into the row shape used by resolution and listing. */
  async rows(signal) {
    const result = await this.sessionsApi.list({}, signal);
    const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
    return items
      .filter((item) => item !== null && typeof item === 'object' && typeof item.sessionId === 'string')
      .map((item) => {
        const title = item.projections?.values?.title;
        const presetCell = item.projections?.values?.agentPreset
          ?? item.record?.rows?.agentPreset?.val
          ?? item.agentPreset
          ?? item.header?.agentPreset;
        const preset = typeof presetCell === 'string'
          ? presetCell
          : (presetCell !== null && typeof presetCell === 'object' && typeof presetCell.val === 'string' ? presetCell.val : undefined);
        // Every optional key is omitted when it has no value: 0.3.0-rc.2 refuses a
        // result carrying an explicit `undefined`, and these rows go straight into
        // `mps_list` / `mps_find` answers.
        const row = {
          sessionId: item.sessionId,
          ...(typeof title === 'string' && title.length > 0 ? { title } : {}),
          ...(typeof preset === 'string' ? { preset } : {}),
          ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
          running: item.running === true,
          agentAvailable: item.agentAvailable === true,
          blank: item.blank === true,
          ...(typeof item.parentSessionId === 'string' ? { parentSessionId: item.parentSessionId } : {}),
          ...(firstString(item.header?.parentSession, item.parentSessionId) ? { parentSession: firstString(item.header?.parentSession, item.parentSessionId) } : {}),
          delegationDepth: Number.isFinite(item.header?.delegationDepth)
            ? item.header.delegationDepth
            : (Number.isFinite(item.delegationDepth) ? item.delegationDepth : 0),
          ...(typeof item.origin === 'string' ? { origin: item.origin } : {}),
          isSubagent: item.origin === 'subagent',
          targetable: item.origin !== 'subagent',
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
        };
        row.searchText = [row.sessionId, row.title ?? '', row.cwd ?? ''].join('\n').toLowerCase();
        return row;
      });
  }

  /** Resolve the working directory (and registered workspace) a new Session should use. */
  async #resolveSpawnWorkspace(input) {
    const registry = this.workspacesApi;
    const listed = typeof registry?.list === 'function' ? registry.list() ?? [] : [];
    const workspaces = listed.map((item) => ({
      id: String(item?.id ?? ''),
      path: String(item?.path ?? ''),
      title: item?.title === undefined ? undefined : String(item.title),
    }));
    if (typeof input.workspace === 'string' && input.workspace.trim() !== '') {
      const outcome = resolveWorkspaceQuery(workspaces, input.workspace);
      if (outcome.ok) return { id: outcome.workspace.id, cwd: outcome.workspace.path };
      // Fall back to an explicit directory path that is simply not registered yet.
      if (isAbsolutePath(input.workspace)) return { id: undefined, cwd: input.workspace.trim() };
      throw new Error(`${outcome.message}. Registered workspaces: ${formatWorkspaces(workspaces)}`);
    }
    const explicitCwd = typeof input.cwd === 'string' && input.cwd.trim() !== '' ? input.cwd.trim() : undefined;
    if (explicitCwd !== undefined) {
      const registered = workspaces.find((item) => sameWorkspace(item.path, explicitCwd));
      return registered === undefined ? { id: undefined, cwd: explicitCwd } : { id: registered.id, cwd: registered.path };
    }
    const callerCwd = input.sender?.cwd;
    if (typeof callerCwd !== 'string' || callerCwd === '') {
      throw new Error('session-core: mps_new needs a workspace, a cwd, or a calling Session with a working directory');
    }
    const registered = workspaces.find((item) => sameWorkspace(item.path, callerCwd));
    return registered === undefined ? { id: undefined, cwd: callerCwd } : { id: registered.id, cwd: registered.path };
  }

  /** Append one audit record, never letting audit failure affect delivery. */
  async #audit(record) {
    if (!this.config.audit) return;
    // The home this core was built with, not whatever the process points at now
    // (and not `undefined` on a 0.3 host, which used to silence the audit log).
    const home = this.home;
    if (typeof home !== 'string' || home === '') return;
    const file = join(home, 'session-core', 'audit.jsonl');
    this.auditQueue = this.auditQueue
      .then(async () => {
        await mkdir(join(home, 'session-core'), { recursive: true });
        await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
      })
      .catch((error) => {
        if (typeof this.logger.warn === 'function') {
          this.logger.warn(`session-core: audit record could not be written: ${String(error)}`);
        }
      });
    await this.auditQueue;
  }
}

/**
 * How long the Host gets to answer "is this Session busy right now".
 *
 * The answer for the caller's own Session can only arrive once its current turn
 * ends — and that turn is the one this very tool call is running inside — so
 * waiting for it is a deadlock, not a slow call. Every busy question is raced
 * against this deadline; a late answer loses to the row we already hold, which
 * is what "a wrong idle is better than a listing that cannot be produced at
 * all" has to mean in code.
 */
const BUSY_ANSWER_TIMEOUT_MS = 1500;

/**
 * How many rows one listing asks the Host about at a time (3.6.2).
 *
 * Every row costs a `resolveAgent` plus an activity waterfall, and a page is 40
 * rows by default, so an unbounded `Promise.all` aims 80 questions at the Host at
 * once — from a tool that is usually called *because* the Host feels slow. Four
 * at a time keeps a page's wall-clock in seconds while leaving the Host room to
 * run the turns it is already running.
 */
const LIST_QUESTION_CONCURRENCY = 4;

/** Marks "the deadline won" — a value no Host answer can equal. */
const NO_ANSWER = Symbol('core/no-answer');

/**
 * Resolve `work`, or `fallback` when it takes longer than `ms`.
 *
 * The losing promise is still observed here (its rejection lands in the same
 * `finish`), so a Host that fails an hour later cannot surface as an unhandled
 * rejection after this call has already returned.
 *
 * The deadline timer is deliberately NOT unref'd: while a caller is waiting for
 * an answer it should be able to wait, and a Host that has nothing else to do
 * must not let the process drain out from under a pending listing.
 * @param {Promise<unknown>|unknown} work - the question put to the Host.
 * @param {number} ms - deadline in milliseconds.
 * @param {unknown} fallback - what to answer when the deadline wins.
 * @returns {Promise<unknown>} the answer, or the fallback.
 */
const answerWithin = (work, ms, fallback) => new Promise((resolve) => {
  let settled = false;
  const finish = (value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  const timer = setTimeout(() => finish(fallback), ms);
  Promise.resolve(work).then(finish, () => finish(fallback));
});

/**
 * Resolve `work`, or say that the deadline won, without swallowing a failure.
 *
 * [`answerWithin`] trades a late answer for a fallback value, which is right for
 * a listing ("a wrong idle beats no listing at all"). The delivery path cannot
 * do that: it has to tell "the Host answered", "the Host failed", and "the Host
 * never answered" apart, because only the first may be acted on. So this one
 * reports which of the three happened and never rejects — the losing promise is
 * still observed here, so a Host that fails after the deadline cannot surface as
 * an unhandled rejection once the caller has moved on.
 * Takes a thunk rather than a promise on purpose: `Promise.resolve(fn)` on a
 * function yields the function itself, so a call site that passes `() => call()`
 * to a value-taking helper silently "answers" with the thunk. Calling it inside
 * the promise chain also turns a synchronous throw into the same `error` outcome
 * as a rejection.
 * @param {() => Promise<unknown>|unknown} ask - the question put to the Host.
 * @param {number} ms - deadline in milliseconds.
 * @returns {Promise<{state: 'answer', value: unknown}|{state: 'error', error: unknown}|{state: 'timeout'}>} the outcome.
 */
const settleWithin = (ask, ms) => new Promise((resolve) => {
  let settled = false;
  const finish = (outcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(outcome);
  };
  const timer = setTimeout(() => finish({ state: 'timeout' }), ms);
  Promise.resolve().then(ask).then(
    (value) => finish({ state: 'answer', value }),
    (error) => finish({ state: 'error', error }),
  );
});

/**
 * Run `worker` over `items`, at most `limit` at a time.
 *
 * The listing asks the Host about every row on the page, and a page is 40 rows
 * by default. Unbounded, that is 40 concurrent `resolveAgent` calls plus 40
 * activity waterfalls aimed at a Host that is already the bottleneck — the exact
 * shape that turns "one slow listing" into "the Host stops answering everyone".
 * Order is preserved so the page comes back in the same order regardless of
 * which question finishes first.
 * @template T, R
 * @param {T[]} items - inputs, in the order the output must keep.
 * @param {number} limit - how many may run at once (at least 1).
 * @param {(item: T) => Promise<R>} worker - the per-item question.
 * @returns {Promise<R[]>} results in input order.
 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    for (;;) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Build the session-core core from plugin context.
 * @param {object} options - see {@link ChiefCore}.
 * @returns {ChiefCore} the core.
 */
export function createChiefCore(options) {
  return new ChiefCore(options);
}

/** The id a transcript event carries, wherever the Host put it (3.14.0). */
function eventMessageId(event) {
  return firstString(event?.id, event?.data?.id, event?.data?.message?.id, event?.data?.messageId);
}

/** Reduce one Session event to a transcript entry, or `undefined` for other events. */
function toTranscriptEntry(event) {
  if (event === null || typeof event !== 'object') return undefined;
  if (event.type === 'user/message') {
    const text = textOf(event.data?.content);
    if (text === '') return undefined;
    const envelope = parseEnvelope(text);
    return {
      role: 'user',
      time: event.time,
      text,
      viaBus: envelope !== undefined,
      ...envelope?.taskId === undefined ? {} : { taskId: envelope.taskId },
    };
  }
  if (event.type === 'assistant/message') {
    const text = textOf(event.data?.message?.content);
    if (text === '') return undefined;
    return { role: 'assistant', time: event.time, text, viaBus: false };
  }
  return undefined;
}

/** Join the text blocks of one content array. */
function textOf(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * The id a batch shows for one inbox entry.
 * @param {object} entry - inbox entry.
 * @returns {string} the bus message id, or the entry id when there is none.
 */
function entryIdOf(entry) {
  const busId = typeof entry?.busMessageId === 'string' ? entry.busMessageId : '';
  if (busId !== '') return busId;
  return typeof entry?.id === 'string' ? entry.id : '';
}

/** The body of one inbound message: the text a merge has to preserve. */
function messageBody(message) {
  return textOf(message?.content);
}

/** A key that ignores direction: two Sessions that interrupt each other are one pair. */
function pairKey(one, other) {
  return [one, other].sort().join('\u0000');
}

/** Number of user/assistant messages in an event window. */
function countMessages(events) {
  let count = 0;
  for (const event of events) if (event?.type === 'user/message' || event?.type === 'assistant/message') count += 1;
  return count;
}

/** Latest `session/title` in an event window. */
function titleOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'session/title' && typeof event.data?.title === 'string') return event.data.title;
  }
  return undefined;
}

/**
 * Read the Host's agent record for one Session without tripping Cordis' guard.
 *
 * `ctx.agents` is a Host service this plugin never declares in `inject`, so a
 * bare read throws `cannot get property "agents" without inject`. This runs from
 * the `turn/end` hook for every delivered turn, so that throw escaped as an
 * unhandled rejection and took the whole Host down with it. The read therefore
 * stays guarded, and `ctx.get()` — the non-throwing accessor — is the fallback.
 * An unreadable record only means "idleness unknown", which the caller treats as
 * "go ahead"; a fake host (unit tests) keeps using its own `ctx.agents` field.
 *
 * @param {object} ctx - plugin context.
 * @param {string} sessionId - Session to look up.
 * @returns {object|undefined} the agent record, when the Host exposes one.
 */
function readAgent(ctx, sessionId) {
  try {
    const direct = ctx?.agents;
    if (direct !== undefined) return direct?.get?.(sessionId);
  } catch {
    // Declared in `inject`? No — so Cordis refuses the plain read; try `get`.
  }
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined;
    return agents?.get?.(sessionId);
  } catch {
    return undefined;
  }
}

/**
 * Whether the target Agent is executing a turn right now.
 *
 * The live Agent record is authoritative: a Session row's `running` flag is a
 * snapshot that can already be stale when the message arrives. The answer only
 * shapes the receipt — a queued message waits for the turn either way.
 * Hosts and unit-test doubles that expose only the row fall back to it.
 * @param {object|undefined} agent - live Agent record, when the Host exposes one.
 * @param {object} target - resolved target row.
 * @returns {boolean} true when a turn is running.
 */
/** `mps_wait` window: default and ceiling, in seconds (3.9.1). */
/** Preset a stand-in Session runs with (3.10.0; `temp` since 3.18.0). */
const STAND_IN_PRESET = 'temp';
const DEFAULT_WAIT_SECONDS = 30;
const MAX_WAIT_SECONDS = 300;
/**
 * Inbox `source.kind` values that mean "a person is waiting to be read"
 * (3.14.2): a human typing, and another Session's `mps_send`. Everything else
 * the host generates on its own is not a backlog — see `#inboxBacklog`.
 */
/**
 * The Session line a `mps_find` hit carries (3.16.0).
 *
 * A hit is only useful if the reader can tell where it came from and who is
 * responsible, so the row's title, preset, workspace and leader travel with it.
 * A Session with no roster row is reported as such rather than filled in with
 * guesses.
 * @param {object|undefined} row - the roster row, when there is one.
 * @param {string} sessionId - the Session the hit came from.
 * @returns {object} the metadata a caller can act on.
 */
function describeSessionForFind(row, sessionId) {
  if (row === undefined) {
    return { sessionId, title: '', preset: '', cwd: '', leader: '', missing: 'no roster row for this Session' };
  }
  const leader = typeof row.leader === 'string' && row.leader !== '' ? row.leader : '';
  return {
    sessionId,
    title: typeof row.title === 'string' ? row.title : '',
    preset: typeof row.preset === 'string' ? row.preset : '',
    cwd: typeof row.cwd === 'string' ? row.cwd : '',
    leader,
    ...(leader === '' ? { missing: 'no leader recorded' } : {}),
  };
}

/**
 * One sentence saying what the search saw, and what it did not (3.16.0).
 *
 * "Nothing found" and "nothing scanned" must never read the same: the note
 * always states the files examined, the ones skipped, how many bytes were
 * decompressed, and — when a budget or the hit cap stopped the scan — that the
 * picture is partial.
 * @param {object} result - what `searchLedgers` returned.
 * @param {string} mode - the search mode.
 * @param {string} question - what was looked for.
 * @returns {string} the note.
 */
function findNote(result, mode, question) {
  const parts = [`mode=${mode}`, `"${question}"`, `${result.found} hit(s)`];
  if (result.withheld > 0) parts.push(`${result.withheld} of them not returned (limit)`);
  parts.push(`read ${result.scanned.files} of ${result.scanned.total} ledger(s)`);
  if (result.scanned.skipped > 0) parts.push(`${result.scanned.skipped} skipped`);
  if (result.scanned.tooLarge > 0) parts.push(`${result.scanned.tooLarge} too large to read`);
  if (result.scanned.unreadable > 0) parts.push(`${result.scanned.unreadable} unreadable`);
  parts.push(`${Math.round(result.scanned.bytes / 1024)} KB decompressed`);
  if (result.stopReason !== '') {
    parts.push(`stopped early (${result.stopReason}); the remaining ledgers were not searched`);
  }
  return parts.join(' · ');
}

const HUMAN_INBOX_KINDS = new Set(['user', 'agent-message']);

/**
 * One-line census of a target's inbox, for the backlog-bypass log line
 * (3.14.2). Counts everything it can see by `source.kind`, so a future report
 * of "the threshold fired on its own" comes with the numbers attached.
 * @param {object} agent - the live Agent.
 * @returns {string} e.g. `nextTurn: user=3 agent-message=1 clock=2 (human=4)`.
 */
function describeInboxCounts(agent) {
  const buckets = {};
  for (const bucket of ['nextTurn', 'nextStep']) {
    const list = agent?.inbox?.[bucket];
    if (!Array.isArray(list)) continue;
    const seen = new Map();
    for (const entry of list) {
      const kind = typeof entry?.source?.kind === 'string' ? entry.source.kind : '(none)';
      seen.set(kind, (seen.get(kind) ?? 0) + 1);
    }
    buckets[bucket] = [...seen.entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
      .map(([kind, n]) => `${kind}=${n}`).join(' ');
  }
  const human = Array.isArray(agent?.inbox?.nextTurn)
    ? agent.inbox.nextTurn.filter((entry) => HUMAN_INBOX_KINDS.has(entry?.source?.kind)).length
    : 0;
  const parts = Object.entries(buckets).map(([bucket, text]) => `${bucket}: ${text || '(empty)'}`);
  return `${parts.join(' · ') || 'no inbox'} (human=${human})`;
}

/**
 * The 2.x action names, mapped onto the 3.14.0 seven. The old names stay on
 * purpose (the user kept them; there is no delete version), and each maps onto
 * the identical code path, not onto a lookalike.
 */
const TASK_ACTION_ALIASES = Object.freeze({
  create: 'open',
  get: 'list',
  claim: 'report',
  update: 'report',
  set_timeout: 'report',
});

/**
 * Turn a `since` argument into epoch milliseconds (3.9.1).
 * @param {string|number|undefined} value - ISO stamp, epoch ms, or nothing.
 * @returns {number|undefined} epoch ms, or `undefined` when unusable.
 */
function sinceMoment(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * The newest message moment in a Session's event snapshot (3.9.1).
 *
 * Only `message` events count: a tool call or a step boundary is the Session
 * working, not the Session saying something new, and `mps_wait` is about
 * hearing the next thing the target says.
 * @param {object[]|undefined} events - `snapshotEvents()` output.
 * @returns {{at:number, id:string}|undefined} newest moment, or `undefined`.
 */
function lastMessageMoment(events) {
  if (!Array.isArray(events)) return undefined;
  let best;
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    const type = typeof event.type === 'string' ? event.type : '';
    if (!type.includes('message')) continue;
    const time = typeof event.time === 'number' ? event.time : Number.NaN;
    if (!Number.isFinite(time)) continue;
    if (best === undefined || time >= best.at) {
      // A `user/message` carries its id at `data.id`, an `assistant/message` at
      // `data.message.id`; both shapes must be read, or a wait that ends on an
      // inbound message reports an empty `lastMessageId`.
      best = { at: time, id: firstString(event.id, event.data?.id, event.data?.message?.id, event.data?.messageId) ?? '' };
    }
  }
  return best;
}

/**
 * One short pause that the caller's signal can cut short (3.9.1).
 * @param {number} ms - milliseconds.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<void>} resolves after the pause.
 */
function sleepFor(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      const error = new Error('the wait was cancelled');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const error = new Error('the wait was cancelled');
      error.name = 'AbortError';
      reject(error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function agentIsRunning(agent, target) {
  if (agent?.status === 'running') return true;
  if (agent?.status === 'idle' || agent?.status === 'cold') return false;
  return target.running === true;
}

/**
 * Tool names whose whole meaning is "do nothing for a while" (3.8.0).
 *
 * Deliberately one entry: a `sleep` call is a sleep by definition, so no argument
 * inspection is needed. Everything else has to prove itself — see
 * {@link shellCallIsPlainWait}.
 */
const SLEEP_TOOL_NAMES = new Set(['sleep']);

/** Tools whose argument is a shell command, and only a plain wait counts (3.8.0). */
const SHELL_TOOL_NAMES = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell']);

/**
 * Characters that turn a shell command into a program (3.8.0).
 *
 * `Start-Sleep -Seconds 30` is a sleep; `Start-Sleep -Seconds 30; cargo build` is
 * work that happens to start with a sleep, and a target inside it must not be cut.
 * Any redirection, pipe, background marker, subshell, command separator or
 * variable expansion means "this is more than a wait" — `Start-Sleep -Seconds $n`
 * has a duration this code cannot read, so it is work by definition.
 */
const SHELL_WORK_MARKERS = /[;|&<>`$]/u;

/** `Start-Sleep 30`, `Start-Sleep -Seconds 30`, `Sleep 30`, `[Threading.Thread]::Sleep(30000)`. */
const PLAIN_POWERSHELL_WAIT = /^(?:start-sleep\b.*|sleep\s+\d+(?:\.\d+)?|\[(?:system\.)?threading\.thread\]::sleep\s*\(\s*\d+(?:\.\d+)?\s*\))$/iu;

/** `timeout /t 30`, optionally `/nobreak`. */
const PLAIN_TIMEOUT_WAIT = /^timeout(?:\s+\.exe)?\s+\/t\s+\d+(?:\s+\/nobreak)?$/iu;

/**
 * Whether a shell command is nothing but a wait (3.8.0).
 *
 * Conservative by construction: a command this function cannot read is reported
 * as work. A missed detection only means the send waits as it did in 3.7.0; a
 * wrong detection would cut a turn that was doing something.
 * @param {unknown} command - the `command` argument of the tool call.
 * @returns {boolean} true only for a command whose entire content is a wait.
 */
function shellCallIsPlainWait(command) {
  if (typeof command !== 'string') return false;
  const text = command.trim();
  if (text === '' || /[\r\n]/u.test(text)) return false;
  if (SHELL_WORK_MARKERS.test(text)) return false;
  return PLAIN_POWERSHELL_WAIT.test(text) || PLAIN_TIMEOUT_WAIT.test(text);
}

/**
 * Whether one tool call is a sleep-style wait (3.8.0).
 * @param {string} name - tool name from the `tool/call` event.
 * @param {object} args - parsed tool arguments.
 * @returns {boolean} true when the call only sleeps.
 */
function callIsSleepStyle(name, args) {
  if (SLEEP_TOOL_NAMES.has(name)) return true;
  if (!SHELL_TOOL_NAMES.has(name)) return false;
  const command = args?.command ?? args?.script;
  return shellCallIsPlainWait(command);
}

/**
 * The toolCallId carried by a `tool/call` or `tool/result` event (3.8.0).
 *
 * The pair is written by the kernel as `tool/call` and `tool/result` events whose
 * `data.message.toolCallId` match (`dsh-tools/src/batch.ts` sets the call event
 * before dispatch and the result event after). Older shapes keep the id one level
 * up, so both are read.
 * @param {object} event - one durable event.
 * @returns {string} the id, or `''` when this event carries none.
 */
function eventToolCallId(event) {
  const data = event?.data;
  return firstString(data?.message?.toolCallId, data?.toolCallId);
}

/**
 * Whether the target's current turn is parked in a sleep-style wait (3.8.0).
 *
 * Reads one window — the live Agent's own event snapshot, no Host hop and no
 * polling — finds the last `tool/call`, and asks three questions: is it unpaired
 * (a paired call already finished), is it a sleep-style call, and did it start at
 * least `sleepDetectSeconds` ago? Only all three together count as sleeping.
 *
 * Known blind spots, all reported in the README: a `pwsh` waiting on an approval
 * prompt looks like a running turn, a deliberately slow build (`npm test`,
 * `cargo build`) is work by definition, and a child Session or a `run_code` inner
 * wait is invisible from the parent's event log.
 * @param {object} config - effective plugin configuration.
 * @param {object|undefined} agent - live target Agent.
 * @param {number} now - current epoch milliseconds.
 * @returns {boolean} true when the target is sleeping, not working.
 */
function sleepingOnWait(config, agent, now) {
  if (config.interruptOnSleep !== true) return false;
  const session = agent?.session;
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : undefined;
  if (!Array.isArray(events) || events.length === 0) return false;

  let callIndex = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'tool/call') {
      callIndex = index;
      break;
    }
  }
  if (callIndex < 0) return false;

  const call = events[callIndex];
  const callId = eventToolCallId(call);
  if (callId === '') return false;
  for (let index = callIndex + 1; index < events.length; index += 1) {
    const event = events[index];
    if (event?.type === 'tool/result' && eventToolCallId(event) === callId) return false;
  }

  const name = firstString(call.data?.name, call.data?.message?.name);
  if (!callIsSleepStyle(name, call.data?.arguments ?? call.data?.message?.arguments)) return false;

  const startedAt = typeof call.time === 'number' ? call.time : NaN;
  if (!Number.isFinite(startedAt)) return false;
  const age = now - startedAt;
  if (!(age >= config.sleepDetectSeconds * 1000)) return false;
  return true;
}

/**
 * Compose the delivery note.
 * @param {object} target - resolved target row.
 * @param {{sameWorkspace?: boolean, scopes?: string[], kind?: string, closing?: boolean, injected?: string}} [context] - delivery context.
 * @returns {string} one sentence per fact.
 */
function deliverNote(target, context = {}) {
  const parts = [];
  if (context.injected === 'duplicate') {
    parts.push('This exact message had already been delivered; the core recognised it and did not post it twice.');
  } else if (target.running === true) {
    parts.push('The target Session is running a turn; the message is queued and will be handled when that turn ends.');
  } else {
    parts.push('The target Session was idle or cold; it has been resumed and a new turn has been started with this message.');
  }
  if (context.closing === true) {
    parts.push('This message closed the thread: the target is not expected to answer, and the core no longer treats it as pending.');
  }
  if (context.sameWorkspace === true) {
    parts.push(
      context.scopes?.length > 0
        ? `The target shares your working directory; the write scope ${context.scopes.join(', ')} is in the message, keep your own writes out of it.`
        : 'The target shares your working directory and no write scope was given: say which paths are yours before either side edits.',
    );
  }
  return parts.join(' ');
}

/** Keep only usable, distinct write-scope entries. */
function normalizeScopes(scopes) {
  if (!Array.isArray(scopes)) return [];
  const seen = new Set();
  for (const scope of scopes) {
    if (typeof scope !== 'string') continue;
    const trimmed = scope.trim();
    if (trimmed === '') continue;
    seen.add(trimmed);
    if (seen.size >= 32) break;
  }
  return [...seen];
}

/** One-line candidate description for an error message. */
function formatCandidate(row) {
  const title = row.title === undefined || row.title === null ? '(untitled)' : row.title;
  return `${row.sessionId} "${title}"${row.cwd ? ` @ ${row.cwd}` : ''}`;
}

/** One-line workspace description for an error message. */
function formatWorkspaces(workspaces) {
  if (workspaces.length === 0) return '(none registered)';
  return workspaces.map((item) => `${item.title ?? '(untitled)'} @ ${item.path}`).join('; ');
}

/** Flatten one search-hit snippet into a single safe, bounded line. */
function cleanSnippet(text) {
  if (typeof text !== 'string') return undefined;
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat === '') return undefined;
  return flat.length > 240 ? `${flat.slice(0, 239)}…` : flat;
}

/** Split a question into lowercase search tokens, keeping CJK terms intact. */
function questionWords(question) {
  return question
    .toLowerCase()
    .split(/[\s,，。;；:：、!！?？()（）[\]【】"'“”‘’/\\|]+/)
    .filter((word) => word.length >= 2);
}

/** Rank one Session row by how much its metadata matches the question tokens. */
function metadataScore(row, words) {
  if (words.length === 0) return 0;
  const title = (row.title ?? '').toLowerCase();
  const cwd = (row.cwd ?? '').toLowerCase();
  const haystack = typeof row.searchText === 'string' ? row.searchText : `${title}\n${cwd}`;
  let score = 0;
  for (const word of words) {
    if (title.includes(word)) score += 3;
    else if (cwd.includes(word)) score += 2;
    else if (haystack.includes(word)) score += 1;
  }
  return score;
}

/** Clamp an optional integer option into `[min, max]` — 实现见 `./clamp.js`,这里只重导出给旧调用点。 */
export { clampInteger } from './clamp.js';

// 3.8.0: the sleep detector is pure enough to be tested on its own, without a
// Host, an Agent or a turn — the tests feed it fabricated event streams.
export { callIsSleepStyle, shellCallIsPlainWait, sleepingOnWait };

/** Whether a string is an absolute Windows or POSIX path. */
function isAbsolutePath(value) {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
}

/** Validate the path list of one write lease. */
function normalizeLeasePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new BusError('invalid_lease_paths', 'a write lease needs at least one path (file or directory) to claim');
  }
  if (paths.length > 20) {
    throw new BusError(
      'invalid_lease_paths',
      'a write lease may claim at most 20 paths; claim the common parent directory instead',
    );
  }
  return paths.map((path) => {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new BusError('invalid_lease_paths', 'every lease path must be a non-empty string');
    }
    return path.trim();
  });
}

/** Resolve the calling Session and workspace of one lease call. */
function leaseSender(sender) {
  const sessionId = typeof sender?.id === 'string' && sender.id !== '' ? sender.id : undefined;
  if (sessionId === undefined) {
    throw new BusError('no_sender', 'a write lease needs a calling Session so the workspace can tell owners apart');
  }
  const workspace = typeof sender?.cwd === 'string' && sender.cwd.trim() !== '' ? sender.cwd.trim() : undefined;
  if (workspace === undefined) {
    throw new BusError('no_workspace', 'a write lease needs the calling Session working directory');
  }
  return { sessionId, workspace };
}

/** Validate and normalize the attachment list of one delivery. */
function normalizeAttachments(attachments, senderCwd, limit, reject) {
  if (attachments === undefined) return [];
  if (!Array.isArray(attachments)) {
    reject('invalid_attachments', 'attachments must be an array of { path, sha256?, note? } objects');
  }
  if (attachments.length > limit) {
    reject('invalid_attachments', `at most ${limit} attachments are allowed`, { limit });
  }
  const normalized = [];
  for (const raw of attachments) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      reject('invalid_attachments', 'every attachment must be an object with a path');
    }
    const path = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (path === '') reject('invalid_attachments', 'every attachment needs a non-empty path');
    const note = typeof raw.note === 'string' && raw.note.trim() !== '' ? raw.note.trim().slice(0, 500) : undefined;
    let sha256;
    if (raw.sha256 !== undefined && raw.sha256 !== null) {
      if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.sha256.trim())) {
        reject('invalid_attachments', `attachment sha256 for "${path}" must be 64 hexadecimal characters`);
      }
      sha256 = raw.sha256.trim().toLowerCase();
    }
    const attachment = { path: attachmentPath(path, senderCwd) };
    if (sha256 !== undefined) attachment.sha256 = sha256;
    if (note !== undefined) attachment.note = note;
    normalized.push(attachment);
  }
  return normalized;
}

/** Resolve an attachment path against the sender's working directory. */
function attachmentPath(path, senderCwd) {
  if (isAbsolutePath(path)) return path;
  if (typeof senderCwd === 'string' && senderCwd !== '') return join(senderCwd, path);
  return path;
}

/** The Host's IANA time zone, when it can be determined safely. */
function safeTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Longest title, in code points, derived from a spawn message's first line. */
const SPAWN_TITLE_CHARS = 60;

/**
 * Derive a Session title from the first meaningful line of a spawn message.
 *
 * Only the first non-empty line is used: a spawn message is often a task brief
 * whose later lines would make a useless title. Leading Markdown decoration is
 * stripped so a heading reads as its text. The Host still normalizes and
 * truncates the value to its own byte budget.
 * @param {string} message - the first message body.
 * @returns {string} the title candidate, or '' when nothing visible was found.
 */
function spawnTitle(message) {
  if (typeof message !== 'string') return '';
  for (const raw of message.split(/\r?\n/)) {
    const line = raw
      .replace(/^#{1,6}\s*/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^[\u0000-\u001f\u007f]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (line !== '') return [...line].slice(0, SPAWN_TITLE_CHARS).join('').trim();
  }
  return '';
}

/**
 * Compose the first message of a stand-in Session (3.10.0; `temp` since 3.18.0).
 *
 * The stand-in starts cold, so the message has to carry everything: who is being
 * asked on whose behalf, the target's hand-off artifact (what that Session was
 * doing), the question verbatim, the read-only rule, and the shape of the answer.
 * @param {{artifact: string, message: string, sender: object|undefined, busyTarget: object}} input - hand-off facts.
 * @returns {string} the stand-in's first message.
 */
function composeStandInMessage({ artifact, message, sender, busyTarget }) {
  const asker = typeof sender?.title === 'string' && sender.title !== ''
    ? `${sender.title} <${sender.id ?? 'unknown'}>`
    : `<${sender?.id ?? 'unknown'}>`;
  const subject = typeof busyTarget?.title === 'string' && busyTarget.title !== ''
    ? `${busyTarget.title} <${busyTarget.sessionId}>`
    : `<${busyTarget?.sessionId ?? 'unknown'}>`;
  return [
    `【代答会话】会话 ${subject} 正在忙，这一条消息由你代答。`,
    '',
    artifact === '' ? '(没有可用的交接单：目标的账本读不出来。)' : artifact,
    '',
    `--- 待回答的消息（来自 ${asker}）---`,
    message,
    '---',
    '',
    '本会话是临时会话，仅用于回答消息，请勿执行其他任何操作。',
    typeof sender?.id === 'string' && sender.id !== ''
      // The id must be the real one: a stand-in told to send to a placeholder
      // answers into the void, and the asker waits forever.
      ? `答完用 \`mps_send({ to: '${sender.id}', kind: 'conclusion', closing: true })\` 回一条结论；`
      : '答完用 mps_send({ kind: "conclusion", closing: true }) 回一条结论（问你的会话要你自己在正文里写清）；',
    '若这个问题只有人能回答，用 `ask_user_question` 问用户。',
  ].join('\n');
}

/**
 * A short, readable name for a stand-in Session's title.
 * @param {{sessionId: string, title?: string}} target - the busy Session.
 * @returns {string} what the new Session is called.
 */
function standInTitle(target) {
  const title = typeof target?.title === 'string' ? target.title.trim() : '';
  if (title !== '') return title.length > 40 ? `${title.slice(0, 40)}…` : title;
  return String(target?.sessionId ?? '').slice(0, 12) || 'a busy Session';
}

/**
 * Build one identified, deeply frozen user-role message.
 *
 * This mirrors `createUserMessage()` from `@deepseek-ai/dsh-llm`: a fresh UUID
 * identity plus an immutable clone of `{role, content, source}`. A profile
 * plugin cannot import that package (it is not resolvable outside the DSH
 * installation), so the value shape is reproduced against the documented Agent
 * API (`Agent.followup()`).
 * @param {{text: string, source: object}} input - model-facing text and producer source.
 * @returns {object} immutable user message accepted by the Agent API.
 */
/**
 * Compose the single message a disposable `ask` Session receives.
 *
 * A side Session starts with nothing, so the envelope has to carry the whole
 * job: who asked, what about, which Session the answer concerns, and the one
 * rule that keeps the answer usable — answer it, do not re-ask it. Everything
 * else (transcript, task card, threads) is deliberately absent: the point of the
 * side Session is that the question costs the target's context nothing.
 * @param {object} input - ask facts.
 * @param {string} input.taskId - ask task id.
 * @param {string} input.prompt - the question itself.
 * @param {object} input.target - target Session row.
 * @param {string} input.selfId - asking Session.
 * @param {number} input.minutes - time limit.
 * @returns {string} the side Session's first message.
 */
function askEnvelope({ taskId, prompt, target, selfId, minutes }) {
  return [
    `[ask ${taskId}] 来自 ${selfId} 的一次提问，时限 ${minutes} 分钟。`,
    `关于会话：${target.sessionId}${target.title === undefined || target.title === null ? '' : ` "${target.title}"`}${target.cwd === undefined ? '' : ` cwd=${target.cwd}`}`,
    '',
    prompt,
    '',
    '规则：直接回答这个问题本身；不要复述提问，不要再去问提问方。你这一回合结束时的最后一条回答会作为答复原样回执给提问方，之后本会话会被归档。',
  ].join('\n');
}

/**
 * Compose the branch header: the message that stops a branch believing it is
 * still the main line.
 *
 * It states the three facts a fresh fork cannot infer — which Session it came
 * from, where it was cut, and what its own job is — and closes with the explicit
 * warning, because the failure being prevented is silent: a branch that reads its
 * inherited transcript as "what I was doing" and continues someone else's work.
 * @param {object} input - branch facts.
 * @param {string} input.parentId - source Session id.
 * @param {string|undefined|null} input.parentTitle - source Session title.
 * @param {number} input.boundary - inclusive cut seq.
 * @param {string} input.goal - the branch's own task, possibly empty.
 * @returns {string} the branch header message.
 */
function branchHeader({ parentId, parentTitle, boundary, goal }) {
  const lines = [
    `[branch] 你是从 ${parentId}${parentTitle === undefined || parentTitle === null ? '' : ` "${parentTitle}"`} 在 seq ${boundary} 分叉出来的分支会话。`,
    `分叉点之前的事件是继承来的历史，属于父会话；分叉点之后的一切才是你自己的。`,
    goal === '' ? '你的任务：尚未指定——等父会话或主脑用 mps_send 下发，不要自行接手父会话未完成的事。' : `父会话的意图：见上面的继承历史。你的任务：${goal}`,
    '不要以为自己在续父会话：不要替父会话做决定，不要重复它已经做完的事，有疑问就问派你出来的会话，而不是接着往下写。',
  ];
  return lines.join('\n');
}

/**
 * The last assistant text of one Session.
 *
 * Used to turn a finished `ask` turn into its answer. Read-only and defensive:
 * a Host without `deriveMessages` simply yields no answer, and the ask then
 * waits for its timeout instead of failing the turn that just ended.
 * @param {object} session - Session whose turn ended.
 * @returns {string} the answer text, or '' when there is none.
 */
function lastAssistantText(session) {
  if (typeof session?.deriveMessages !== 'function') return '';
  let messages;
  try {
    messages = session.deriveMessages();
  } catch {
    return '';
  }
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text !== '') return text;
  }
  return '';
}

function createInboundMessage({ text, source }) {
  return deepFreeze(structuredClone({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  }));
}

/**
 * Freeze a JSON-shaped value and every object nested inside it, in place.
 * @template T
 * @param {T} value - value to freeze.
 * @returns {T} the same value.
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/**
 * Whether a target reference means "the main Session of this workspace".
 * @param {string|undefined} reference - target reference.
 * @returns {boolean} true for the documented main aliases.
 */
function isMainReference(reference) {
  if (typeof reference !== 'string') return false;
  const value = reference.trim().toLowerCase();
  return value === 'main' || value === '@main' || value === 'main-session';
}

/**
 * First non-empty trimmed string among the candidates.
 * @param {...(string|undefined)} values - candidates in priority order.
 * @returns {string|undefined} the first non-empty value.
 */
/**
 * First 12 hex characters of a sha256 — enough to compare two snapshots.
 *
 * Module scope on purpose: the roster trace uses it, and a private static helper
 * is not reachable from an instance method by the class name when the class is
 * not called that (the first draft said `Core.#shortSha` and threw
 * `ReferenceError: Core is not defined` from inside the swallowed save path).
 * @param {string} text - the text to digest.
 * @returns {string} the short digest.
 */
function shortSha(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function firstString(...values) {  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return undefined;
}

/**
 * Render one attention as a message the main Session can relay.
 * @param {object} attention - attention view.
 * @param {object} sender - asking Session `{id, title}`.
 * @returns {string} the message body.
 */
function attentionMessage(attention, sender) {
  const lines = [
    `[attention ${attention.attentionId}] ${attention.question}`,
    `Task: ${attention.taskId}`,
  ];
  if (Array.isArray(attention.options) && attention.options.length > 0) {
    lines.push('Options:');
    for (const option of attention.options) lines.push(`- ${option}`);
  }
  if (attention.recommendation !== undefined) lines.push(`Recommendation: ${attention.recommendation}`);
  lines.push(`Asked by ${sender?.title ?? sender?.id ?? 'a dev Session'}.`);
  lines.push('Relay this question to the user unchanged; the user answers it in the web UI, and the task resumes once it is settled.');
  return lines.join('\n');
}
