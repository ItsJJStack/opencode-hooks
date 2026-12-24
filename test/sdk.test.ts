/**
 * Phase 2 tests: the OpenCode SDK integration layer.
 *
 * The SDK boundary is mocked (a fake `context` with `tool.hook`, `location`,
 * `options`); the hook runner is the real one via fixture commands. This keeps
 * the tests fast and deterministic while exercising the real dispatch logic.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import { loadConfigFile, dispatchPreToolUse, dispatchNotification, registerToolHooks, registerNotificationHooks, createPlugin, NOTIFICATION_EVENT_TYPES, type NotificationPayload } from "../src/sdk.ts";
import { parseConfig } from "../src/config.ts";
import { realpathSync } from "node:fs";

const fixture = path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs");
const nodeCmd = (mode: string, extra = "") => `"${process.execPath}" "${fixture}" ${mode}${extra}`;

// ---------------------------------------------------------------- helpers ----

const PRE_PAYLOAD = {
  hook_event_name: "PreToolUse",
  session_id: "ses_1",
  cwd: "/proj",
  tool_name: "Edit",
  tool_input: { filePath: "a.ts" },
};

const POST_PAYLOAD = {
  hook_event_name: "PostToolUse",
  session_id: "ses_1",
  cwd: "/proj",
  tool_name: "Edit",
  tool_input: { filePath: "a.ts" },
  tool_response: { output: "done" },
};

/** A minimal fake OpenCode context for the adapter boundary. */
function fakeContext(directory = "/proj", options: Record<string, unknown> = {}) {
  const hooks: Record<string, Array<(input: any) => Promise<void>>> = {};
  const registrations: Array<{ dispose: () => Promise<void> }> = [];
  return {
    app: { name: "opencode", version: "2.6.6", channel: "stable" },
    location: { directory },
    options,
    tool: {
      hook: async (name: string, callback: (input: any) => Promise<void>) => {
        (hooks[name] ??= []).push(callback);
        const reg = { dispose: async () => {} };
        registrations.push(reg);
        return reg;
      },
    },
    session: { hook: async () => ({ dispose: async () => {} }) },
    // Exposed for tests:
    _hooks: hooks,
    _registrations: registrations,
  };
}

// ----------------------------------------------------------- config loading --

test("loadConfigFile: missing file is a clean no-op", () => {
  const result = loadConfigFile(path.join(os.tmpdir(), "opencode-hooks-missing", "hooks.json"));
  assert.equal(result.ok, true);
  assert.deepEqual(result.config.hooks, {});
  assert.deepEqual(result.errors, []);
});

test("loadConfigFile: non-missing fs errors are reported, not swallowed", () => {
  // A directory path is not ENOENT; any read failure other than "missing"
  // must surface as an error so a broken config is not silently skipped.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-fserr-"));
  const result = loadConfigFile(dir);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
  assert.match(result.errors[0].message, /could not read config/);
  rmSync(dir, { recursive: true, force: true });
});

test("loadConfigFile: invalid config reports errors and ok=false", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-cfg-"));
  const file = path.join(dir, "hooks.json");
  writeFileSync(file, "{not json");
  try {
    const result = loadConfigFile(file);
    assert.equal(result.ok, false);
    assert.match(result.errors[0].message, /invalid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfigFile: valid config parses", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-cfg-"));
  const file = path.join(dir, "hooks.json");
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command" as const, command: "true" }] }] } }));
  try {
    const result = loadConfigFile(file);
    assert.equal(result.ok, true);
    assert.ok(result.config.hooks.PreToolUse);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- dispatcher ----

test("dispatchPreToolUse: all hooks succeed -> allowed", async () => {
  const groups = [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }];
  const decision = await dispatchPreToolUse(groups, PRE_PAYLOAD);
  assert.equal(decision.allowed, true);
  assert.equal(decision.results.length, 1);
  assert.equal(decision.results[0].outcome, "success");
});

test("dispatchPreToolUse: exit 2 blocks and stops later hooks", async () => {
  const groups = [
    { hooks: [{ type: "command" as const, command: nodeCmd("ok") }, { type: "command" as const, command: nodeCmd("block") }, { type: "command" as const, command: nodeCmd("ok") }] },
  ];
  const decision = await dispatchPreToolUse(groups, PRE_PAYLOAD);
  assert.equal(decision.allowed, false);
  assert.equal(decision.results.length, 2); // ok + block; the third never ran
  assert.equal(decision.results[1].outcome, "blocked");
  assert.match(decision.feedback, /blocked: policy violation/);
});

test("dispatchPreToolUse: non-blocking failure does not stop the run", async () => {
  const groups = [{ hooks: [{ type: "command" as const, command: nodeCmd("fail") }, { type: "command" as const, command: nodeCmd("ok") }] }];
  const decision = await dispatchPreToolUse(groups, PRE_PAYLOAD);
  assert.equal(decision.allowed, true);
  assert.equal(decision.results.length, 2);
});

test("dispatchPreToolUse: timeout blocks", async () => {
  const groups = [{ hooks: [{ type: "command" as const, command: nodeCmd("hang"), timeout: 200 }] }];
  const decision = await dispatchPreToolUse(groups, PRE_PAYLOAD);
  assert.equal(decision.allowed, false);
  assert.equal(decision.results[0].outcome, "timeout");
});

test("dispatchPreToolUse: multiple groups run in order, block stops later groups", async () => {
  const groups = [
    { hooks: [{ type: "command" as const, command: nodeCmd("ok") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("block") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("ok") }] },
  ];
  const decision = await dispatchPreToolUse(groups, PRE_PAYLOAD);
  assert.equal(decision.allowed, false);
  assert.equal(decision.results.length, 2); // group 0 ok + group 1 block; group 2 never ran
});

test("dispatchPreToolUse: empty groups -> allowed, no results", async () => {
  const decision = await dispatchPreToolUse([], PRE_PAYLOAD);
  assert.equal(decision.allowed, true);
  assert.equal(decision.results.length, 0);
});

// --------------------------------------------------------------- adapter ----

test("registerToolHooks: empty groups registers nothing", async () => {
  const ctx = fakeContext();
  const reg = await registerToolHooks(ctx as any, "PreToolUse", []);
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0);
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
  await reg.dispose();
});

test("registerToolHooks: PreToolUse block throws from the callback", async () => {
  const ctx = fakeContext();
  const groups = [{ matcher: "Edit", hooks: [{ type: "command" as const, command: nodeCmd("block") }] }];
  await registerToolHooks(ctx as any, "PreToolUse", groups);
  const before = ctx._hooks["execute.before"][0];
  await assert.rejects(
    () => before({ tool: "Edit", sessionID: "ses_1", input: { filePath: "a.ts" } }),
    /blocked: policy violation/,
  );
});

test("registerToolHooks: PreToolUse allow does not throw", async () => {
  const ctx = fakeContext();
  const groups = [{ matcher: "Edit", hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }];
  await registerToolHooks(ctx as any, "PreToolUse", groups);
  const before = ctx._hooks["execute.before"][0];
  await before({ tool: "Edit", sessionID: "ses_1", input: { filePath: "a.ts" } });
});

test("registerToolHooks: matcher filters non-matching tools", async () => {
  const ctx = fakeContext();
  const groups = [{ matcher: "Edit", hooks: [{ type: "command" as const, command: nodeCmd("block") }] }];
  await registerToolHooks(ctx as any, "PreToolUse", groups);
  const before = ctx._hooks["execute.before"][0];
  // A non-matching tool must not trigger the hook.
  await before({ tool: "Bash", sessionID: "ses_1", input: {} });
});

test("registerToolHooks: PostToolUse preserves result and never throws", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-post-"));
  const outFile = path.join(dir, "payload.json");
  const ctx = fakeContext();
  const recordFixture = path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "post-tool-record.mjs");
  const groups = [{ matcher: "Edit", hooks: [{ type: "command" as const, command: `"${process.execPath}" "${recordFixture}" "${outFile}"` }] }];
  await registerToolHooks(ctx as any, "PostToolUse", groups);
  const after = ctx._hooks["execute.after"][0];
  const result = { output: "the-tool-result" };
  await after({ tool: "Edit", sessionID: "ses_1", input: { filePath: "a.ts" }, status: "completed", result });
  // The fixture records the payload; a missing file means the hook never ran.
  assert.ok(existsSync(outFile), "post-tool-record fixture did not write payload.json");
  const recorded = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(recorded.hook_event_name, "PostToolUse");
  assert.equal(recorded.session_id, "ses_1");
  assert.equal(recorded.tool_name, "Edit");
  assert.deepEqual(recorded.tool_response, result);
  rmSync(dir, { recursive: true, force: true });
});

test("registerToolHooks: PreToolUse registers only the before callback", async () => {
  const ctx = fakeContext();
  const groups = [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }];
  const reg = await registerToolHooks(ctx as any, "PreToolUse", groups);
  assert.equal(ctx._registrations.length, 1); // only execute.before
  assert.equal(ctx._hooks["execute.before"].length, 1);
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0); // no after registration
  await reg.dispose();
});

test("registerToolHooks: PostToolUse registers only the after callback", async () => {
  const ctx = fakeContext();
  const groups = [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }];
  const reg = await registerToolHooks(ctx as any, "PostToolUse", groups);
  assert.equal(ctx._registrations.length, 1); // only execute.after
  assert.equal(ctx._hooks["execute.after"].length, 1);
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0); // no before registration
  await reg.dispose();
});

// --------------------------------------------------------------- plugin ----

/** Isolated home, so tests never read or write the developer's real trust file. */
const TRUST_HOME = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-home-"));
process.env.HOME = TRUST_HOME; // POSIX os.homedir()
process.env.USERPROFILE = TRUST_HOME; // Windows os.homedir()
const TRUST_FILE = path.join(TRUST_HOME, ".config", "opencode", "hooks-trust.json");
test.after(() => rmSync(TRUST_HOME, { recursive: true, force: true }));

function writeTrustFile(text: string): void {
  mkdirSync(path.dirname(TRUST_FILE), { recursive: true });
  writeFileSync(TRUST_FILE, text);
}

/** List `dir` in the trust file for the duration of `fn`. */
async function withTrustedProject(dir: string, fn: () => Promise<void>): Promise<void> {
  writeTrustFile(JSON.stringify({ trustedProjects: [dir] }));
  try {
    await fn();
  } finally {
    rmSync(TRUST_FILE, { force: true });
  }
}

/** Write a valid hooks.json under `<dir>/.opencode/hooks.json`; return the file path. */
function writeValidHooks(dir: string): string {
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        PostToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
      },
    }),
  );
  return file;
}

test("createPlugin: untrusted project with valid hooks.json registers no hooks", async () => {
  // Regression: mere file existence must not activate command execution.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-untrusted-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await plugin.setup(ctx as any);
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0, "untrusted project registered execute.before");
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0, "untrusted project registered execute.after");
  assert.equal(ctx._registrations.length, 0, "untrusted project created registrations");
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: trust file listing only a different project does not authorize", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-untrusted-"));
  const other = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-other-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(other, async () => {
    await plugin.setup(ctx as any);
  });
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0);
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
  rmSync(dir, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

test("createPlugin: configPath does not bypass the trust gate", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-untrusted-"));
  const file = path.join(dir, "custom-hooks.json");
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }] } }));
  const ctx = fakeContext("/somewhere", { configPath: file });
  const plugin = createPlugin();
  await plugin.setup(ctx as any); // no trust file: untrusted
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0, "configPath must not bypass trust");
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: trusted project with valid config registers hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-plugin-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._hooks["execute.before"].length, 1);
    assert.equal(ctx._hooks["execute.after"].length, 1);
    if (typeof cleanup === "function") await cleanup();
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: trusted project, missing config registers no hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-missing-plugin"));
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0);
    assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
    if (typeof cleanup === "function") await cleanup();
  });
});

test("createPlugin: trusted project, invalid config reports errors and registers no hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-plugin-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{not json");
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0);
    assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
    if (typeof cleanup === "function") await cleanup();
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: configPath option overrides the default location when trusted", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-plugin-"));
  const file = path.join(dir, "custom-hooks.json");
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }] } }));
  const ctx = fakeContext(dir, { configPath: file });
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._hooks["execute.before"].length, 1);
    if (typeof cleanup === "function") await cleanup();
  });
  rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------ trust file ----

/** Run `setup` on a fresh project with valid hooks; return the context and stderr lines. */
async function setupWithTrustFile(content: (dir: string) => string | null) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-trust-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    const text = content(dir);
    if (text !== null) writeTrustFile(text);
    await createPlugin().setup(ctx as any);
  } finally {
    console.error = origError;
    rmSync(TRUST_FILE, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
  return { dir, ctx, errors };
}

test("trust file: authorizes a project listed among several, skipping paths that no longer exist", async () => {
  const { ctx, errors } = await setupWithTrustFile((dir) =>
    JSON.stringify({ trustedProjects: [path.join(TRUST_HOME, "deleted-project"), os.tmpdir(), dir] }));
  assert.equal(ctx._hooks["execute.before"]?.length, 1);
  assert.equal(ctx._hooks["execute.after"]?.length, 1);
  assert.deepEqual(errors, []);
});

test("trust file: trusting a parent directory does not trust its subdirectories", async () => {
  const { ctx } = await setupWithTrustFile(() => JSON.stringify({ trustedProjects: [os.tmpdir()] }));
  assert.equal(ctx._registrations.length, 0);
});

test("trust file: missing file registers nothing and says which file and project are involved", async () => {
  const { dir, ctx, errors } = await setupWithTrustFile(() => null);
  assert.equal(ctx._registrations.length, 0);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes(TRUST_FILE) && errors[0].includes(dir), errors[0]);
});

for (const [name, text, message] of [
  ["invalid JSON", "{not json", /could not read/],
  ["a null root", "null", /trustedProjects/],
  ["a missing list", "{}", /trustedProjects/],
  ["a string instead of a list", JSON.stringify({ trustedProjects: os.tmpdir() }), /trustedProjects/],
] as const) {
  test(`trust file: ${name} fails closed and is reported`, async () => {
    const { ctx, errors } = await setupWithTrustFile(() => text);
    assert.equal(ctx._registrations.length, 0);
    assert.ok(errors.some((e) => message.test(e)), errors.join("\n"));
  });
}

for (const [name, entry] of [["relative", "some/relative/project"], ["non-string", 42]] as const) {
  test(`trust file: a ${name} entry invalidates the whole file`, async () => {
    const { ctx, errors } = await setupWithTrustFile((dir) => JSON.stringify({ trustedProjects: [dir, entry] }));
    assert.equal(ctx._registrations.length, 0);
    assert.ok(errors.some((e) => /absolute paths/.test(e)), errors.join("\n"));
  });
}

test("trust file: a trust file shipped inside the project does not authorize it", async () => {
  const { ctx } = await setupWithTrustFile((dir) => {
    writeFileSync(path.join(dir, ".opencode", "hooks-trust.json"), JSON.stringify({ trustedProjects: [dir] }));
    return null;
  });
  assert.equal(ctx._registrations.length, 0);
});

test("trust file: the removed environment variables no longer authorize", async () => {
  const names = ["OPENCODE_HOOKS_TRUSTED_PROJECT", "OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT"];
  const previous = names.map((name) => process.env[name]);
  try {
    const { ctx } = await setupWithTrustFile((dir) => {
      for (const name of names) process.env[name] = realpathSync(dir);
      return null;
    });
    assert.equal(ctx._registrations.length, 0);
  } finally {
    names.forEach((name, i) => {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    });
  }
});

test("trust file: an untrusted project without hooks.json is silent", async () => {
  const { errors } = await setupWithTrustFile((dir) => {
    rmSync(path.join(dir, ".opencode", "hooks.json"));
    return null;
  });
  assert.deepEqual(errors, []);
});

// ------------------------------------------- transactional registration ----

/**
 * A context whose `tool.hook` registration for `failOn` throws, while every
 * registration records whether its dispose() actually ran.
 */
function failingContext(directory: string, failOn: string) {
  const disposed: string[] = [];
  const registered: string[] = [];
  return {
    app: { name: "opencode", version: "2.6.6", channel: "stable" },
    location: { directory },
    options: {},
    tool: {
      hook: async (name: string, callback: (input: any) => Promise<void>) => {
        if (name === failOn) throw new Error(`registration failed for ${name}`);
        registered.push(name);
        return { dispose: async () => { disposed.push(name); } };
      },
    },
    _registered: registered,
    _disposed: disposed,
  };
}

test("createPlugin: failed PostToolUse registration disposes PreToolUse and rethrows", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-txn-"));
  writeValidHooks(dir);
  const ctx = failingContext(dir, "execute.after");
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    await assert.rejects(
      async () => await plugin.setup(ctx as any),
      /registration failed for execute\.after/,
      "the original registration error must be preserved",
    );
    assert.deepEqual(ctx._registered, ["execute.before"], "only PreToolUse got registered");
    assert.deepEqual(ctx._disposed, ["execute.before"], "PreToolUse must be disposed on rollback");
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: cleanup disposes all registrations even when one dispose fails", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-txn-"));
  writeValidHooks(dir);
  // Register both hooks successfully, but make the second dispose throw.
  const disposed: string[] = [];
  const ctx = {
    app: { name: "opencode", version: "2.6.6", channel: "stable" },
    location: { directory: dir },
    options: {},
    tool: {
      hook: async (name: string, callback: (input: any) => Promise<void>) => {
        return {
          dispose: async () => {
            disposed.push(name);
            if (name === "execute.after") throw new Error("dispose failed");
          },
        };
      },
    },
    session: { hook: async () => ({ dispose: async () => {} }) },
    _disposed: disposed,
  };
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(typeof cleanup, "function");
    await assert.rejects(() => (cleanup as () => Promise<void>)(), /dispose failed/);
    assert.deepEqual(disposed, ["execute.before", "execute.after"], "both disposes must be attempted");
  });
  rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------- end-to-end block path ----

test("PreToolUse end-to-end: a destructive command is blocked via the adapter", async () => {
  const ctx = fakeContext();
  const groups = [{ matcher: "Bash", hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "pre-tool-block.mjs")}"` }] }];
  await registerToolHooks(ctx as any, "PreToolUse", groups);
  const before = ctx._hooks["execute.before"][0];
  await assert.rejects(
    () => before({ tool: "Bash", sessionID: "ses_1", input: { command: "rm -rf /" } }),
    /blocked: destructive command not allowed/,
  );
  // A safe command is allowed.
  await before({ tool: "Bash", sessionID: "ses_1", input: { command: "ls" } });
});

// ----------------------------------------------------------- Notification ----

const NOTIFICATION_PAYLOAD: NotificationPayload = {
  hook_event_name: "Notification",
  session_id: "ses_1",
  cwd: "/proj",
  notification_type: "permission_prompt",
  message: "bash: rm -rf build",
};

/**
 * A fake `context.event.subscribe` that hands the test a queue of events to
 * emit, records the options it was called with, and lets the test end the
 * stream. The runner is real (via fixtures), so the assertions below exercise
 * the real dispatch path.
 *
 * The queue is drained with an async generator rather than a hand-rolled
 * iterator: Node's type-stripping test runner does not parse the explicit
 * `Promise<{ done: boolean; value?: … }>` return annotation on a method.
 *
 * `settle()` waits for the loop to finish every event emitted so far, not a
 * fixed interval: a per-event counter is incremented once each consumption
 * settles, and `emit` records how many events to wait for. The wait still
 * bounds itself at `SETTLE_MS` so a hung loop cannot wedge the test past its
 * timeout. The generator also watches the abort signal so `dispose()` never
 * hangs on an empty queue.
 */
interface NotificationEvent {
  type: string;
  data: Record<string, unknown>;
}

/** Upper bound only: the normal path settles as soon as the hook exits. */
const SETTLE_MS = 1500;

/**
 * Build an event-stream fake with deterministic synchronization: every
 * `emit`-ed event is consumed by the loop in FIFO order, and `settle()`
 * resolves once a recorded count of them has been dispatched.
 */
function createStreamFake<T>(directory: string) {
  const subscribeCalls: Array<{ types: readonly string[]; signal?: AbortSignal }> = [];
  const queue: T[] = [];
  // Generators parked on an empty queue; `emit` wakes them so the loop can
  // resume and pull the new event.
  const waiters: Array<() => void> = [];
  // Incremented once each event's consumption completes (after `yield`
  // returns to the consumer's `for await` body and `consume()` resolves).
  // `settle()` waits until this reaches the number of emitted events.
  let dispatched = 0;
  return {
    app: { name: "opencode", version: "2.6.6", channel: "stable" },
    location: { directory },
    options: {},
    tool: { hook: async () => ({ dispose: async () => {} }) },
    event: {
      subscribe: (options: { types: readonly string[]; signal?: AbortSignal }) => {
        subscribeCalls.push(options);
        let cursor = 0;
        return (async function* () {
          for (;;) {
            while (cursor < queue.length) {
              const event = queue[cursor++];
              yield event;
              dispatched++;
            }
            if (options.signal?.aborted) return;
            // Park until an event is queued (emit wakes us) or the subscription
            // is aborted (dispose must not hang here).
            await new Promise<void>((resolve) => {
              const wake = () => resolve();
              waiters.push(wake);
              if (options.signal?.aborted) wake();
              options.signal?.addEventListener("abort", wake, { once: true });
            });
          }
        })();
      },
    },
    /** Feed an event to the stream (wakes any parked consumer). */
    emit(event: T): void {
      queue.push(event);
      const wake = waiters.shift();
      wake?.();
    },
    /** Resolve once every event emitted so far has been dispatched. */
    async settle(): Promise<void> {
      const target = queue.length;
      const deadline = Date.now() + SETTLE_MS;
      while (dispatched < target && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
    },
    _subscribeCalls: subscribeCalls,
  };
}

function fakeNotificationContext(directory = "/proj") {
  return createStreamFake<NotificationEvent>(directory);
}

const PERMISSION_EVENT = {
  type: "permission.asked",
  data: { id: "perm_1", sessionID: "ses_1", action: "bash", resources: ["rm -rf build"], message: "needs approval" },
};

const FORM_EVENT = {
  type: "form.created",
  data: { form: { id: "form_1", sessionID: "ses_1", title: "Pick a deploy target" } },
};

test("dispatchNotification: runs every group in order and never blocks", async () => {
  const groups = [
    { hooks: [{ type: "command" as const, command: nodeCmd("ok") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("fail") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("block") }] },
  ];
  const outcome = await dispatchNotification(groups, NOTIFICATION_PAYLOAD);
  assert.equal(outcome.results.length, 3);
  assert.deepEqual(outcome.results.map((r) => r.outcome), ["success", "failure", "blocked"], "exit 2 must not stop an informational run");
  assert.equal(outcome.results.length, 3); // no `allowed`/`blocked` decision is exposed
});

test("dispatchNotification: empty groups run nothing", async () => {
  const outcome = await dispatchNotification([], NOTIFICATION_PAYLOAD);
  assert.equal(outcome.results.length, 0);
});

test("registerNotificationHooks: empty groups subscribe to nothing", async () => {
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, []);
  assert.equal(ctx._subscribeCalls.length, 0, "no Notification config must not subscribe");
  await reg.dispose();
});

test("registerNotificationHooks: one subscription covers both event types", async () => {
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }]);
  assert.equal(ctx._subscribeCalls.length, 1);
  assert.deepEqual(ctx._subscribeCalls[0].types, [...NOTIFICATION_EVENT_TYPES]);
  assert.ok(ctx._subscribeCalls[0].signal instanceof AbortSignal, "subscription must carry a signal so disposal can abort it");
  await reg.dispose();
});

test("registerNotificationHooks: permission.asked maps to permission_prompt with the right payload", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const outFile = path.join(dir, "permission.json");
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }]);
  ctx.emit(PERMISSION_EVENT);
  await ctx.settle();
  const recorded = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(recorded.hook_event_name, "Notification");
  assert.equal(recorded.session_id, "ses_1");
  assert.equal(recorded.cwd, "/proj");
  assert.equal(recorded.notification_type, "permission_prompt");
  assert.equal(recorded.message, "bash: rm -rf build — needs approval");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerNotificationHooks: form.created maps to question_prompt with the form title", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const outFile = path.join(dir, "question.json");
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }]);
  ctx.emit(FORM_EVENT);
  await ctx.settle();
  const recorded = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(recorded.hook_event_name, "Notification");
  assert.equal(recorded.session_id, "ses_1");
  assert.equal(recorded.notification_type, "question_prompt");
  assert.equal(recorded.message, "Pick a deploy target");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerNotificationHooks: matcher filters on notification_type", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const outFile = path.join(dir, "matched.json");
  const ctx = fakeNotificationContext();
  // Only permission prompts notify; the form event must not run the hook.
  const reg = await registerNotificationHooks(ctx as any, [{ matcher: "permission_prompt", hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }]);
  ctx.emit(FORM_EVENT);
  await ctx.settle();
  assert.ok(!existsSync(outFile), "a non-matching notification_type must not run the hook");
  ctx.emit(PERMISSION_EVENT);
  await ctx.settle();
  assert.ok(existsSync(outFile), "a matching notification_type must run the hook");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerNotificationHooks: an omitted matcher matches both notification types", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const outFile = path.join(dir, "both.json");
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }]);
  ctx.emit(PERMISSION_EVENT);
  await ctx.settle();
  assert.ok(existsSync(outFile), "permission_prompt must match an omitted matcher");
  rmSync(outFile);
  ctx.emit({ type: "form.created", data: { form: { id: "form_2", sessionID: "ses_1", title: "Second form" } } });
  await ctx.settle();
  assert.ok(existsSync(outFile), "question_prompt must also match an omitted matcher");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerNotificationHooks: redelivered events do not re-run hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const outFile = path.join(dir, "dupes.json");
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo >> "${outFile}"` }] }]);
  ctx.emit(PERMISSION_EVENT);
  await ctx.settle();
  ctx.emit(PERMISSION_EVENT); // same id/session: a redelivery
  await ctx.settle();
  const runs = readFileSync(outFile, "utf8").trim().split("\n").length;
  assert.equal(runs, 1, "a redelivered event must not run its hooks twice");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerNotificationHooks: the same request id in another session is a separate notification", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const outFile = path.join(dir, "sessions.json");
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo >> "${outFile}"` }] }]);
  ctx.emit(PERMISSION_EVENT);
  await ctx.settle();
  ctx.emit({ type: "permission.asked", data: { id: "perm_1", sessionID: "ses_2", action: "bash", resources: [] } });
  await ctx.settle();
  const runs = readFileSync(outFile, "utf8").trim().split("\n").length;
  assert.equal(runs, 2, "sessions must stay isolated");
  const lines = readFileSync(outFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.session_id), ["ses_1", "ses_2"]);
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerNotificationHooks: a failing hook is reported and the loop keeps going", async () => {
  const ctx = fakeNotificationContext();
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: nodeCmd("fail") }] }]);
    ctx.emit(PERMISSION_EVENT);
    await ctx.settle();
    assert.ok(errors.some((e) => /hook failed/.test(e)), "a hook failure must be reported, not swallowed");
    // The subscription must still be usable afterwards.
    ctx.emit(FORM_EVENT);
    await ctx.settle();
    await reg.dispose();
  } finally {
    console.error = origError;
  }
});

test("registerNotificationHooks: a timed-out hook is reported and does not block the lifecycle", async () => {
  const ctx = fakeNotificationContext();
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: nodeCmd("hang"), timeout: 200 }] }]);
    ctx.emit(PERMISSION_EVENT);
    await ctx.settle();
    assert.ok(errors.some((e) => /timed out/.test(e)), "a timeout must be reported");
    await reg.dispose();
  } finally {
    console.error = origError;
  }
});

test("registerNotificationHooks: a subscription that throws propagates to the caller", async () => {
  // Subscribe happens before the detached loop starts, so a transport failure
  // surfaces here rather than as an unhandled rejection. `createPlugin` relies
  // on this to roll back the tool hooks it already registered.
  const ctx = {
    app: { name: "opencode", version: "2.6.6", channel: "stable" },
    location: { directory: "/proj" },
    options: {},
    tool: { hook: async () => ({ dispose: async () => {} }) },
    event: {
      subscribe: () => {
        throw new Error("transport unavailable");
      },
    },
  };
  await assert.rejects(
    async () => await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }]),
    /transport unavailable/,
  );
});

test("registerNotificationHooks: disposal aborts the subscription and starts no further hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const outFile = path.join(dir, "after-dispose.json");
  const ctx = fakeNotificationContext();
  const reg = await registerNotificationHooks(ctx as any, [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }]);
  assert.ok(ctx._subscribeCalls[0].signal instanceof AbortSignal);
  const signal = ctx._subscribeCalls[0].signal as AbortSignal;
  await reg.dispose();
  assert.ok(signal.aborted, "disposal must abort the subscription");
  // An event arriving after disposal must not start a hook.
  ctx.emit(PERMISSION_EVENT);
  await ctx.settle();
  assert.ok(!existsSync(outFile), "no hook may run after disposal begins");
  await reg.dispose(); // idempotent
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: untrusted project subscribes to no notifications", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ hooks: { Notification: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }] } }));
  const ctx = fakeNotificationContext(dir);
  const plugin = createPlugin();
  await plugin.setup(ctx as any);
  assert.equal(ctx._subscribeCalls.length, 0, "an untrusted project must not subscribe");
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: missing Notification config subscribes to nothing", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }] } }),
  );
  const ctx = fakeNotificationContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._subscribeCalls.length, 0, "no Notification config must not subscribe");
    if (typeof cleanup === "function") await cleanup();
    assert.ok(ctx._subscribeCalls.length === 0);
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: trusted project with Notification config subscribes once and disposes on cleanup", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        Notification: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
      },
    }),
  );
  const ctx = fakeNotificationContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._subscribeCalls.length, 1);
    const signal = ctx._subscribeCalls[0].signal as AbortSignal;
    if (typeof cleanup === "function") await cleanup();
    assert.ok(signal.aborted, "cleanup must abort the notification subscription");
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: a failed Notification registration disposes the tool hooks and rethrows", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-notif-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        PostToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        Notification: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
      },
    }),
  );
  const disposed: string[] = [];
  const ctx = {
    app: { name: "opencode", version: "2.6.6", channel: "stable" },
    location: { directory: dir },
    options: {},
    tool: {
      hook: async (name: string) => ({ dispose: async () => { disposed.push(name); } }),
    },
    event: {
      subscribe: () => {
        throw new Error("subscription refused");
      },
    },
    _disposed: disposed,
  };
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
      await assert.rejects(async () => await plugin.setup(ctx as any), /subscription refused/, "the original error must be preserved");
    assert.deepEqual(disposed, ["execute.before", "execute.after"], "both tool registrations must be rolled back");
  });
  rmSync(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------- Completion ----

const IDLE_HOOK_NAME = "experimental.idle";

/** Records session hook registrations and disposals for the createPlugin tests. */
function fakeCompletionContext(directory: string) {
  const sessionHooks: Record<string, unknown[]> = {};
  const disposed: string[] = [];
  return {
    ...fakeContext(directory),
    session: {
      hook: async (name: string, callback: unknown) => {
        (sessionHooks[name] ??= []).push(callback);
        return { dispose: async () => void disposed.push(name) };
      },
    },
    _sessionHooks: sessionHooks,
    _disposed: disposed,
  };
}
test("createPlugin: untrusted project registers no completion hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }] } }));
  const ctx = fakeCompletionContext(dir);
  const plugin = createPlugin();
  await plugin.setup(ctx as any);
  assert.equal(ctx._sessionHooks[IDLE_HOOK_NAME]?.length ?? 0, 0, "an untrusted project must not register the idle hook");
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: missing Stop config registers no completion hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }] } }));
  const ctx = fakeCompletionContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._sessionHooks[IDLE_HOOK_NAME]?.length ?? 0, 0, "no Stop config must not register the idle hook");
    if (typeof cleanup === "function") await cleanup();
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: trusted project with Stop config registers the idle hook once and disposes on cleanup", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        Stop: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        SubagentStop: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
      },
    }),
  );
  const ctx = fakeCompletionContext(dir);
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    const cleanup = await plugin.setup(ctx as any);
    assert.equal(ctx._sessionHooks[IDLE_HOOK_NAME].length, 1, "one idle registration covers both Stop and SubagentStop");
    if (typeof cleanup === "function") await cleanup();
    assert.deepEqual(ctx._disposed.sort(), [IDLE_HOOK_NAME, "experimental.step"], "cleanup must dispose the completion registration");
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: a failed completion registration disposes the prior registrations and rethrows", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const file = path.join(dir, ".opencode", "hooks.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        PostToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        Notification: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
        Stop: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
      },
    }),
  );
  const disposed: string[] = [];
  const ctx = {
    app: { name: "opencode", version: "2.6.6", channel: "stable" },
    location: { directory: dir },
    options: {},
    tool: {
      hook: async (name: string) => ({ dispose: async () => { disposed.push(name); } }),
    },
    event: {
      subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }) }),
    },
    session: {
      hook: async () => {
        throw new Error("idle registration refused");
      },
      get: async () => ({ id: "x" }),
    },
    _disposed: disposed,
  };
  const plugin = createPlugin();
  await withTrustedProject(dir, async () => {
    await assert.rejects(async () => await plugin.setup(ctx as any), /idle registration refused/, "the original error must be preserved");
    assert.deepEqual(disposed, ["execute.before", "execute.after"], "the tool registrations must be rolled back");
  });
  rmSync(dir, { recursive: true, force: true });
});
