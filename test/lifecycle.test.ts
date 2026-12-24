// Tests for the lifecycle, permission, completion and bus-event hooks. Hooks run
// as real processes; only the OpenCode context is faked.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_CONTINUATIONS, registerCompletionHooks } from "../src/completion.ts";
import { registerLifecycleHooks } from "../src/lifecycle.ts";
import { registerToolHooks } from "../src/sdk.ts";
import { PendingContext } from "../src/shared.ts";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "hook-output.mjs");
const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-lifecycle-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;

/** A hook that records its payloads and answers with `output` and `code`. */
function recorder(output: unknown = "", code = 0) {
  const file = path.join(dir, `payloads-${counter++}.jsonl`);
  const text = typeof output === "string" ? output : JSON.stringify(output);
  const command = `"${process.execPath}" "${fixture}" "${file}" "${Buffer.from(text).toString("base64")}" ${code}`;
  return {
    group: (matcher?: string) => ({ ...(matcher !== undefined ? { matcher } : {}), hooks: [{ type: "command" as const, command }] }),
    payloads: (): any[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []),
  };
}

function fakeContext(sessions: Record<string, any> = { ses_root: {} }) {
  const hooks: Record<string, Array<(event: any) => Promise<void>>> = {};
  const history: Record<string, any[]> = {};
  const synthetic: any[] = [];
  const subscriptions: Array<{ types: readonly string[]; signal: AbortSignal }> = [];
  const queue: any[] = [];
  let wake: () => void = () => {};
  let consumed = 0;
  const live: string[] = [];
  const hook = async (name: string, callback: (event: any) => Promise<void>) => {
    (hooks[name] ??= []).push(callback);
    live.push(name);
    return { dispose: async () => void live.splice(live.indexOf(name), 1) };
  };
  return {
    location: { directory: "/proj" },
    tool: { hook },
    permission: { hook },
    session: {
      hook,
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessions[sessionID] === undefined) throw new Error("session not found");
        return { id: sessionID, ...sessions[sessionID] };
      },
      context: async ({ sessionID }: { sessionID: string }) => history[sessionID] ?? [],
      synthetic: async (input: any) => void synthetic.push(input),
    },
    event: {
      subscribe: (options: { types: readonly string[]; signal: AbortSignal }) => {
        subscriptions.push(options);
        return (async function* () {
          while (!options.signal.aborted) {
            const event = queue.shift();
            if (event !== undefined) {
              yield event;
              consumed++;
              continue;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
              options.signal.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        })();
      },
    },
    /** Run every callback registered under a hook name, in order, on one event. */
    async trigger(name: string, event: any): Promise<any> {
      for (const callback of hooks[name] ?? []) await callback(event);
      return event;
    },
    /** Run one model step and return the texts it injected. */
    async step(sessionID = "ses_root", first = true): Promise<string[]> {
      return (await this.trigger("experimental.step", { sessionID, first, messages: [] })).messages.map((m: any) => m.text);
    },
    async emit(...events: any[]): Promise<void> {
      const target = consumed + events.length;
      queue.push(...events);
      wake();
      while (consumed < target) await new Promise((r) => setTimeout(r, 5));
    },
    history,
    synthetic,
    subscriptions,
    live,
  };
}

/** Silence and collect console.error while `fn` runs. */
async function captureErrors(fn: () => Promise<void>): Promise<string> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

// ------------------------------------------------------------ SessionStart --

test("SessionStart: startup injects plain stdout once per session, not once per turn", async () => {
  const ctx = fakeContext({ ses_root: { agent: "build", title: "T" } });
  const hook = recorder("project rules");
  await registerLifecycleHooks(ctx as any, { SessionStart: [hook.group()] });
  assert.deepEqual(await ctx.step(), ["project rules"]);
  assert.deepEqual(await ctx.step(), []);
  assert.deepEqual(hook.payloads(), [
    { hook_event_name: "SessionStart", session_id: "ses_root", cwd: "/proj", source: "startup", agent_type: "build", session_title: "T" },
  ]);
});

test("SessionStart: a session with history is a resume, and the matcher filters on the source", async () => {
  const ctx = fakeContext();
  ctx.history.ses_root = [{ id: "m1", type: "user" }];
  const startup = recorder("no");
  const resume = recorder({ hookSpecificOutput: { additionalContext: "welcome back" } });
  await registerLifecycleHooks(ctx as any, { SessionStart: [startup.group("startup"), resume.group("resume")] });
  assert.deepEqual(await ctx.step(), ["welcome back"]);
  assert.deepEqual(startup.payloads(), []);
});

test("SessionStart: a forked session reports fork", async () => {
  const ctx = fakeContext();
  ctx.history.ses_root = [{ id: "m1", type: "user" }];
  const hook = recorder();
  await registerLifecycleHooks(ctx as any, { SessionStart: [hook.group()] });
  await ctx.trigger("fork", { sessionID: "ses_root" });
  await ctx.step();
  assert.equal(hook.payloads()[0].source, "fork");
});

test("SessionStart: compact fires once a new compaction is in the history, not when one is only prepared", async () => {
  const ctx = fakeContext();
  const hook = recorder("again");
  await registerLifecycleHooks(ctx as any, { SessionStart: [hook.group("compact")] });
  assert.deepEqual(await ctx.step(), []);
  await ctx.trigger("compaction", { sessionID: "ses_root" });
  assert.deepEqual(await ctx.step(), [], "the summary is not in the history yet");
  ctx.history.ses_root = [{ id: "c1", type: "compaction", status: "completed" }];
  assert.deepEqual(await ctx.step("ses_root", false), ["again"]);
  assert.deepEqual(await ctx.step("ses_root", false), []);
});

test("SessionStart: a failing lookup or hook is reported and never fails the step", async () => {
  const errors = await captureErrors(async () => {
    const ctx = fakeContext({ ses_root: {} });
    await registerLifecycleHooks(ctx as any, { SessionStart: [recorder("boom", 1).group()] });
    assert.deepEqual(await ctx.step("ses_missing"), []);
    assert.deepEqual(await ctx.step(), []);
  });
  assert.match(errors, /session not found/);
  assert.match(errors, /SessionStart hook failed/);
});

test("SubagentStart: a child session runs it instead of SessionStart, matched on the agent", async () => {
  const ctx = fakeContext({ ses_child: { parentID: "ses_root", agent: "explore" } });
  const start = recorder("root only");
  const sub = recorder({ hookSpecificOutput: { additionalContext: "be brief" } });
  const other = recorder();
  await registerLifecycleHooks(ctx as any, { SessionStart: [start.group()], SubagentStart: [sub.group("explore"), other.group("general")] });
  assert.deepEqual(await ctx.step("ses_child"), ["be brief"]);
  assert.deepEqual(await ctx.step("ses_child"), []);
  assert.deepEqual(start.payloads(), []);
  assert.deepEqual(other.payloads(), []);
  assert.equal(sub.payloads()[0].agent_type, "explore");
});

// -------------------------------------------------------- UserPromptSubmit --

test("UserPromptSubmit: adds context at the next step of the same session only", async () => {
  const ctx = fakeContext({ ses_root: {}, ses_other: {} });
  const hook = recorder("branch: main");
  await registerLifecycleHooks(ctx as any, { UserPromptSubmit: [hook.group()] });
  await ctx.trigger("prompt", { sessionID: "ses_root", prompt: { text: "hello" } });
  assert.equal(hook.payloads()[0].prompt, "hello");
  assert.deepEqual(await ctx.step("ses_other"), []);
  assert.deepEqual(await ctx.step(), ["branch: main"]);
  assert.deepEqual(await ctx.step(), []);
});

test("UserPromptSubmit: exit 2 and decision block both reject the prompt with the reason", async () => {
  const errors = await captureErrors(async () => {
    for (const hook of [recorder("no secrets", 2), recorder({ decision: "block", reason: "no secrets" })]) {
      const ctx = fakeContext();
      await registerLifecycleHooks(ctx as any, { UserPromptSubmit: [hook.group()] });
      await assert.rejects(ctx.trigger("prompt", { sessionID: "ses_root", prompt: { text: "x" } }), /no secrets/);
    }
  });
  assert.match(errors, /blocked the prompt: no secrets/);
});

test("UserPromptSubmit: skips the prompt of a subagent, but still runs when the lookup fails", async () => {
  const ctx = fakeContext({ ses_child: { parentID: "ses_root" } });
  const hook = recorder("no", 2);
  await registerLifecycleHooks(ctx as any, { UserPromptSubmit: [hook.group()] });
  await ctx.trigger("prompt", { sessionID: "ses_child", prompt: { text: "x" } });
  assert.deepEqual(hook.payloads(), []);
  await captureErrors(() => assert.rejects(ctx.trigger("prompt", { sessionID: "ses_gone", prompt: { text: "x" } })));
});

// ------------------------------------------------- PreCompact / permission --

test("PreCompact: exit 2 prevents the compaction; any other outcome lets it run", async () => {
  const blocked = fakeContext();
  await registerLifecycleHooks(blocked as any, { PreCompact: [recorder("keep it", 2).group()] });
  await assert.rejects(blocked.trigger("compaction", { sessionID: "ses_root" }), /keep it/);

  const failing = fakeContext();
  await registerLifecycleHooks(failing as any, { PreCompact: [recorder("oops", 1).group()] });
  await captureErrors(async () => void (await failing.trigger("compaction", { sessionID: "ses_root" })));
});

const ask = (effect = "ask") => ({ sessionID: "ses_root", action: "shell", resources: ["rm -rf x"], effect }) as any;
const decide = (behavior: string, message?: string) => recorder({ hookSpecificOutput: { decision: { behavior, message } } });

test("PermissionRequest: applies allow and deny, matched on the action", async () => {
  const ctx = fakeContext();
  const deny = decide("deny", "not here");
  await registerLifecycleHooks(ctx as any, { PermissionRequest: [deny.group("shell"), decide("allow").group("edit")] });
  const shell = await ctx.trigger("evaluate", ask());
  assert.equal(shell.effect, "deny");
  assert.equal(shell.message, "not here");
  assert.deepEqual(deny.payloads()[0].tool_input, { resources: ["rm -rf x"] });
  assert.equal((await ctx.trigger("evaluate", { ...ask(), action: "edit" })).effect, "allow");
});

test("PermissionRequest: one denial wins over approvals in any order", async () => {
  for (const hooks of [["allow", "deny"], ["deny", "allow"]]) {
    const ctx = fakeContext();
    await registerLifecycleHooks(ctx as any, { PermissionRequest: hooks.map((b) => decide(b).group()) });
    assert.equal((await ctx.trigger("evaluate", ask())).effect, "deny");
  }
});

test("PermissionRequest: never runs for a rule that already decided, and exit 2 is not a decision", async () => {
  const ctx = fakeContext();
  const allow = decide("allow");
  await registerLifecycleHooks(ctx as any, { PermissionRequest: [allow.group()] });
  assert.equal((await ctx.trigger("evaluate", ask("deny"))).effect, "deny");
  assert.deepEqual(allow.payloads(), []);

  const exit2 = fakeContext();
  await registerLifecycleHooks(exit2 as any, { PermissionRequest: [recorder("hm", 2).group()] });
  assert.equal((await exit2.trigger("evaluate", ask())).effect, "ask");
});

// -------------------------------------------------------------- tool hooks --

test("PostToolUse and PostToolUseFailure split by status, and their feedback reaches the next step", async () => {
  const ctx = fakeContext();
  const pending = new PendingContext();
  const ok = recorder({ hookSpecificOutput: { additionalContext: "formatted" } });
  const failed = recorder("try --force", 2);
  const hooks = { PostToolUse: [ok.group()], PostToolUseFailure: [failed.group()] };
  await registerToolHooks(ctx as any, "PostToolUse", hooks.PostToolUse, pending);
  await registerToolHooks(ctx as any, "PostToolUseFailure", hooks.PostToolUseFailure, pending);
  await registerLifecycleHooks(ctx as any, hooks, pending);
  const call = { tool: "shell", id: "call_1", sessionID: "ses_root", input: {} };

  await ctx.trigger("execute.after", { ...call, status: "completed", result: { output: "x" } });
  assert.deepEqual(failed.payloads(), []);
  assert.deepEqual(await ctx.step("ses_root", false), ["formatted"]);

  await ctx.trigger("execute.after", { ...call, status: "error", error: { message: "exit 1" } });
  assert.equal(ok.payloads().length, 1);
  assert.equal(failed.payloads()[0].error, "exit 1");
  assert.equal(failed.payloads()[0].tool_use_id, "call_1");
  assert.deepEqual(await ctx.step("ses_root", false), ["try --force"]);
});

// -------------------------------------------------------------- completion --

const idle = (sessionID = "ses_root", background: unknown[] = []) => ({ sessionID, background });

test("Stop: runs for a root session with the last assistant message and lets it stop", async () => {
  const ctx = fakeContext({ ses_root: { agent: "build" } });
  ctx.history.ses_root = [{ type: "assistant", content: [{ type: "reasoning", text: "hmm" }, { type: "text", text: "Done." }] }];
  const stop = recorder("all good");
  const sub = recorder();
  await registerCompletionHooks(ctx as any, [stop.group()], [sub.group()]);
  await ctx.trigger("experimental.idle", idle());
  assert.deepEqual(stop.payloads(), [
    { hook_event_name: "Stop", session_id: "ses_root", cwd: "/proj", stop_hook_active: false, last_assistant_message: "Done.", agent_type: "build" },
  ]);
  assert.deepEqual(sub.payloads(), []);
  assert.deepEqual(ctx.synthetic, []);
});

test("SubagentStop: runs for a child session, matched on the agent type", async () => {
  const ctx = fakeContext({ ses_child: { parentID: "ses_root", agent: "explore" } });
  const stop = recorder();
  const sub = recorder();
  const other = recorder();
  await registerCompletionHooks(ctx as any, [stop.group()], [sub.group("explore"), other.group("general")]);
  await ctx.trigger("experimental.idle", idle("ses_child"));
  assert.equal(sub.payloads()[0].agent_id, "ses_child");
  assert.deepEqual([stop.payloads(), other.payloads()], [[], []]);
});

test("Stop: waits for background work", async () => {
  const ctx = fakeContext();
  const stop = recorder();
  await registerCompletionHooks(ctx as any, [stop.group()], []);
  await ctx.trigger("experimental.idle", idle("ses_root", [{ kind: "subagent" }]));
  assert.deepEqual(stop.payloads(), []);
  await ctx.trigger("experimental.idle", idle());
  assert.equal(stop.payloads().length, 1);
});

test("Stop: a block continues the turn, up to the cap, and a new turn resets it", async () => {
  const ctx = fakeContext();
  const stop = recorder("run the tests", 2);
  await registerCompletionHooks(ctx as any, [stop.group()], []);
  const errors = await captureErrors(async () => {
    for (let i = 0; i <= MAX_CONTINUATIONS; i++) await ctx.trigger("experimental.idle", idle());
  });
  assert.equal(ctx.synthetic.length, MAX_CONTINUATIONS);
  assert.deepEqual(ctx.synthetic[0], { sessionID: "ses_root", text: "run the tests" });
  assert.deepEqual(stop.payloads().slice(0, 2).map((p) => p.stop_hook_active), [false, true]);
  assert.match(errors, /letting it stop/);

  await ctx.trigger("experimental.idle", idle());
  await ctx.step();
  await ctx.trigger("experimental.idle", idle());
  assert.equal(stop.payloads().at(-1).stop_hook_active, false);
});

test("Stop: a failed session lookup or hook never fails the turn", async () => {
  const errors = await captureErrors(async () => {
    const ctx = fakeContext();
    await registerCompletionHooks(ctx as any, [recorder("bad", 1).group()], []);
    await ctx.trigger("experimental.idle", idle("ses_missing"));
    await ctx.trigger("experimental.idle", idle());
    assert.deepEqual(ctx.synthetic, []);
  });
  assert.match(errors, /session not found/);
  assert.match(errors, /Stop hook failed/);
});

// -------------------------------------------------------------- bus events --

const S = { sessionID: "ses_root" };
const model = { providerID: "anthropic", id: "opus" };
const BUS_CASES: ReadonlyArray<[event: string, native: string, data: any, expected: any, matcher?: string]> = [
  ["StopFailure", "session.execution.failed", { ...S, error: { type: "provider.auth", message: "bad key" } }, { error: "provider.auth", error_details: "bad key" }, "provider\\.auth"],
  ["Interrupt", "session.execution.interrupted", { ...S, reason: "user" }, { source: "user" }, "user"],
  ["PostCompact", "session.compaction.ended", { ...S, reason: "auto", text: "sum" }, { trigger: "auto", compact_summary: "sum" }, "auto"],
  ["PostModelSwitch", "session.model.selected", { ...S, model }, { to_model: "anthropic/opus" }, "anthropic/.*"],
  ["FileChanged", "filesystem.changed", { file: "/proj/src/.env", event: "change" }, { file_path: "/proj/src/.env", event: "change" }, "\\.env"],
  ["ConfigChange", "config.updated", {}, {}],
  ["CwdChanged", "session.moved", { ...S, location: { directory: "/new" } }, { new_cwd: "/new" }],
  ["Elicitation", "form.created", { form: { id: "f1", ...S, title: "Pick", fields: [] } }, { session_id: "ses_root", elicitation_id: "f1", message: "Pick", fields: [] }],
  ["ElicitationResult", "form.replied", { id: "f1", ...S, answer: { a: 1 } }, { elicitation_id: "f1", action: "accept", content: { a: 1 } }, "accept"],
  ["ElicitationResult", "form.cancelled", { id: "f1", ...S }, { elicitation_id: "f1", action: "cancel" }, "cancel"],
  ["SessionEnd", "session.deleted", S, { reason: "deleted" }, "deleted"],
  ["SessionEnd", "session.archived", S, { reason: "archived" }, "archived"],
  ["SessionFork", "session.forked", { ...S, parentID: "ses_a" }, { parent_session_id: "ses_a" }],
  ["SessionRename", "session.renamed", { ...S, title: "New" }, { title: "New" }],
  ["SessionRevert", "session.revert.committed", { ...S, to: "msg_1" }, { message_id: "msg_1" }],
  ["AgentSwitch", "session.agent.selected", { ...S, agent: "plan", previous: "build" }, { from_agent: "build", to_agent: "plan" }, "plan"],
  ["RetryScheduled", "session.retry.scheduled", { ...S, attempt: 2, at: 5, error: { type: "rate", message: "slow" } }, { attempt: 2, retry_at: 5, error: "rate", error_details: "slow" }, "rate"],
  ["SkillActivated", "session.skill.activated", { ...S, id: "s1", name: "tdd", text: "long" }, { skill_id: "s1", skill_name: "tdd" }, "tdd"],
  ["BranchChanged", "vcs.branch.updated", { branch: "main" }, { branch: "main" }, "main"],
  ["McpStatusChanged", "mcp.status.changed", { server: "github" }, { mcp_server_name: "github" }, "github"],
  ["ShellStarted", "session.shell.started", { ...S, shell: { id: "sh1", command: "ls", status: "running" } }, { shell_id: "sh1", command: "ls" }],
  ["ShellEnded", "session.shell.ended", { ...S, shell: { id: "sh1", command: "ls", status: "exited", exit: 0 } }, { shell_id: "sh1", command: "ls", status: "exited", exit_code: 0 }],
];

for (const [event, native, data, expected, matcher] of BUS_CASES) {
  test(`${event}: ${native} runs the matching hook with its payload`, async () => {
    const ctx = fakeContext();
    const hook = recorder();
    const other = recorder();
    const groups = [hook.group(matcher), ...(matcher !== undefined ? [other.group("something-else")] : [])];
    const registration = await registerLifecycleHooks(ctx as any, { [event]: groups });
    assert.ok(ctx.subscriptions[0].types.includes(native));
    await ctx.emit({ id: "evt_1", type: native, data }, { id: "evt_1", type: native, data });
    const session = data.sessionID !== undefined ? { session_id: data.sessionID } : {};
    assert.deepEqual(hook.payloads(), [{ hook_event_name: event, cwd: "/proj", ...session, ...expected }], "a redelivered event runs once");
    assert.deepEqual(other.payloads(), []);
    await registration.dispose();
  });
}

test("bus events: a malformed event is reported and later events still run", async () => {
  const ctx = fakeContext();
  const hook = recorder();
  const registration = await registerLifecycleHooks(ctx as any, { StopFailure: [hook.group()] });
  const errors = await captureErrors(() =>
    ctx.emit(
      { id: "e1", type: "session.execution.failed", data: { ...S } },
      { id: "e2", type: "session.execution.failed", data: { ...S, error: { type: "x", message: "y" } } },
    ),
  );
  assert.match(errors, /session\.execution\.failed handling failed/);
  assert.equal(hook.payloads().length, 1);
  await registration.dispose();
});

// ------------------------------------------------------------ registration --

test("registration: no configured events register nothing", async () => {
  const ctx = fakeContext();
  await registerLifecycleHooks(ctx as any, {});
  assert.deepEqual([ctx.live, ctx.subscriptions], [[], []]);
});

test("registration: dispose removes every hook, and a failure rolls back the earlier ones", async () => {
  const hooks = { SessionStart: [recorder().group()], UserPromptSubmit: [recorder().group()], PreCompact: [recorder().group()], Interrupt: [recorder().group()] };
  const ctx = fakeContext();
  const registration = await registerLifecycleHooks(ctx as any, hooks);
  assert.ok(ctx.live.length >= 5);
  await registration.dispose();
  assert.deepEqual(ctx.live, []);
  assert.equal(ctx.subscriptions[0].signal.aborted, true);

  const broken = fakeContext();
  broken.event.subscribe = () => {
    throw new Error("no bus");
  };
  await assert.rejects(registerLifecycleHooks(broken as any, hooks), /no bus/);
  assert.deepEqual(broken.live, []);
});
