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
 *   - `execute.after` is the PostToolUse hook, or PostToolUseFailure when the
 *     call failed. The callback never throws (a throw would surface as a
 *     host-level failure) and never mutates `result`/`error`, so the tool
 *     outcome is preserved; feedback reaches the model at its next step.
 *
 * Stop/SubagentStop live in `completion.ts`; the other events in `lifecycle.ts`.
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
import { registerCompletionHooks } from "./completion.ts";
import { registerLifecycleHooks } from "./lifecycle.ts";
import { PendingContext, SeenKeys, compileGroups, pickFeedback, runControl } from "./shared.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, isAbsolute } from "node:path";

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
  readonly tool_use_id?: string;
  /** PostToolUse only. */
  readonly tool_response?: unknown;
  /** PostToolUseFailure only. */
  readonly error?: string;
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
 * Run the matching hook groups for a lifecycle notification. Informational:
 * the host's notification lifecycle is never blocked,
 * nothing throws, and every individual result is collected for reporting.
 */
export async function dispatchNotification(groups: readonly HookGroup[], payload: NotificationPayload): Promise<PostOutcome> {
  return runAllInformational(groups, payload);
}

// ---------------------------------------------------------------- adapter ----

/**
 * Register the hooks for one tool event: PreToolUse maps to `execute.before`
 * (the only callback allowed to reject a call), PostToolUse and
 * PostToolUseFailure to `execute.after`, split by the call's status. `matcher`
 * is compiled against the tool name. An empty list registers nothing.
 *
 * After a call, a block reason or `additionalContext` goes to `pending`, which
 * the lifecycle step hook delivers to the model.
 */
export async function registerToolHooks(
  context: Context,
  event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure",
  groups: readonly HookGroup[],
  pending = new PendingContext(),
): Promise<{ dispose: () => Promise<void> }> {
  if (groups.length === 0) return { dispose: async () => {} };
  const match = compileGroups(groups);

  if (event === "PreToolUse") {
    return context.tool.hook("execute.before", async (input) => {
      const matching = match(input.tool);
      if (matching.length === 0) return;
      const payload: ToolPayload = {
        hook_event_name: event,
        session_id: input.sessionID,
        cwd: context.location.directory,
        tool_name: input.tool,
        tool_input: input.input,
        tool_use_id: input.id,
      };
      const decision = await dispatchPreToolUse(matching, payload);
      if (!decision.allowed) {
        throw new Error(decision.feedback !== "" ? decision.feedback : `PreToolUse hook blocked ${input.tool}`);
      }
    });
  }

  return context.tool.hook("execute.after", async (input) => {
    if ((input.status === "completed") !== (event === "PostToolUse")) return;
    const matching = match(input.tool);
    if (matching.length === 0) return;
    const payload: ToolPayload = {
      hook_event_name: event,
      session_id: input.sessionID,
      cwd: context.location.directory,
      tool_name: input.tool,
      tool_input: input.input,
      tool_use_id: input.id,
      ...(input.status === "completed" ? { tool_response: input.result } : { error: input.error.message }),
    };
    const outcome = await runControl(event, matching, payload);
    pending.add(input.sessionID, outcome.reason);
    pending.add(input.sessionID, outcome.context);
  });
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

  const match = compileGroups(groups);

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

    const matching = match(notificationType);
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
 * opts in. The opt-in is the user-level `~/.config/opencode/hooks-trust.json`,
 * which no repo ships: `{ "trustedProjects": ["<absolute path>", ...] }`. Hooks
 * run only when this plugin's current project (`context.location.directory`)
 * canonicalizes to the same path as one of the entries.
 *
 * The location is deliberately fixed: a plugin option could be set by the
 * project's own `opencode.jsonc`, letting a repo authorize itself.
 *
 * Limitations (documented in README "Trust"): anything able to write the user's
 * home can already run code, so this is a deliberate, explicit gate, not a
 * sandbox. It does not replace OpenCode's native permissions.
 */
function trustFilePath(): string {
  return join(homedir(), ".config", "opencode", "hooks-trust.json");
}

/** Resolve `p` to an absolute, symlink- and case-normalized real path. */
function canonicalize(p: string): string {
  return realpathSync.native(resolve(p));
}

/**
 * Read the trusted project paths. A missing file trusts nothing; an unreadable
 * or invalid one is reported and also trusts nothing (fail closed).
 */
function loadTrustedProjects(file: string): readonly string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") {
      console.error(`[opencode-hooks] could not read ${file}: ${(e as Error).message}`);
    }
    return [];
  }
  const projects = (raw as { trustedProjects?: unknown } | null)?.trustedProjects;
  if (!Array.isArray(projects) || !projects.every((p) => typeof p === "string" && isAbsolute(p))) {
    console.error(`[opencode-hooks] ${file}: 'trustedProjects' must be an array of absolute paths`);
    return [];
  }
  return projects;
}

/** True only when the current project directory is listed in the trust file. */
function isTrustedProject(context: Context, trustFile: string): boolean {
  const matches = (dir: string, project: string): boolean => {
    try {
      return canonicalize(dir) === canonicalize(project);
    } catch {
      return false; // Either path cannot be resolved (gone, etc.): no match.
    }
  };
  return loadTrustedProjects(trustFile).some((p) => matches(context.location.directory, p));
}

/**
 * Build a plugin object for `@opencode/plugin`'s `Plugin.define`. The setup
 * loads `.opencode/hooks.json` from the location directory (or the plugin
 * option `configPath` when given) and registers the configured
 * hooks. Invalid config is reported to stderr and yields no hooks; a missing
 * config registers none.
 *
 * Trust: hooks only execute when BOTH gates pass — (1) the project is listed in
 * the user-level `~/.config/opencode/hooks-trust.json`, and (2) the config file
 * exists
 * (`<project>/.opencode/hooks.json` or an explicit `configPath` option). Mere
 * file existence is never proof of authorization; `configPath` does not bypass
 * the trust gate. The installed `@opencode/plugin` SDK exposes no trust signal
 * beyond this, so the gate lives here and does not alter native OpenCode
 * permissions. See README "Trust".
 *
 * Registration is transactional: if one registration fails, the earlier ones are
 * disposed and the original error is preserved, so a partially activated plugin
 * never remains. Normal cleanup disposes every registration even when one of
 * them throws.
 */
export function createPlugin(): PluginSpec {
  return {
    id: "opencode-hooks",
    setup: async (context: Context) => {
      const configPath = resolveConfigPath(context);
      const trustFile = trustFilePath();
      if (!isTrustedProject(context, trustFile)) {
        // Untrusted project: register nothing, regardless of config contents.
        if (existsSync(configPath)) {
          console.error(`[opencode-hooks] hooks are disabled: ${context.location.directory} is not listed in 'trustedProjects' of ${trustFile}`);
        }
        return;
      }
      const loaded = loadConfigFile(configPath);
      if (!loaded.ok) {
        for (const err of loaded.errors) {
          console.error(`[opencode-hooks] ${err.path}: ${err.message}`);
        }
        return;
      }

      const registrations: Array<{ dispose: () => Promise<void> }> = [];
      const pending = new PendingContext();
      try {
        for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const) {
          registrations.push(await registerToolHooks(context, event, loaded.config.hooks[event] ?? [], pending));
        }
        const notification = await registerNotificationHooks(context, loaded.config.hooks.Notification ?? []);
        registrations.push(notification);
        const completion = await registerCompletionHooks(
          context,
          loaded.config.hooks.Stop ?? [],
          loaded.config.hooks.SubagentStop ?? [],
        );
        registrations.push(completion);
        registrations.push(await registerLifecycleHooks(context, loaded.config.hooks, pending));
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
