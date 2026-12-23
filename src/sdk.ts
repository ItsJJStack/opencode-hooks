/**
 * Thin OpenCode SDK integration for the Claude Code-compatible hooks plugin.
 *
 * Bridges the plugin's PreToolUse/PostToolUse semantics onto the OpenCode
 * plugin API (`@opencode/plugin`, version-matched to the CLI):
 *
 *   - `execute.before` is the PreToolUse hook. Rejecting (throwing) from it
 *     fails the tool call alone — that is the documented block lever
 *     ("Only execute.before may reject a call"). Exit code 2 maps to a throw;
 *     any other outcome lets the call through.
 *   - `execute.after` is the PostToolUse hook. It is informational only: the
 *     callback never throws (a throw would surface as a host-level failure)
 *     and never mutates `result`/`error`, so the tool outcome is preserved.
 *
 * The hook *dispatcher* below is plain, dependency-free logic (config groups,
 * matcher, payload, exit-code decision) so it can be tested without an SDK.
 * The adapter only wires it to `context.tool.hook` and the config loader.
 */

import type { Plugin as PluginModule } from "@opencode/plugin";

type Context = PluginModule.Context;
type PluginSpec = PluginModule.Plugin;
import type { HookConfig, HookGroup, ConfigError } from "./config.ts";
import { parseConfigFile } from "./config.ts";
import type { HookRunResult } from "./runner.ts";
import { runHook } from "./runner.ts";
import { compileMatcher } from "./matcher.ts";
import { readFileSync, realpathSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";

// ---------------------------------------------------------------- config ----

export interface LoadedConfig {
  readonly ok: boolean;
  readonly config: HookConfig;
  readonly errors: readonly ConfigError[];
}

/**
 * Load the hook config from a `.opencode/hooks.json`-style file. A missing
 * file (ENOENT) is a clean no-op (ok, empty config, no errors): the plugin
 * registers no hooks and the host session is unaffected. Any other read
 * failure (permission, is-a-directory, etc.) is reported as an error so the
 * caller surfaces it instead of silently skipping a broken config.
 */
export function loadConfigFile(path: string): LoadedConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOENT") return { ok: true, config: { hooks: {} }, errors: [] };
    return {
      ok: false,
      config: { hooks: {} },
      errors: [{ path, message: `could not read config: ${(e as Error).message}` }],
    };
  }
  return parseConfigFile(text);
}

// -------------------------------------------------------------- dispatcher --

export interface PreDecision {
  readonly allowed: boolean;
  /** Feedback carried in the block error message (stderr, then stdout). */
  readonly feedback: string;
  readonly results: readonly HookRunResult[];
}

export interface PostOutcome {
  readonly results: readonly HookRunResult[];
  readonly feedback: string;
}

/** The payload a hook command receives on stdin (Claude Code shape). */
export interface ToolPayload {
  readonly hook_event_name: string;
  readonly session_id: string;
  readonly cwd: string;
  readonly tool_name: string;
  readonly tool_input: unknown;
  /** PostToolUse only. */
  readonly tool_response?: unknown;
}

/**
 * Notification payload (Claude Code shape). Unlike the tool payloads there is
 * no tool name: `notification_type` is what a group's `matcher` is compiled
 * against.
 */
export interface NotificationPayload {
  readonly hook_event_name: "Notification";
  readonly session_id: string;
  readonly cwd: string;
  readonly notification_type: NotificationType;
  readonly message: string;
}

/**
 * Notification types this plugin can emit. Both come from verified events in
 * `@opencode/plugin@2.6.6`; `question_prompt` is an OpenCode-specific extension
 * (there is no Claude Code equivalent), since the SDK exposes interactive
 * prompts only as `form.created`.
 */
export const NOTIFICATION_TYPES = ["permission_prompt", "question_prompt"] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** The native SDK events that map onto a notification type. */
export const NOTIFICATION_EVENT_TYPES = ["permission.asked", "form.created"] as const;

/**
 * Completion payload (Claude Code shape). `Stop` and `SubagentStop` share this
 * shape; only `agent_type` is optional, because the SDK records a session's
 * agent as an optional field (`Session.Info.agent`). Every field here comes
 * from a verified `@opencode/plugin@2.6.6` declaration — see
 * `registerCompletionHooks` for the exact contract.
 */
export interface CompletionPayload {
  readonly hook_event_name: "Stop" | "SubagentStop";
  readonly session_id: string;
  readonly cwd: string;
  readonly agent_type?: string;
}

/**
 * Run the matching hook groups for a tool call, sequentially, collecting every
 * executed hook's individual result. Order is preserved: within a group hooks
 * run in config order, and groups run in config order. A blocking (exit 2) or
 * timed-out result stops the run (plugin policy: a timeout blocks PreToolUse,
 * mirroring Claude Code where a hung hook stalls the call); non-blocking
 * failures are captured and reported but do not stop the run.
 */
export async function dispatchPreToolUse(groups: readonly HookGroup[], payload: ToolPayload): Promise<PreDecision> {
  const results: HookRunResult[] = [];
  let feedback = "";
  let blocked = false;
  let index = 0;
  for (const group of groups) {
    for (const hook of group.hooks) {
      const result = await runHook(hook, index++, payload);
      results.push(result);
      if (result.outcome === "blocked" || result.outcome === "timeout") {
        feedback = pickFeedback(result);
        blocked = true;
        break;
      }
    }
    if (blocked) break;
  }
  return { allowed: !blocked, feedback, results };
}

/**
 * Run every hook of every group sequentially, collecting each individual result.
 * Informational: nothing throws, nothing stops early. Groups and hooks run in
 * config order, so callers get deterministic ordering.
 */
async function runAllInformational(groups: readonly HookGroup[], payload: unknown): Promise<PostOutcome> {
  const results: HookRunResult[] = [];
  let feedback = "";
  let index = 0;
  for (const group of groups) {
    for (const hook of group.hooks) {
      const result = await runHook(hook, index++, payload);
      results.push(result);
      if (result.outcome !== "success") feedback = pickFeedback(result);
    }
  }
  return { results, feedback };
}

/**
 * Run the matching hook groups for a completed tool call. Informational only:
 * every hook in every group runs to completion and each individual result is
 * collected, nothing throws and the tool result is never touched. Even an exit
 * 2 here does not stop the run — the tool already finished.
 */
export async function dispatchPostToolUse(groups: readonly HookGroup[], payload: ToolPayload): Promise<PostOutcome> {
  return runAllInformational(groups, payload);
}

/**
 * Run the matching hook groups for a lifecycle notification. Informational,
 * exactly like PostToolUse: the host's notification lifecycle is never blocked,
 * nothing throws, and every individual result is collected for reporting.
 */
export async function dispatchNotification(groups: readonly HookGroup[], payload: NotificationPayload): Promise<PostOutcome> {
  return runAllInformational(groups, payload);
}

/**
 * Pick the feedback text for a blocked/failed hook: stderr first (where Claude
 * Code hooks print their reason), then stdout. Empty when neither is present.
 */
function pickFeedback(result: HookRunResult): string {
  const err = result.stderr.trim();
  const out = result.stdout.trim();
  if (err !== "") return err;
  if (out !== "") return out;
  return result.error ?? "";
}
// ---------------------------------------------------------------- adapter ----

/**
 * Register the hooks for one event on an OpenCode plugin context: PreToolUse
 * maps to `execute.before` (the only callback allowed to reject a call),
 * PostToolUse to `execute.after` (informational, never throws). Only the
 * callback for `event` is registered — the other event gets no registration.
 * Returns a cleanup that disposes the registration.
 *
 * `groups` are the hook groups for one event; their `matcher` is compiled
 * against the tool name. An empty list registers nothing.
 */
export async function registerToolHooks(
  context: Context,
  event: "PreToolUse" | "PostToolUse",
  groups: readonly HookGroup[],
): Promise<{ dispose: () => Promise<void> }> {
  if (groups.length === 0) return { dispose: async () => {} };

  const compiled = groups.map((g) => ({
    group: g,
    matches: compileMatcher(g.matcher, g.matcherType ?? "regex"),
  }));

  const registration =
    event === "PreToolUse"
      ? await context.tool.hook("execute.before", async (input) => {
          const matching = compiled.filter((c) => c.matches(input.tool)).map((c) => c.group);
          if (matching.length === 0) return;
          const payload: ToolPayload = {
            hook_event_name: "PreToolUse",
            session_id: input.sessionID,
            cwd: context.location.directory,
            tool_name: input.tool,
            tool_input: input.input,
          };
          const decision = await dispatchPreToolUse(matching, payload);
          if (!decision.allowed) {
            throw new Error(decision.feedback !== "" ? decision.feedback : `PreToolUse hook blocked ${input.tool}`);
          }
        })
      : await context.tool.hook("execute.after", async (input) => {
          const matching = compiled.filter((c) => c.matches(input.tool)).map((c) => c.group);
          if (matching.length === 0) return;
          const payload: ToolPayload = {
            hook_event_name: "PostToolUse",
            session_id: input.sessionID,
            cwd: context.location.directory,
            tool_name: input.tool,
            tool_input: input.input,
            tool_response: input.status === "completed" ? input.result : { error: input.error.message },
          };
          await dispatchPostToolUse(matching, payload);
          // Informational only: never mutate result/error, never throw.
        });

  return {
    dispose: async () => {
      await registration.dispose();
    },
  };
}

/**
 * Bounded set of seen dedupe keys, evicting oldest-first on insert. Memory is
 * capped so a long session cannot grow this without limit.
 */
const MAX_SEEN_KEYS = 1000;

class SeenKeys {
  private keys = new Map<string, true>();
  /** Return true the first time a key is seen, false on every later delivery. */
  isNew(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.set(key, true);
    while (this.keys.size > MAX_SEEN_KEYS) {
      const oldest = this.keys.keys().next();
      if (oldest.done) break;
      this.keys.delete(oldest.value);
    }
    return true;
  }
}

/**
 * The stream shape this plugin consumes from `context.event.subscribe`.
 * Declared locally so the conditional types in the SDK's generic `subscribe`
 * do not have to be satisfied by hand; the cast happens once, at the boundary.
 */
interface NotificationStream {
  readonly subscribe: (options: { types: readonly string[]; signal?: AbortSignal }) => AsyncIterable<{ type: string; data: Record<string, unknown> }>;
}

/**
 * Register the Notification hooks for one project.
 *
 * One subscription covers both supported native events (`permission.asked`,
 * `form.created`); each arriving event is mapped to a notification type, its
 * groups are matched against that type, and the matching hooks run sequentially
 * in config order.
 *
 * Strictly informational, so this never calls `context.permission.reply` or any
 * form-reply API: it cannot approve a permission or answer a question. Events
 * are delivered when the request is *created*, not after any Claude Code-style
 * delay.
 *
 * Disposal aborts the subscription and waits for the loop to finish, so no hook
 * starts after cleanup begins. A subscription error or a hook failure is
 * reported to stderr and never becomes an unhandled rejection.
 */
export async function registerNotificationHooks(
  context: Context,
  groups: readonly HookGroup[],
): Promise<{ dispose: () => Promise<void> }> {
  if (groups.length === 0) return { dispose: async () => {} };

  const compiled = groups.map((g) => ({
    group: g,
    matches: compileMatcher(g.matcher, g.matcherType ?? "regex"),
  }));

  const controller = new AbortController();
  const seen = new SeenKeys();
  let disposed = false;
  let loop: Promise<void> | undefined;

  const consume = async (event: { type: string; data: Record<string, unknown> }): Promise<void> => {
    const mapped = notificationTypeFor(event.type, event.data);
    if (mapped === null) return; // unmapped or malformed: nothing to notify about
    const { notificationType, sessionId, requestId } = mapped;

    // Dedupe on event type + session + request id, so a redelivered event does
    // not re-run its hooks. Sessions stay isolated: the same request id under a
    // different session is a different notification.
    const key = `${event.type}:${sessionId}:${requestId}`;
    if (!seen.isNew(key)) return;

    const matching = compiled.filter((c) => c.matches(notificationType)).map((c) => c.group);
    if (matching.length === 0) return;

    const payload: NotificationPayload = {
      hook_event_name: "Notification",
      session_id: sessionId,
      cwd: context.location.directory,
      notification_type: notificationType,
      message: notificationMessage(event.type, event.data),
    };
    const outcome = await dispatchNotification(matching, payload);
    for (const result of outcome.results) {
      if (result.outcome !== "success") {
        console.error(`[opencode-hooks] ${notificationType} hook failed (${result.outcome}): ${result.error ?? pickFeedback(result)}`);
      }
    }
  };

  // Subscribe synchronously and let the error propagate: a failed subscription
  // must reach the caller so `createPlugin` can roll back the tool hooks it
  // already registered. Only errors raised *while consuming* are contained.
  const stream = (context as unknown as { event: NotificationStream }).event.subscribe({
    types: [...NOTIFICATION_EVENT_TYPES],
    signal: controller.signal,
  });

  const run = async (): Promise<void> => {
    try {
      for await (const event of stream) {
        // Stop dispatching as soon as cleanup begins, even mid-iteration.
        if (disposed) break;
        try {
          await consume(event);
        } catch (e) {
          console.error(`[opencode-hooks] notification handling failed: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      if (!disposed) console.error(`[opencode-hooks] notification subscription ended: ${(e as Error).message}`);
    }
  };

  loop = run(); // detached: setup must not wait for the event stream to end

  return {
    dispose: async () => {
      disposed = true;
      controller.abort();
      await loop;
    },
  };
}

// -------------------------------------------------------------- completion ----

/**
 * The shape this plugin consumes from `context.session.get`: `SessionInfo`
 * from `@opencode/client` (which mirrors `@opencode/schema`'s `Session.Info`).
 * Declared locally so the adapter boundary stays a single cast, like
 * `NotificationStream`. Only the fields the completion hooks actually read.
 */
interface SessionInfoLike {
  readonly id?: string;
  readonly parentID?: string;
  readonly agent?: string;
}

/** Session-domain surface this plugin consumes. One cast, same pattern as above. */
interface SessionDomainLike {
  readonly hook: (name: string, callback: (event: { sessionID: string }) => Promise<void>) => Promise<{ dispose: () => Promise<void> }>;
  readonly get: (input: { sessionID: string }) => Promise<SessionInfoLike>;
}

/** The experimental lifecycle hook this plugin binds to; see the contract notes in `registerCompletionHooks`. */
export const IDLE_HOOK_NAME = "experimental.idle";

/**
 * The session-hook surface `registerCompletionHooks` consumes from
 * `context.session.hook`, shaped exactly like the SDK's
 * `session.hook("experimental.idle", callback)` (`dist/promise/session.d.ts`).
 * The callback's input is the `SessionIdle` payload: `{ sessionID, background }`.
 */
interface CompletionSessionStream {
  readonly hook: (name: string, callback: (input: { sessionID: string; background: readonly unknown[] }) => Promise<void>) => Promise<{ dispose: () => Promise<void> }>;
  readonly get: (input: { sessionID: string }) => Promise<SessionInfoLike>;
}

/**
 * The durable session-execution events this plugin correlates
 * (`session.execution.started|succeeded|failed|interrupted`, see
 * `@opencode/client`'s generated types). Each carries a native `id` and a
 * `durable` envelope with `aggregateID`/`seq` — the round identity the
 * completion correlation uses. The session id is **not** an execution id.
 */
interface ExecutionEvent {
  readonly id: string;
  readonly type: string;
  readonly data: { sessionID: string };
  readonly durable?: { aggregateID: string; seq: number };
}

/**
 * Register the completion (`Stop` / `SubagentStop`) hooks for one project.
 *
 * Correlated completion (`@opencode/plugin@2.6.6`): a completion is only
 * dispatched when ALL of these hold, each observed through its own native
 * channel —
 *  1. a `session.execution.started` event was observed for the session (the
 *     execution **round**), identified by the event's native `id` plus its
 *     `durable.aggregateID`/`seq`. The session id is NOT an execution id, so
 *     two rounds in one session are distinguishable.
 *  2. the `experimental.idle` hook reported an **empty `background` array**
 *     for that round (background work still pending — e.g. a child session,
 *     a shell, a codemode job — suppresses the completion).
 *  3. a `session.execution.succeeded` event was observed for that round.
 *  4. `context.session.get({ sessionID })` classifies the session (root →
 *     `Stop`, child with `parentID` → `SubagentStop`); a failed lookup
 *     skips the completion rather than guessing.
 *  5. the succeeded event has not been processed before (redeliveries are
 *     deduplicated on the native event id, for every execution event type).
 *
 * `failed` / `interrupted` events invalidate the round: no dispatch. Idle
 * callbacks arrive **without** an event id, so they can only be attached to
 * the round currently open for that session; an idle with no open round, or a
 * succeeded with no recorded idle, cannot be correlated and is skipped with a
 * limitation reported to stderr. Timestamps and delays are never used to
 * guess correlation. The idle callback never runs hook commands itself — it
 * only records eligibility; the event stream drives dispatch, so a completion
 * is never executed from both native mechanisms.
 *
 * Informational only: a hook that exits 2 (or times out) is **not enforced** —
 * the SDK's only documented block lever is `execute.before` (the tool domain).
 * No synthetic messages are injected, no sessions are resumed, no model
 * requests are triggered. Exit 2 reports unsupported completion blocking;
 * other non-zero exits report failure; timeouts report timeout.
 *
 * `agent_type` comes from `SessionInfo.agent` (optional, so it is omitted when
 * absent). `cwd` comes from the plugin's own `context.location.directory`,
 * which is the project the hooks were configured against.
 *
 * Per-session state (open round, idle eligibility, classification) is bounded
 * (oldest evicted), and the seen-event dedupe set is bounded like the
 * Notification path's.
 *
 * Disposal aborts the subscription and waits for the loop to finish (so no
 * hook starts after cleanup begins), disposes the idle registration, and
 * clears all state. A subscription error propagates to the caller so
 * `createPlugin` can roll back; consume errors are contained.
 */
export async function registerCompletionHooks(
  context: Context,
  stopGroups: readonly HookGroup[],
  subagentStopGroups: readonly HookGroup[],
): Promise<{ dispose: () => Promise<void> }> {
  if (stopGroups.length === 0 && subagentStopGroups.length === 0) return { dispose: async () => {} };

  // Each event's groups are compiled against the event name they will be matched
  // with: a root session's completion is a `Stop`, a child session's is a
  // `SubagentStop`. Groups carry no event tag, so both lists are compiled here
  // and the dispatch selects by classification.
  const compiledStop = stopGroups.map((g) => ({
    group: g,
    matches: compileMatcher(g.matcher, g.matcherType ?? "regex"),
  }));
  const compiledSubagent = subagentStopGroups.map((g) => ({
    group: g,
    matches: compileMatcher(g.matcher, g.matcherType ?? "regex"),
  }));

  /** The execution round currently open for a session (set by `started`). */
  interface OpenRound {
    readonly id: string;
    readonly aggregateID: string;
    readonly seq: number;
  }
  /** Per-session correlation state. Bounded: oldest evicted on insert. */
  interface SessionState {
    round: OpenRound | undefined;
    /** Eligibility recorded by the idle hook for the open round. */
    idle: { emptyBackground: boolean } | undefined;
  }

  const states = new BoundedCache<string, SessionState>(256);
  const cache = new BoundedCache<string, SessionInfoLike>(256);
  const seen = new SeenKeys();

  /**
   * Look up a session's completion state WITHOUT allocating. Only a valid
   * `session.execution.started` event may create state (see `consume`): a
   * succeeded/failed/interrupted event for an unknown session, or an idle with
   * no open round, must not insert an entry — otherwise unmatched events could
   * evict an active execution round from the bounded cache.
   */
  const peekState = (sessionId: string): SessionState | undefined => states.get(sessionId);

  /** Allocate (or reuse) the session's state. Called only for `started`. */
  const stateFor = (sessionId: string): SessionState => {
    let state = states.get(sessionId);
    if (state === undefined) {
      state = { round: undefined, idle: undefined };
      states.set(sessionId, state);
    }
    return state;
  };

  const classify = async (sessionId: string): Promise<{ isChild: boolean; agent?: string } | null> => {
    let info: SessionInfoLike | undefined = cache.get(sessionId);
    if (info === undefined) {
      try {
        info = await (context as unknown as { session: SessionDomainLike }).session.get({ sessionID: sessionId });
      } catch {
        // A failed lookup (session gone, transport error) must not crash the
        // completion path, and must NOT silently dispatch Stop — we have no
        // classification, so skip.
        return null;
      }
      cache.set(sessionId, info);
    }
    return { isChild: info.parentID !== undefined && info.parentID !== null, agent: info.agent };
  };

  const dispatch = async (sessionId: string): Promise<void> => {
    const classification = await classify(sessionId);
    if (classification === null) return; // unclassified: skip, do not dispatch

    const { isChild, agent } = classification;
    const eventName = isChild ? "SubagentStop" : "Stop";
    const matching = (isChild ? compiledSubagent : compiledStop).filter((c) => c.matches(eventName)).map((c) => c.group);
    if (matching.length === 0) return;

    const payload: CompletionPayload = {
      hook_event_name: eventName,
      session_id: sessionId,
      cwd: context.location.directory,
      ...(agent !== undefined ? { agent_type: agent } : {}),
    };

    const outcome = await dispatchCompletion(matching, payload);

    // Informational reporting only — never inject, resume, or trigger.
    for (const result of outcome.results) {
      if (result.outcome === "success") continue;
      if (result.outcome === "blocked") {
        console.error(
          `[opencode-hooks] ${eventName} hook exited 2 for ${sessionId}: completion blocking is unsupported by the OpenCode SDK — the session is not stopped or continued.`,
        );
      } else if (result.outcome === "timeout") {
        console.error(`[opencode-hooks] ${eventName} hook timed out for ${sessionId}: the hook was killed; the session is not blocked.`);
      } else {
        console.error(`[opencode-hooks] ${eventName} hook failed (${result.outcome}): ${result.error ?? pickFeedback(result)}`);
      }
    }
  };

  /**
   * Validate one execution event frame and report what is missing. Returns
   * null (with a limitation reported) when the frame cannot be used.
   */
  const parseExecutionEvent = (event: ExecutionEvent): { id: string; type: string; sessionId: string; aggregateID: string; seq: number } | null => {
    if (typeof event.id !== "string" || event.id === "") {
      console.error(`[opencode-hooks] completion: skipped a ${event.type ?? "session.execution"} event with no native id — correlation requires the event id.`);
      return null;
    }
    if (typeof event.data?.sessionID !== "string" || event.data.sessionID === "") {
      console.error(`[opencode-hooks] completion: skipped a ${event.type} event with no session id.`);
      return null;
    }
    const aggregateID = event.durable?.aggregateID;
    const seq = event.durable?.seq;
    if (typeof aggregateID !== "string" || typeof seq !== "number") {
      console.error(`[opencode-hooks] completion: skipped a ${event.type} event without a durable aggregate id/sequence — round identity requires both.`);
      return null;
    }
    return { id: event.id, type: event.type, sessionId: event.data.sessionID, aggregateID, seq };
  };

  const consume = async (event: ExecutionEvent): Promise<void> => {
    const parsed = parseExecutionEvent(event);
    if (parsed === null) return;
    const { id, type, sessionId, aggregateID, seq } = parsed;

    // Dedupe redelivered execution events (started included) on the native id.
    if (!seen.isNew(id)) return;

    // Only `session.execution.started` may allocate new completion state: a
    // succeeded/failed/interrupted event for a session with no open round cannot
    // correlate, and must not create a cache entry that could evict an active
    // execution round from the bounded state cache.
    if (type === "session.execution.started") {
      const state = stateFor(sessionId);
      if (state.round !== undefined) {
        // A round is already open without a completion event: the delivery is
        // out of order or two executions overlap. Ambiguous — skip, do not guess.
        console.error(
          `[opencode-hooks] completion: skipped ${type} for ${sessionId} while a previous execution round (${state.round.id}) is still open — out-of-order delivery; the completion is not dispatched.`,
        );
        return;
      }
      state.round = { id, aggregateID, seq };
      state.idle = undefined;
      return;
    }

    // Every other event type must already have a session state (from a prior
    // `started`); otherwise there is nothing to correlate and no entry to create.
    // A succeeded for a session with no state (never started, or its state was
    // evicted under capacity pressure) cannot be correlated — report the same
    // limitation the allocated-state path produced, without allocating.
    const state = peekState(sessionId);
    if (type === "session.execution.succeeded" && state === undefined) {
      console.error(
        `[opencode-hooks] completion: skipped ${type} for ${sessionId} — no matching execution round was observed (out-of-order delivery); the completion is not dispatched.`,
      );
      return;
    }
    if (state === undefined) return;

    if (type === "session.execution.failed" || type === "session.execution.interrupted") {
      // The round is invalidated: no completion may fire for it.
      if (state.round !== undefined) {
        state.round = undefined;
        state.idle = undefined;
      }
      return;
    }

    if (type === "session.execution.succeeded") {
      if (state.round === undefined) {
        // Succeeded without an observed started (or the round was already
        // invalidated): cannot correlate — skip with a limitation.
        console.error(
          `[opencode-hooks] completion: skipped ${type} for ${sessionId} — no matching execution round was observed (out-of-order delivery); the completion is not dispatched.`,
        );
        return;
      }
      if (state.idle === undefined) {
        // No idle callback recorded for this round: the idle hook did not run
        // (or its frame was lost). Suppress — do not guess.
        console.error(
          `[opencode-hooks] completion: skipped ${type} for ${sessionId} — no idle callback was recorded for the open round; background state is unknown, so the completion is not dispatched.`,
        );
        return;
      }
      if (!state.idle.emptyBackground) {
        // Background work was still pending (child session, shell, codemode
        // job): suppress until it finishes and the session goes idle again.
        return;
      }
      // All five conditions hold: dispatch once, then close the round.
      const round = state.round;
      state.round = undefined;
      state.idle = undefined;
      await dispatch(sessionId);
      // The round is closed; if the dispatch threw, the error is contained by
      // the consume loop below and the round stays closed.
    }
  };

  const controller = new AbortController();
  let disposed = false;
  let loop: Promise<void> | undefined;

  // Subscribe synchronously and let the error propagate: a failed subscription
  // must reach the caller so `createPlugin` can roll back the registrations it
  // already made. Only errors raised *while consuming* are contained.
  const stream = (context as unknown as { event: ExecutionEventStream }).event.subscribe({
    types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    signal: controller.signal,
  });

  const run = async (): Promise<void> => {
    try {
      for await (const event of stream) {
        if (disposed) break;
        try {
          await consume(event);
        } catch (e) {
          console.error(`[opencode-hooks] completion handling failed: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      if (!disposed) console.error(`[opencode-hooks] completion subscription ended: ${(e as Error).message}`);
    }
  };

  loop = run(); // detached: setup must not wait for the event stream to end

  // The idle hook records eligibility for the round currently open for the
  // session. It never runs hook commands itself: dispatch is driven only by
  // `session.execution.succeeded` above, so a completion is never executed
  // from both native mechanisms.
  const registration = await (context as unknown as { session: CompletionSessionStream }).session.hook(IDLE_HOOK_NAME, async (input) => {
    const sessionId = typeof input.sessionID === "string" ? input.sessionID : null;
    if (sessionId === null) return; // malformed idle frame: nothing to record
    // An idle never allocates state: it can only attach eligibility to a round
    // a prior `started` opened. No open round (or no state at all) means it
    // cannot be correlated — report the limitation, do not create a cache entry.
    const state = peekState(sessionId);
    if (state?.round === undefined) {
      console.error(
        `[opencode-hooks] completion: idle for ${sessionId} arrived with no open execution round — the background state cannot be correlated, so the completion is not dispatched.`,
      );
      return;
    }
    const background = Array.isArray(input.background) ? input.background : null;
    state.idle = { emptyBackground: background !== null && background.length === 0 };
  });

  return {
    dispose: async () => {
      disposed = true;
      controller.abort();
      await loop;
      await registration.dispose();
      states.clear();
      cache.clear();
    },
  };
}

/** The event-stream surface `registerCompletionHooks` consumes; one cast, same pattern as `NotificationStream`. */
interface ExecutionEventStream {
  readonly subscribe: (options: { types: readonly string[]; signal?: AbortSignal }) => AsyncIterable<ExecutionEvent>;
}

/**
 * Run the matching hook groups for a session completion. Informational, exactly
 * like PostToolUse and Notification: nothing throws, nothing blocks the
 * lifecycle, every individual result is collected for reporting.
 */
export async function dispatchCompletion(groups: readonly HookGroup[], payload: CompletionPayload): Promise<PostOutcome> {
  return runAllInformational(groups, payload);
}

/**
 * A bounded LRU-ish cache: on insert, the oldest key is evicted once the cap is
 * exceeded. Used for the per-session classification cache so a long session
 * cannot grow it without limit.
 */
class BoundedCache<K, V> {
  private map = new Map<K, V>();
  private cap: number;
  constructor(cap: number) {
    this.cap = cap;
  }
  get(key: K): V | undefined {
    return this.map.get(key);
  }
  set(key: K, value: V): void {
    this.map.set(key, value);
    while (this.map.size > this.cap) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }
  clear(): void {
    this.map.clear();
  }
}

/**
 * Map a native SDK event onto a Claude Code notification. Returns null when the
 * event carries no usable request (malformed payload), so a bad frame is
 * skipped rather than crashing the stream.
 *
 *   `permission.asked` -> `permission_prompt`
 *   `form.created`     -> `question_prompt`   (OpenCode-specific extension)
 */
function notificationTypeFor(
  eventType: string,
  data: Record<string, unknown>,
): { notificationType: NotificationType; sessionId: string; requestId: string } | null {
  if (eventType === "permission.asked") {
    const requestId = typeof data.id === "string" ? data.id : null;
    const sessionId = typeof data.sessionID === "string" ? data.sessionID : null;
    if (requestId === null || sessionId === null) return null;
    return { notificationType: "permission_prompt", sessionId, requestId };
  }
  if (eventType === "form.created") {
    const form = data.form as Record<string, unknown> | undefined;
    const requestId = typeof form?.id === "string" ? form.id : null;
    const sessionId = typeof form?.sessionID === "string" ? form.sessionID : null;
    if (requestId === null || sessionId === null) return null;
    return { notificationType: "question_prompt", sessionId, requestId };
  }
  return null;
}

/**
 * Human-readable notification text, built only from fields the SDK actually
 * delivers. Never includes tool input/output bodies beyond the request's own
 * summary fields.
 */
function notificationMessage(eventType: string, data: Record<string, unknown>): string {
  if (eventType === "permission.asked") {
    const action = typeof data.action === "string" ? data.action : "";
    const resources = Array.isArray(data.resources) ? data.resources.map((r) => String(r)) : [];
    const message = typeof data.message === "string" ? data.message : "";
    const parts = [action, resources.join(", ")].filter((s) => s !== "");
    const base = parts.join(": ");
    return message !== "" ? (base === "" ? message : `${base} — ${message}`) : base;
  }
  const form = data.form as Record<string, unknown> | undefined;
  const title = typeof form?.title === "string" ? form.title : "";
  return title;
}

/**
 * Explicit trusted activation gate.
 *
 * A project-local `hooks.json` must NOT activate command execution by mere
 * existence: a repo that merely contains the file is untrusted until the user
 * opts in. The opt-in is the env var `OPENCODE_HOOKS_TRUSTED_PROJECT` (the
 * canonical name under the `@itsjjstack/opencode-hooks` identity), a value the
 * user controls outside the project (set in the shell/host env, not in any file
 * the repo ships). It holds an absolute path identifying the authorized
 * project. Hooks run only when this plugin's current project
 * (`context.location.directory`) canonicalizes to the same path as the env var.
 *
 * The previous name `OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT` is kept as a
 * deprecated compatibility alias. When BOTH are set, the canonical one wins;
 * if the two disagree (different values) the gate FAILS CLOSED — neither value
 * authorizes, so a stale/conflicting pair can never silently activate hooks.
 *
 * Limitations (documented in README "Trust"): the env var is only as trustworthy
 * as the environment that sets it — anything able to set the process env can
 * already run code, so this is a deliberate, explicit gate, not a sandbox. It
 * does not replace OpenCode's native permissions.
 */
const TRUST_ENV_VAR = "OPENCODE_HOOKS_TRUSTED_PROJECT";
/** Deprecated compatibility alias for the canonical trusted-project env var. */
const TRUST_ENV_VAR_DEPRECATED = "OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT";

/** Resolve `p` to an absolute, symlink- and case-normalized real path. */
function canonicalize(p: string): string {
  return realpathSync.native(resolve(p));
}

/**
 * Resolve the trusted-project opt-in from the environment. Returns the
 * authorized absolute path, or `null` when the project is not trusted:
 *
 * - canonical `OPENCODE_HOOKS_TRUSTED_PROJECT` wins when it is a non-empty
 *   absolute path;
 * - the deprecated `OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT` alias is honored
 *   only when the canonical var is absent or empty;
 * - when BOTH vars are set to DIFFERENT values (after trimming), the gate
 *   fails closed and returns `null` — a conflicting pair never authorizes;
 * - a missing, empty, or non-absolute value yields `null` (untrusted).
 */
function resolveTrustedProject(): string | null {
  const read = (name: string): string | undefined => {
    const raw = process.env[name];
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed === "" ? undefined : trimmed;
  };
  const canonical = read(TRUST_ENV_VAR);
  const legacy = read(TRUST_ENV_VAR_DEPRECATED);
  if (canonical !== undefined && legacy !== undefined && canonical !== legacy) {
    // Conflicting values: fail closed. Report so a stale pair is diagnosable.
    console.error(`[opencode-hooks] ${TRUST_ENV_VAR} and ${TRUST_ENV_VAR_DEPRECATED} are set to different values — refusing to trust the project (fail closed).`);
    return null;
  }
  const authorized = canonical ?? legacy;
  if (authorized === undefined) return null;
  if (!isAbsolute(authorized)) return null; // must be absolute; no CWD-relative tricks
  return authorized;
}

/**
 * Return true only when the project is explicitly trusted via the env var and
 * the current project directory matches the authorized absolute path. A missing
 * or non-absolute env value, a conflicting pair of env values, or a mismatch
 * yields false (untrusted).
 */
function isTrustedProject(context: Context): boolean {
  const authorized = resolveTrustedProject();
  if (authorized === null) return false;
  try {
    const projectDir = context.location.directory;
    return canonicalize(projectDir) === canonicalize(authorized);
  } catch {
    // Either path cannot be resolved (not a dir, gone, etc.): treat as untrusted.
    return false;
  }
}

/**
 * Build a plugin object for `@opencode/plugin`'s `Plugin.define`. The setup
 * loads `.opencode/hooks.json` from the location directory (or the plugin
 * option `configPath` when given) and registers the PreToolUse/PostToolUse
 * hooks. Invalid config is reported to stderr and yields no hooks; a missing
 * config registers none.
 *
 * Trust: hooks only execute when BOTH gates pass — (1) the project is explicitly
 * trusted via `OPENCODE_HOOKS_TRUSTED_PROJECT` (or the deprecated
 * `OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT` alias, when they do not conflict)
 * matching the current project, and (2) the config file exists at a location
 * the user controls
 * (`<project>/.opencode/hooks.json` or an explicit `configPath` option). Mere
 * file existence is never proof of authorization; `configPath` does not bypass
 * the trust gate. The installed `@opencode/plugin` SDK exposes no trust signal
 * beyond this, so the gate lives here and does not alter native OpenCode
 * permissions. See README "Trust".
 *
 * Registration is transactional: if the second registration fails, the first is
 * disposed and the original error is preserved, so a partially activated plugin
 * never remains. Normal cleanup disposes every registration even when one of
 * them throws.
 */
export function createPlugin(): PluginSpec {
  return {
    id: "opencode-hooks",
    setup: async (context: Context) => {
      if (!isTrustedProject(context)) {
        // Untrusted project: register nothing, regardless of config contents.
        return;
      }
      const configPath = resolveConfigPath(context);
      const loaded = loadConfigFile(configPath);
      if (!loaded.ok) {
        for (const err of loaded.errors) {
          console.error(`[opencode-hooks] ${err.path}: ${err.message}`);
        }
        return;
      }

      const registrations: Array<{ dispose: () => Promise<void> }> = [];
      let before: { dispose: () => Promise<void> } | undefined;
      try {
        // Register PreToolUse first; roll it back if PostToolUse registration fails.
        before = await registerToolHooks(context, "PreToolUse", loaded.config.hooks.PreToolUse ?? []);
        registrations.push(before);
        const after = await registerToolHooks(context, "PostToolUse", loaded.config.hooks.PostToolUse ?? []);
        registrations.push(after);
        const notification = await registerNotificationHooks(context, loaded.config.hooks.Notification ?? []);
        registrations.push(notification);
        const completion = await registerCompletionHooks(
          context,
          loaded.config.hooks.Stop ?? [],
          loaded.config.hooks.SubagentStop ?? [],
        );
        registrations.push(completion);
      } catch (registrationError) {
        // Dispose whatever we managed to register, preserving the original error.
        await disposeAll(registrations);
        throw registrationError;
      }

      return async () => {
        await disposeAll(registrations);
      };
    },
  };
}

/**
 * Dispose every registration, attempting all of them even when one throws, and
 * rethrow the first disposal error once the rest have been attempted.
 */
async function disposeAll(registrations: readonly { dispose: () => Promise<void> }[]): Promise<void> {
  const errors: unknown[] = [];
  for (const reg of registrations) {
    try {
      await reg.dispose();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length > 0) throw errors[0];
}

function resolveConfigPath(context: Context): string {
  const opt = context.options as { configPath?: string };
  if (typeof opt.configPath === "string" && opt.configPath.trim() !== "") return opt.configPath;
  return `${context.location.directory}/.opencode/hooks.json`;
}
