/**
 * Session lifecycle hooks: context injection (SessionStart, SubagentStart,
 * UserPromptSubmit), PreCompact, PermissionRequest, and the informational
 * events read from the OpenCode event bus.
 *
 * An error thrown from a session or permission hook fails the user's turn, so
 * only a deliberate block may throw; everything else is reported to stderr.
 */

import type { Plugin as PluginModule } from "@opencode/plugin";
import { basename } from "node:path";
import type { HookConfig, HookEvent } from "./config.ts";
import { BoundedCache, PendingContext, SeenKeys, compileGroups, runControl, type Registration } from "./shared.ts";

type Context = PluginModule.Context;
type Hooks = HookConfig["hooks"];
type Data = Record<string, unknown>;

interface SessionMessageLike {
  readonly id: string;
  readonly type: string;
  readonly status?: string;
}

interface LifecycleSession {
  readonly hook: (name: string, callback: (event: any) => Promise<void>) => Promise<Registration>;
  readonly get: (input: { sessionID: string }) => Promise<{ parentID?: string; agent?: string; title?: string }>;
  readonly context: (input: { sessionID: string }) => Promise<readonly SessionMessageLike[]>;
}

const sessionOf = (context: Context): LifecycleSession => (context as unknown as { session: LifecycleSession }).session;

const report = (event: string, e: unknown): void => {
  console.error(`[opencode-hooks] ${event} handling failed: ${(e as Error).message}`);
};

async function disposeEach(registrations: readonly Registration[]): Promise<void> {
  const settled = await Promise.allSettled(registrations.map((r) => r.dispose()));
  const failed = settled.find((s) => s.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

/** Register several hooks as one unit: if one fails, the earlier ones are disposed. */
async function registerAll(steps: ReadonlyArray<() => Promise<Registration>>): Promise<Registration> {
  const registrations: Registration[] = [];
  try {
    for (const step of steps) registrations.push(await step());
  } catch (e) {
    await disposeEach(registrations).catch((d) => report("rollback", d));
    throw e;
  }
  return { dispose: () => disposeEach(registrations) };
}

/**
 * SessionStart, SubagentStart and UserPromptSubmit, plus delivery of the text
 * tool hooks leave in `pending`. Injected text is recorded by
 * `experimental.step`, which runs before each model step and before the pending
 * prompt enters the history. The step's `first` flag is per turn, not per
 * session, so the sessions already started are tracked here.
 */
export async function registerContextHooks(context: Context, hooks: Hooks, pending = new PendingContext()): Promise<Registration> {
  const startGroups = hooks.SessionStart ?? [];
  const subagentGroups = hooks.SubagentStart ?? [];
  const promptGroups = hooks.UserPromptSubmit ?? [];
  const toolGroups = (hooks.PostToolUse ?? []).length + (hooks.PostToolUseFailure ?? []).length;
  if (startGroups.length + subagentGroups.length + promptGroups.length + toolGroups === 0) return { dispose: async () => {} };

  const session = sessionOf(context);
  const matchStart = compileGroups(startGroups);
  const matchSubagent = compileGroups(subagentGroups);
  const started = new SeenKeys();
  const forked = new BoundedCache<string, true>(256);
  const compacting = new BoundedCache<string, true>(256);
  const lastCompaction = new BoundedCache<string, string | undefined>(256);

  const sessionStart = async (sessionID: string): Promise<string> => {
    const isFirst = started.isNew(sessionID);
    if (!isFirst && compacting.get(sessionID) === undefined) return "";

    const info = await session.get({ sessionID });
    const cwd = context.location.directory;
    if (info.parentID !== undefined && info.parentID !== null) {
      compacting.delete(sessionID);
      if (!isFirst) return "";
      const agent = info.agent ?? "";
      const groups = matchSubagent(agent);
      const payload = { hook_event_name: "SubagentStart", session_id: sessionID, cwd, agent_id: sessionID, agent_type: agent };
      return (await runControl("SubagentStart", groups, payload)).context;
    }

    const messages = await session.context({ sessionID });
    const compaction = messages.findLast((m) => m.type === "compaction" && m.status === "completed")?.id;
    let source: string;
    if (isFirst) {
      const hasHistory = messages.some((m) => m.type === "user" || m.type === "assistant" || m.type === "compaction");
      source = forked.get(sessionID) === true ? "fork" : hasHistory ? "resume" : "startup";
      forked.delete(sessionID);
    } else {
      // The compaction hook also runs for summaries prepared ahead of time, so
      // wait until a new completed compaction is actually in the history.
      if (compaction === undefined || compaction === lastCompaction.get(sessionID)) return "";
      source = "compact";
      compacting.delete(sessionID);
    }
    lastCompaction.set(sessionID, compaction);
    const payload = {
      hook_event_name: "SessionStart",
      session_id: sessionID,
      cwd,
      source,
      ...(info.agent !== undefined ? { agent_type: info.agent } : {}),
      ...(info.title !== undefined ? { session_title: info.title } : {}),
    };
    return (await runControl("SessionStart", matchStart(source), payload, { plainContext: true })).context;
  };

  const steps: Array<() => Promise<Registration>> = [
    () =>
      session.hook("experimental.step", async (event: { sessionID: string; messages: Array<{ text: string }> }) => {
        if (startGroups.length + subagentGroups.length > 0) {
          try {
            const text = await sessionStart(event.sessionID);
            if (text !== "") event.messages.push({ text });
          } catch (e) {
            report("SessionStart", e);
          }
        }
        for (const text of pending.take(event.sessionID)) event.messages.push({ text });
      }),
  ];

  if (startGroups.length > 0) {
    steps.push(
      () => session.hook("fork", async (event: { sessionID: string }) => forked.set(event.sessionID, true)),
      () => session.hook("compaction", async (event: { sessionID: string }) => compacting.set(event.sessionID, true)),
    );
  }

  if (promptGroups.length > 0) {
    steps.push(() =>
      session.hook("prompt", async (event: { sessionID: string; prompt: { text: string } }) => {
        const sessionID = event.sessionID;
        try {
          // The prompt a parent agent writes for its subagent is not a user prompt.
          if ((await session.get({ sessionID })).parentID) return;
        } catch (e) {
          // Still run the hooks: skipping them would silently bypass a block.
          report("UserPromptSubmit session lookup", e);
        }
        const payload = { hook_event_name: "UserPromptSubmit", session_id: sessionID, cwd: context.location.directory, prompt: event.prompt.text };
        const outcome = await runControl("UserPromptSubmit", promptGroups, payload, { plainContext: true });
        if (outcome.blocked) {
          // OpenCode shows only a generic error for a rejected prompt; keep the reason in the log.
          console.error(`[opencode-hooks] UserPromptSubmit hook blocked the prompt: ${outcome.reason}`);
          throw new Error(outcome.reason);
        }
        pending.add(sessionID, outcome.context);
      }),
    );
  }

  return registerAll(steps);
}

/**
 * PreCompact. Blocking throws, which prevents the compaction but also fails the
 * running execution. It may run early, for a summary OpenCode prepares ahead.
 */
export async function registerPreCompactHooks(context: Context, hooks: Hooks): Promise<Registration> {
  const groups = hooks.PreCompact ?? [];
  if (groups.length === 0) return { dispose: async () => {} };
  return sessionOf(context).hook("compaction", async (event: { sessionID: string }) => {
    const payload = { hook_event_name: "PreCompact", session_id: event.sessionID, cwd: context.location.directory };
    const outcome = await runControl("PreCompact", groups, payload);
    if (outcome.blocked) throw new Error(outcome.reason);
  });
}

interface PermissionEvaluation {
  readonly sessionID: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly metadata?: unknown;
  effect: string;
  message?: string;
}

/** PermissionRequest. Runs only when the user would be asked, so it can never loosen a deny rule. */
export async function registerPermissionHooks(context: Context, hooks: Hooks): Promise<Registration> {
  const groups = hooks.PermissionRequest ?? [];
  if (groups.length === 0) return { dispose: async () => {} };
  const match = compileGroups(groups);
  const permission = (context as unknown as {
    permission: { hook: (name: "evaluate", callback: (event: PermissionEvaluation) => Promise<void>) => Promise<Registration> };
  }).permission;
  return permission.hook("evaluate", async (event) => {
    if (event.effect !== "ask") return;
    const payload = {
      hook_event_name: "PermissionRequest",
      session_id: event.sessionID,
      cwd: context.location.directory,
      tool_name: event.action,
      tool_input: { resources: event.resources, ...(event.metadata !== undefined ? { metadata: event.metadata } : {}) },
    };
    const outcome = await runControl("PermissionRequest", match(event.action), payload);
    if (outcome.permission === undefined) return; // no decision (exit 2 included): the user is asked as usual
    event.effect = outcome.permission.behavior;
    if (outcome.permission.message !== undefined) event.message = outcome.permission.message;
  });
}

// --------------------------------------------------------------- bus events --

interface BusEvent {
  readonly id?: string;
  readonly type: string;
  readonly data: Data;
}

interface BusMapping {
  readonly native: string;
  readonly event: HookEvent;
  /** The value a group's matcher is tested against; omitted when the event has none. */
  readonly match?: (data: any) => string;
  readonly payload: (data: any) => Data;
}

const modelName = (model: { providerID: string; id: string } | undefined): string | undefined =>
  model === undefined ? undefined : `${model.providerID}/${model.id}`;

const BUS_MAPPINGS: readonly BusMapping[] = [
  { native: "session.execution.failed", event: "StopFailure", match: (d) => d.error.type, payload: (d) => ({ error: d.error.type, error_details: d.error.message }) },
  { native: "session.execution.interrupted", event: "Interrupt", match: (d) => d.reason, payload: (d) => ({ source: d.reason }) },
  { native: "session.compaction.ended", event: "PostCompact", match: (d) => d.reason, payload: (d) => ({ trigger: d.reason, compact_summary: d.text }) },
  { native: "session.model.selected", event: "PostModelSwitch", match: (d) => modelName(d.model) ?? "", payload: (d) => ({ from_model: modelName(d.previous), to_model: modelName(d.model) }) },
  { native: "filesystem.changed", event: "FileChanged", match: (d) => basename(d.file), payload: (d) => ({ file_path: d.file, event: d.event }) },
  { native: "config.updated", event: "ConfigChange", payload: () => ({}) },
  { native: "session.moved", event: "CwdChanged", payload: (d) => ({ new_cwd: d.location.directory }) },
  { native: "form.created", event: "Elicitation", payload: (d) => ({ session_id: d.form.sessionID, elicitation_id: d.form.id, message: d.form.title, fields: d.form.fields }) },
  { native: "form.replied", event: "ElicitationResult", match: () => "accept", payload: (d) => ({ elicitation_id: d.id, action: "accept", content: d.answer }) },
  { native: "form.cancelled", event: "ElicitationResult", match: () => "cancel", payload: (d) => ({ elicitation_id: d.id, action: "cancel" }) },
  { native: "session.deleted", event: "SessionEnd", match: () => "deleted", payload: () => ({ reason: "deleted" }) },
  { native: "session.archived", event: "SessionEnd", match: () => "archived", payload: () => ({ reason: "archived" }) },
  { native: "session.forked", event: "SessionFork", payload: (d) => ({ parent_session_id: d.parentID }) },
  { native: "session.renamed", event: "SessionRename", payload: (d) => ({ title: d.title }) },
  { native: "session.revert.committed", event: "SessionRevert", payload: (d) => ({ message_id: d.to }) },
  { native: "session.agent.selected", event: "AgentSwitch", match: (d) => d.agent, payload: (d) => ({ from_agent: d.previous, to_agent: d.agent }) },
  { native: "session.retry.scheduled", event: "RetryScheduled", match: (d) => d.error.type, payload: (d) => ({ attempt: d.attempt, retry_at: d.at, error: d.error.type, error_details: d.error.message }) },
  { native: "session.skill.activated", event: "SkillActivated", match: (d) => d.name, payload: (d) => ({ skill_id: d.id, skill_name: d.name }) },
  { native: "vcs.branch.updated", event: "BranchChanged", match: (d) => d.branch ?? "", payload: (d) => ({ branch: d.branch }) },
  { native: "mcp.status.changed", event: "McpStatusChanged", match: (d) => d.server, payload: (d) => ({ mcp_server_name: d.server }) },
  { native: "session.shell.started", event: "ShellStarted", payload: (d) => ({ shell_id: d.shell.id, command: d.shell.command }) },
  { native: "session.shell.ended", event: "ShellEnded", payload: (d) => ({ shell_id: d.shell.id, command: d.shell.command, status: d.shell.status, exit_code: d.shell.exit }) },
];

/** Informational events: hooks run in order and cannot change what OpenCode does. */
export async function registerBusHooks(context: Context, hooks: Hooks): Promise<Registration> {
  const active = BUS_MAPPINGS.filter((m) => (hooks[m.event] ?? []).length > 0).map((m) => ({ ...m, select: compileGroups(hooks[m.event] ?? []) }));
  if (active.length === 0) return { dispose: async () => {} };

  const controller = new AbortController();
  const seen = new SeenKeys();
  let disposed = false;

  const consume = async (event: BusEvent): Promise<void> => {
    if (typeof event.id === "string" && !seen.isNew(event.id)) return;
    for (const mapping of active) {
      if (mapping.native !== event.type) continue;
      // Without a matcher value every group applies, as in Claude Code.
      const groups = mapping.match === undefined ? (hooks[mapping.event] ?? []) : mapping.select(mapping.match(event.data));
      if (groups.length === 0) continue;
      const outcome = await runControl(mapping.event, groups, {
        hook_event_name: mapping.event,
        session_id: event.data.sessionID,
        cwd: context.location.directory,
        ...mapping.payload(event.data),
      });
      if (outcome.blocked) console.error(`[opencode-hooks] ${mapping.event} is informational and cannot block: ${outcome.reason}`);
    }
  };

  // Subscribe synchronously so a failure reaches the caller and setup rolls back.
  const stream = (context as unknown as {
    event: { subscribe: (options: { types: readonly string[]; signal: AbortSignal }) => AsyncIterable<BusEvent> };
  }).event.subscribe({ types: [...new Set(active.map((m) => m.native))], signal: controller.signal });

  const loop = (async (): Promise<void> => {
    try {
      for await (const event of stream) {
        if (disposed) break;
        try {
          await consume(event);
        } catch (e) {
          report(event.type, e);
        }
      }
    } catch (e) {
      if (!disposed) report("event subscription", e);
    }
  })();

  return {
    dispose: async () => {
      disposed = true;
      controller.abort();
      await loop;
    },
  };
}

/** Register every lifecycle hook in this module. */
export function registerLifecycleHooks(context: Context, hooks: Hooks, pending = new PendingContext()): Promise<Registration> {
  return registerAll([
    () => registerContextHooks(context, hooks, pending),
    () => registerPreCompactHooks(context, hooks),
    () => registerPermissionHooks(context, hooks),
    () => registerBusHooks(context, hooks),
  ]);
}
