/**
 * Stop / SubagentStop.
 *
 * `experimental.idle` is awaited just before a session goes idle, and input the
 * hook admits runs in the same execution. That is what lets a Stop hook keep the
 * turn going. It does not run after an interruption or a failure.
 */

import type { Plugin as PluginModule } from "@opencode/plugin";
import type { HookGroup } from "./config.ts";
import { BoundedCache, compileGroups, runControl, type Registration } from "./shared.ts";

type Context = PluginModule.Context;

export interface CompletionPayload {
  readonly hook_event_name: "Stop" | "SubagentStop";
  readonly session_id: string;
  readonly cwd: string;
  /** True when this turn is already continuing because of a previous hook. */
  readonly stop_hook_active: boolean;
  readonly last_assistant_message?: string;
  readonly agent_id?: string;
  readonly agent_type?: string;
}

/** Claude Code's cap: after this many continuations in a row the session stops anyway. */
export const MAX_CONTINUATIONS = 8;

interface MessageLike {
  readonly type: string;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}

interface CompletionSession {
  readonly hook: (name: string, callback: (event: any) => Promise<void>) => Promise<Registration>;
  readonly get: (input: { sessionID: string }) => Promise<{ parentID?: string; agent?: string }>;
  readonly context: (input: { sessionID: string }) => Promise<readonly MessageLike[]>;
  readonly synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
}

function lastAssistantText(messages: readonly MessageLike[]): string | undefined {
  const last = messages.findLast((m) => m.type === "assistant");
  const text = (last?.content ?? []).flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n");
  return text === "" ? undefined : text;
}

export async function registerCompletionHooks(
  context: Context,
  stopGroups: readonly HookGroup[],
  subagentStopGroups: readonly HookGroup[],
): Promise<Registration> {
  if (stopGroups.length === 0 && subagentStopGroups.length === 0) return { dispose: async () => {} };

  const session = (context as unknown as { session: CompletionSession }).session;
  const matchSubagent = compileGroups(subagentStopGroups);
  const continuations = new BoundedCache<string, number>(256);

  const onIdle = async (sessionID: string): Promise<void> => {
    const info = await session.get({ sessionID });
    const isChild = info.parentID !== undefined && info.parentID !== null;
    const event = isChild ? "SubagentStop" : "Stop";
    // Stop has no matcher in Claude Code; SubagentStop matches the agent type.
    const groups = isChild ? matchSubagent(info.agent ?? "") : stopGroups;
    if (groups.length === 0) return;

    const count = continuations.get(sessionID) ?? 0;
    const lastMessage = lastAssistantText(await session.context({ sessionID }));
    const payload: CompletionPayload = {
      hook_event_name: event,
      session_id: sessionID,
      cwd: context.location.directory,
      stop_hook_active: count > 0,
      ...(lastMessage !== undefined ? { last_assistant_message: lastMessage } : {}),
      ...(isChild ? { agent_id: sessionID } : {}),
      ...(info.agent !== undefined ? { agent_type: info.agent } : {}),
    };
    const outcome = await runControl(event, groups, payload);
    const text = [outcome.reason, outcome.context].filter((s) => s !== "").join("\n\n");
    if (text === "") {
      continuations.delete(sessionID);
      return;
    }
    if (count >= MAX_CONTINUATIONS) {
      console.error(`[opencode-hooks] ${event} hook asked to continue ${sessionID} more than ${MAX_CONTINUATIONS} times in a row; letting it stop.`);
      continuations.delete(sessionID);
      return;
    }
    continuations.set(sessionID, count + 1);
    await session.synthetic({ sessionID, text });
  };

  const idle = await session.hook("experimental.idle", async (event: { sessionID: string; background: readonly unknown[] }) => {
    // Background work will wake the session again; that later idle is the real stop.
    if (event.background.length > 0) return;
    try {
      await onIdle(event.sessionID);
    } catch (e) {
      // An error thrown here would fail the user's turn.
      console.error(`[opencode-hooks] completion handling failed: ${(e as Error).message}`);
    }
  });

  try {
    // New input starts a new turn, so an interrupted continuation must not count against it.
    const step = await session.hook("experimental.step", async (event: { sessionID: string; first: boolean }) => {
      if (event.first) continuations.delete(event.sessionID);
    });
    return {
      dispose: async () => {
        const settled = await Promise.allSettled([idle.dispose(), step.dispose()]);
        const failed = settled.find((s) => s.status === "rejected");
        if (failed !== undefined) throw failed.reason;
      },
    };
  } catch (e) {
    await idle.dispose();
    throw e;
  }
}
