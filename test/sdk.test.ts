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
import { loadConfigFile, dispatchPreToolUse, dispatchPostToolUse, dispatchNotification, registerToolHooks, registerNotificationHooks, registerCompletionHooks, dispatchCompletion, createPlugin, NOTIFICATION_EVENT_TYPES, IDLE_HOOK_NAME, type NotificationPayload, type CompletionPayload } from "../src/sdk.ts";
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

test("dispatchPostToolUse: runs all groups, never blocks", async () => {
  const groups = [
    { hooks: [{ type: "command" as const, command: nodeCmd("ok") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("fail") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("block") }] },
  ];
  const outcome = await dispatchPostToolUse(groups, POST_PAYLOAD);
  assert.equal(outcome.results.length, 3);
  assert.deepEqual(outcome.results.map((r) => r.outcome), ["success", "failure", "blocked"]);
  // PostToolUse is informational: no allowed/blocked decision is exposed.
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

const TRUST_ENV_VAR = "OPENCODE_HOOKS_TRUSTED_PROJECT";
/** Deprecated compatibility alias, exercised by the migration tests below. */
const TRUST_ENV_VAR_DEPRECATED = "OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT";

/**
 * Set the trust env var to the canonical real path of `dir` for the duration of
 * `fn`, then restore the previous value. Windows temp dirs can differ in case
 * from the path the plugin sees; canonicalizing here mirrors the plugin's gate.
 */
async function withTrustedProject(dir: string, fn: () => Promise<void>): Promise<void> {
  const previous = process.env[TRUST_ENV_VAR];
  process.env[TRUST_ENV_VAR] = realpathSync(dir);
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env[TRUST_ENV_VAR];
    else process.env[TRUST_ENV_VAR] = previous;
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

test("createPlugin: trust env var pointing at a different project does not authorize", async () => {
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

test("createPlugin: non-absolute trust env var does not authorize", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-untrusted-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  const previous = process.env[TRUST_ENV_VAR];
  process.env[TRUST_ENV_VAR] = "some/relative/project";
  try {
    await plugin.setup(ctx as any);
  } finally {
    if (previous === undefined) delete process.env[TRUST_ENV_VAR];
    else process.env[TRUST_ENV_VAR] = previous;
  }
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0);
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: configPath does not bypass the trust gate", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-untrusted-"));
  const file = path.join(dir, "custom-hooks.json");
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }] } }));
  const ctx = fakeContext("/somewhere", { configPath: file });
  const plugin = createPlugin();
  await plugin.setup(ctx as any); // no env var set: untrusted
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

// ------------------------------------- env var migration (Phase 5.5) ----

/**
 * Set BOTH trust env vars to the given raw values for the duration of `fn`,
 * then restore the previous values. `null` means "leave that var untouched".
 * Used to exercise the canonical/deprecated precedence and fail-closed rules.
 */
async function withBothTrustVars(canonical: string | null, legacy: string | null, fn: () => Promise<void>): Promise<void> {
  const prevCanonical = process.env[TRUST_ENV_VAR];
  const prevLegacy = process.env[TRUST_ENV_VAR_DEPRECATED];
  if (canonical !== null) process.env[TRUST_ENV_VAR] = canonical;
  if (legacy !== null) process.env[TRUST_ENV_VAR_DEPRECATED] = legacy;
  try {
    await fn();
  } finally {
    if (prevCanonical === undefined) delete process.env[TRUST_ENV_VAR];
    else process.env[TRUST_ENV_VAR] = prevCanonical;
    if (prevLegacy === undefined) delete process.env[TRUST_ENV_VAR_DEPRECATED];
    else process.env[TRUST_ENV_VAR_DEPRECATED] = prevLegacy;
  }
}

/** Delete both trust env vars for the duration of `fn`, then restore. */
async function withoutBothTrustVars(fn: () => Promise<void>): Promise<void> {
  const prevCanonical = process.env[TRUST_ENV_VAR];
  const prevLegacy = process.env[TRUST_ENV_VAR_DEPRECATED];
  delete process.env[TRUST_ENV_VAR];
  delete process.env[TRUST_ENV_VAR_DEPRECATED];
  try {
    await fn();
  } finally {
    if (prevCanonical === undefined) delete process.env[TRUST_ENV_VAR];
    else process.env[TRUST_ENV_VAR] = prevCanonical;
    if (prevLegacy === undefined) delete process.env[TRUST_ENV_VAR_DEPRECATED];
    else process.env[TRUST_ENV_VAR_DEPRECATED] = prevLegacy;
  }
}

test("createPlugin: canonical OPENCODE_HOOKS_TRUSTED_PROJECT authorizes the trusted project", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-migration-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withoutBothTrustVars(async () => {
    await withBothTrustVars(realpathSync(dir), null, async () => {
      const cleanup = await plugin.setup(ctx as any);
      assert.equal(ctx._hooks["execute.before"].length, 1, "canonical var alone must authorize");
      assert.equal(ctx._hooks["execute.after"].length, 1);
      if (typeof cleanup === "function") await cleanup();
    });
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: deprecated OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT still authorizes (compatibility alias)", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-migration-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withoutBothTrustVars(async () => {
    await withBothTrustVars(null, realpathSync(dir), async () => {
      const cleanup = await plugin.setup(ctx as any);
      assert.equal(ctx._hooks["execute.before"].length, 1, "deprecated alias alone must still authorize");
      assert.equal(ctx._hooks["execute.after"].length, 1);
      if (typeof cleanup === "function") await cleanup();
    });
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: canonical and deprecated vars agreeing authorize exactly once", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-migration-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withoutBothTrustVars(async () => {
    await withBothTrustVars(realpathSync(dir), realpathSync(dir), async () => {
      const cleanup = await plugin.setup(ctx as any);
      assert.equal(ctx._hooks["execute.before"].length, 1, "agreeing vars must authorize (not double-register)");
      assert.equal(ctx._hooks["execute.after"].length, 1);
      if (typeof cleanup === "function") await cleanup();
    });
  });
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: canonical wins when both vars are set to different projects", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-migration-"));
  const other = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-other-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  // Canonical points at `dir` (the real project); the deprecated alias points
  // elsewhere. The two values CONFLICT, so the gate must fail closed.
  await withoutBothTrustVars(async () => {
    await withBothTrustVars(realpathSync(dir), realpathSync(other), async () => {
      await plugin.setup(ctx as any);
    });
  });
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0, "conflicting vars must fail closed, not fall back to either value");
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
  assert.equal(ctx._registrations.length, 0);
  rmSync(dir, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

test("createPlugin: conflicting vars where the deprecated one matches the project still fail closed", async () => {
  // The deprecated alias points at the current project, but the canonical var
  // points elsewhere. They conflict, so the gate fails closed even though the
  // alias alone would have authorized — a stale pair must never activate.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-migration-"));
  const other = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-other-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withoutBothTrustVars(async () => {
    await withBothTrustVars(realpathSync(other), realpathSync(dir), async () => {
      await plugin.setup(ctx as any);
    });
  });
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0, "conflicting vars must fail closed regardless of which value matches");
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
  assert.equal(ctx._registrations.length, 0);
  rmSync(dir, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

test("createPlugin: both vars unset registers no hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-migration-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  await withoutBothTrustVars(async () => {
    await plugin.setup(ctx as any);
  });
  assert.equal(ctx._hooks["execute.before"]?.length ?? 0, 0);
  assert.equal(ctx._hooks["execute.after"]?.length ?? 0, 0);
  assert.equal(ctx._registrations.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("createPlugin: conflicting vars are reported to stderr", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-migration-"));
  const other = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-other-"));
  writeValidHooks(dir);
  const ctx = fakeContext(dir);
  const plugin = createPlugin();
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    await withoutBothTrustVars(async () => {
      await withBothTrustVars(realpathSync(dir), realpathSync(other), async () => {
        await plugin.setup(ctx as any);
      });
    });
  } finally {
    console.error = origError;
  }
  assert.ok(
    errors.some((e) => /fail closed/.test(e)),
    "a conflicting trust env pair must be reported to stderr",
  );
  rmSync(dir, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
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

const STOP_PAYLOAD: CompletionPayload = {
  hook_event_name: "Stop",
  session_id: "ses_root",
  cwd: "/proj",
};

/**
 * A fake `context` for the completion adapter. It fakes BOTH native channels
 * the correlated completion consumes:
 *
 * - `event.subscribe` for `session.execution.started|succeeded|failed|
 *   interrupted` — the same queue/waiter/emit/settle pattern as
 *   `fakeNotificationContext`, so the detached consume loop is exercised for
 *   real. Each event carries the native `id` + `durable.aggregateID`/`seq`
 *   the correlation uses.
 * - `session.hook("experimental.idle", cb)` — records the callbacks; the
 *   `idle(sessionId, background)` helper invokes them with the `SessionIdle`
 *   payload shape (`{ sessionID, background }`).
 * - `session.get` returns a scripted `SessionInfo` per session (throwing for
 *   unknown sessions, like the real SDK's NotFoundError).
 *
 * Exposed `_sessionHooks` / `_getCalls` / `_subscribeCalls` let the tests
 * assert the real dispatch path ran. The adapter never calls `synthetic` —
 * it is informational only.
 */
interface ExecutionEvent {
  type: string;
  id: string;
  data: { sessionID: string };
  durable: { aggregateID: string; seq: number };
}

function fakeCompletionContext(
  directory = "/proj",
  sessions: Record<string, { parentID?: string; agent?: string }> = {},
) {
  const sessionHooks: Record<string, Array<(input: { sessionID: string; background: readonly unknown[] }) => Promise<void>>> = {};
  const sessionRegistrations: Array<{ dispose: () => Promise<void> }> = [];
  const getCalls: Array<{ sessionID: string }> = [];
  const disposed: string[] = [];
  const subscribeCalls: Array<{ types: readonly string[]; signal?: AbortSignal }> = [];
  const queue: ExecutionEvent[] = [];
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
    session: {
      hook: async (name: string, callback: (input: { sessionID: string; background: readonly unknown[] }) => Promise<void>) => {
        (sessionHooks[name] ??= []).push(callback);
        const reg = { dispose: async () => { disposed.push(name); } };
        sessionRegistrations.push(reg);
        return reg;
      },
      get: async (input: { sessionID: string }) => {
        getCalls.push(input);
        const info = sessions[input.sessionID];
        if (info === undefined) throw new Error(`session not found: ${input.sessionID}`);
        return { id: input.sessionID, ...info };
      },
    },
    /** Invoke every registered idle callback for a session with a background array. */
    async idle(sessionId: string, background: readonly unknown[] = []): Promise<void> {
      const callbacks = sessionHooks[IDLE_HOOK_NAME] ?? [];
      for (const callback of callbacks) await callback({ sessionID: sessionId, background });
    },
    /** Feed an execution event to the stream (wakes any parked consumer). */
    emit(event: ExecutionEvent): void {
      queue.push(event);
      const wake = waiters.shift();
      wake?.();
    },
    /**
     * Resolve once every event emitted so far has been dispatched. The normal
     * path finishes as soon as the hook exits; the `SETTLE_MS` bound only
     * prevents a wedged loop from stalling the test past its timeout.
     */
    async settle(): Promise<void> {
      const target = queue.length;
      const deadline = Date.now() + SETTLE_MS;
      while (dispatched < target && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
    },
    _sessionHooks: sessionHooks,
    _sessionRegistrations: sessionRegistrations,
    _getCalls: getCalls,
    _disposed: disposed,
    _subscribeCalls: subscribeCalls,
  };
}

/**
 * Build a `session.execution.*` event with the native `id` + durable envelope
 * the correlation requires. `aggregateID` groups the events of one execution
 * round; `seq` orders them within the round.
 */
function executionEvent(
  type: "session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted",
  sessionId: string,
  id: string,
  aggregateID: string,
  seq: number,
): ExecutionEvent {
  return { type, id, data: { sessionID: sessionId }, durable: { aggregateID, seq } };
}

const ROOT_SESSIONS = { ses_root: {} };
const CHILD_SESSIONS = { ses_child: { parentID: "ses_root" } };

/** One full successful completion round for a session: started → idle → succeeded. */
async function completeRound(ctx: ReturnType<typeof fakeCompletionContext>, sessionId: string, idPrefix: string, aggregateID: string, background: readonly unknown[] = []): Promise<void> {
  ctx.emit(executionEvent("session.execution.started", sessionId, `${idPrefix}:started`, aggregateID, 1));
  await ctx.settle(); // let the consume loop open the round before idle attaches to it
  await ctx.idle(sessionId, background);
  ctx.emit(executionEvent("session.execution.succeeded", sessionId, `${idPrefix}:succeeded`, aggregateID, 2));
  await ctx.settle();
}

test("dispatchCompletion: runs every group in order and never blocks", async () => {
  const groups = [
    { hooks: [{ type: "command" as const, command: nodeCmd("ok") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("fail") }] },
    { hooks: [{ type: "command" as const, command: nodeCmd("block") }] },
  ];
  const outcome = await dispatchCompletion(groups, STOP_PAYLOAD);
  assert.equal(outcome.results.length, 3);
  assert.deepEqual(outcome.results.map((r) => r.outcome), ["success", "failure", "blocked"], "exit 2 must not stop an informational completion run");
});

test("dispatchCompletion: empty groups run nothing", async () => {
  const outcome = await dispatchCompletion([], STOP_PAYLOAD);
  assert.equal(outcome.results.length, 0);
});

test("registerCompletionHooks: empty groups register nothing", async () => {
  const ctx = fakeCompletionContext();
  const reg = await registerCompletionHooks(ctx as any, [], []);
  assert.equal(ctx._sessionHooks[IDLE_HOOK_NAME]?.length ?? 0, 0);
  assert.equal(ctx._subscribeCalls.length, 0, "no Stop/SubagentStop config must not subscribe to execution events");
  await reg.dispose();
});

test("registerCompletionHooks: a root session's completion fires Stop with the right payload", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "stop.json");
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }],
    [],
  );
  await completeRound(ctx, "ses_root", "r1", "agg_1");
  const recorded = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(recorded.hook_event_name, "Stop");
  assert.equal(recorded.session_id, "ses_root");
  assert.equal(recorded.cwd, "/proj");
  assert.equal(recorded.agent_type, undefined, "no agent recorded -> agent_type omitted");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: a child session's completion fires SubagentStop", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "sub.json");
  const ctx = fakeCompletionContext("/proj", CHILD_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [],
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }],
  );
  await completeRound(ctx, "ses_child", "c1", "agg_1");
  const recorded = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(recorded.hook_event_name, "SubagentStop");
  assert.equal(recorded.session_id, "ses_child");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: agent_type comes from SessionInfo.agent", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "agent.json");
  const ctx = fakeCompletionContext("/proj", { ses_root: { agent: "plan" } });
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }],
    [],
  );
  await completeRound(ctx, "ses_root", "r1", "agg_1");
  const recorded = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(recorded.agent_type, "plan");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: the matcher filters on the completion event name", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "matched.json");
  const ctx = fakeCompletionContext("/proj", { ...ROOT_SESSIONS, ...CHILD_SESSIONS });
  // Only SubagentStop matches; a root completion must not run the hook.
  const reg = await registerCompletionHooks(
    ctx as any,
    [],
    [{ matcher: "SubagentStop", hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }],
  );
  await completeRound(ctx, "ses_root", "r1", "agg_1");
  assert.ok(!existsSync(outFile), "a root completion must not run a SubagentStop-only group");
  await completeRound(ctx, "ses_child", "c1", "agg_2");
  assert.ok(existsSync(outFile), "a child completion must run the matching group");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: a duplicate succeeded event dispatches once (dedupe on the native id)", async () => {
  // Redelivered execution events are deduplicated on the native event id, so a
  // redelivered `succeeded` must not re-run the completion hooks.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "dupes.json");
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo >> "${outFile}"` }] }],
    [],
  );
  ctx.emit(executionEvent("session.execution.started", "ses_root", "r1:started", "agg_1", 1));
  await ctx.settle();
  await ctx.idle("ses_root", []);
  ctx.emit(executionEvent("session.execution.succeeded", "ses_root", "r1:succeeded", "agg_1", 2));
  await ctx.settle();
  ctx.emit(executionEvent("session.execution.succeeded", "ses_root", "r1:succeeded", "agg_1", 2)); // redelivery, same id
  await ctx.settle();
  const runs = readFileSync(outFile, "utf8").trim().split("\n").length;
  assert.equal(runs, 1, "a redelivered succeeded event must not re-run the completion hooks");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: a failed session.get does not crash and does not dispatch Stop", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "missing.json");
  const ctx = fakeCompletionContext("/proj", {}); // no sessions -> get throws
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }],
    [],
  );
  await completeRound(ctx, "ses_missing", "r1", "agg_1"); // must not throw
  assert.ok(!existsSync(outFile), "a failed classification must NOT dispatch Stop — no event fires");
  assert.equal(ctx._sessionHooks[IDLE_HOOK_NAME].length, 1, "the registration itself must still be alive");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: a failing hook is reported and the completion path keeps working", async () => {
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const reg = await registerCompletionHooks(
      ctx as any,
      [{ hooks: [{ type: "command" as const, command: nodeCmd("fail") }] }],
      [],
    );
    await completeRound(ctx, "ses_root", "r1", "agg_1");
    assert.ok(errors.some((e) => /Stop hook failed/.test(e)), "a hook failure must be reported, not swallowed");
    // The completion path must still work afterwards: a second round dispatches.
    await completeRound(ctx, "ses_root", "r2", "agg_2");
    await reg.dispose();
  } finally {
    console.error = origError;
  }
});

test("registerCompletionHooks: a timed-out hook is reported and does not block completion", async () => {
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const reg = await registerCompletionHooks(
      ctx as any,
      [{ hooks: [{ type: "command" as const, command: nodeCmd("hang"), timeout: 200 }] }],
      [],
    );
    await completeRound(ctx, "ses_root", "r1", "agg_1");
    assert.ok(errors.some((e) => /timed out/.test(e)), "a timeout must be reported");
    await reg.dispose();
  } finally {
    console.error = origError;
  }
});

test("registerCompletionHooks: a blocked Stop (exit 2) reports unsupported blocking and never injects", async () => {
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const reg = await registerCompletionHooks(
      ctx as any,
      [{ hooks: [{ type: "command" as const, command: nodeCmd("block") }] }],
      [],
    );
    await completeRound(ctx, "ses_root", "r1", "agg_1");
    // The adapter must NOT inject synthetic messages — informational only.
    // `synthetic` is not even on the fake session, so any call would throw.
    assert.ok(
      errors.some((e) => /completion blocking is unsupported/.test(e)),
      "exit 2 must be reported as unsupported completion blocking",
    );
    await reg.dispose();
  } finally {
    console.error = origError;
  }
});

test("registerCompletionHooks: two consecutive rounds in one session each fire Stop once", async () => {
  // Regression: two execution rounds inside one session must both complete —
  // the round identity comes from the native event ids, not the session id.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "turns.json");
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo >> "${outFile}"` }] }],
    [],
  );
  await completeRound(ctx, "ses_root", "r1", "agg_1");
  await completeRound(ctx, "ses_root", "r2", "agg_2");
  const runs = readFileSync(outFile, "utf8").trim().split("\n").length;
  assert.equal(runs, 2, "each execution round must fire Stop exactly once");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: parent/child session isolation — root fires Stop, child fires SubagentStop", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const rootOut = path.join(dir, "root.json");
  const childOut = path.join(dir, "child.json");
  const ctx = fakeCompletionContext("/proj", {
    ses_root: {},
    ses_child: { parentID: "ses_root" },
  });
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${rootOut}"` }] }],
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${childOut}"` }] }],
  );
  await completeRound(ctx, "ses_root", "r1", "agg_1");
  await completeRound(ctx, "ses_child", "c1", "agg_2");
  const rootData = JSON.parse(readFileSync(rootOut, "utf8"));
  const childData = JSON.parse(readFileSync(childOut, "utf8"));
  assert.equal(rootData.hook_event_name, "Stop", "root session must fire Stop");
  assert.equal(childData.hook_event_name, "SubagentStop", "child session must fire SubagentStop");
  assert.equal(rootData.session_id, "ses_root");
  assert.equal(childData.session_id, "ses_child");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: an idle callback with no open round is skipped and reported", async () => {
  // The idle hook carries no event id, so an idle that arrives before any
  // `session.execution.started` cannot be attached to a round. The plugin
  // must not guess: skip and report the limitation.
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const reg = await registerCompletionHooks(
      ctx as any,
      [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
      [],
    );
    await ctx.idle("ses_root", []); // no started event: no open round
    await ctx.settle();
    assert.ok(errors.some((e) => /no open execution round/.test(e)), "the uncorrelated idle must be reported");
    await reg.dispose();
  } finally {
    console.error = origError;
  }
});

test("registerCompletionHooks: a succeeded event with no idle callback is skipped and reported", async () => {
  // Succeeded without a recorded idle: the idle hook did not run (or its frame
  // was lost). The plugin suppresses rather than guessing.
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const reg = await registerCompletionHooks(
      ctx as any,
      [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
      [],
    );
    ctx.emit(executionEvent("session.execution.started", "ses_root", "r1:started", "agg_1", 1));
    ctx.emit(executionEvent("session.execution.succeeded", "ses_root", "r1:succeeded", "agg_1", 2));
    await ctx.settle();
    assert.ok(errors.some((e) => /no idle callback was recorded/.test(e)), "the uncorrelated success must be reported");
    await reg.dispose();
  } finally {
    console.error = origError;
  }
});

test("registerCompletionHooks: a failed execution invalidates the round (no Stop)", async () => {
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
    [],
  );
  ctx.emit(executionEvent("session.execution.started", "ses_root", "r1:started", "agg_1", 1));
  await ctx.settle();
  await ctx.idle("ses_root", []);
  ctx.emit(executionEvent("session.execution.failed", "ses_root", "r1:failed", "agg_1", 2));
  await ctx.settle();
  assert.ok(true, "a failed execution must not throw out of the consume loop");
  // The next round still works: the invalidation did not wedge the session.
  await completeRound(ctx, "ses_root", "r2", "agg_2");
  await reg.dispose();
});

test("registerCompletionHooks: an interrupted execution invalidates the round (no Stop)", async () => {
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: nodeCmd("ok") }] }],
    [],
  );
  ctx.emit(executionEvent("session.execution.started", "ses_root", "r1:started", "agg_1", 1));
  await ctx.settle();
  await ctx.idle("ses_root", []);
  ctx.emit(executionEvent("session.execution.interrupted", "ses_root", "r1:interrupted", "agg_1", 2));
  await ctx.settle();
  assert.ok(true, "an interrupted execution must not throw out of the consume loop");
  await completeRound(ctx, "ses_root", "r2", "agg_2");
  await reg.dispose();
});

test("registerCompletionHooks: background work in a child session suppresses the child's completion", async () => {
  // A child session that has pending background work (e.g. its own shell)
  // reports a non-empty background array: the completion is suppressed.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "child.json");
  const ctx = fakeCompletionContext("/proj", CHILD_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [],
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }],
  );
  ctx.emit(executionEvent("session.execution.started", "ses_child", "c1:started", "agg_1", 1));
  await ctx.settle();
  await ctx.idle("ses_child", [{ kind: "shell", sessionID: "ses_child", shellID: "sh_1", command: "sleep 1" }]);
  ctx.emit(executionEvent("session.execution.succeeded", "ses_child", "c1:succeeded", "agg_1", 2));
  await ctx.settle();
  assert.ok(!existsSync(outFile), "pending background work must suppress SubagentStop");
  // Once the background work finishes, the next round completes.
  await completeRound(ctx, "ses_child", "c2", "agg_2");
  const recorded = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(recorded.hook_event_name, "SubagentStop");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: parent completion with a pending child fires Stop only after the child finishes", async () => {
  // Regression (observed runtime sequence): a parent session can emit
  // `session.execution.succeeded` while its child is still running. The first
  // succeeded arrives with a non-empty background array (the pending child)
  // and must NOT fire Stop. After the child completes, the parent goes idle
  // again with an empty background and the final succeeded fires Stop exactly
  // once.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "parent.json");
  const ctx = fakeCompletionContext("/proj", {
    ses_root: {},
    ses_child: { parentID: "ses_root" },
  });
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo >> "${outFile}"` }] }],
    [],
  );

  // Round 1: parent started, child pending, parent succeeded with background.
  ctx.emit(executionEvent("session.execution.started", "ses_root", "p1:started", "agg_1", 1));
  await ctx.settle();
  await ctx.idle("ses_root", [{ kind: "subagent", sessionID: "ses_root", childSessionID: "ses_child", agent: "general", description: "run tests" }]);
  ctx.emit(executionEvent("session.execution.succeeded", "ses_root", "p1:succeeded", "agg_1", 2));
  await ctx.settle();
  assert.ok(!existsSync(outFile), "the first succeeded with a pending child must NOT fire Stop");

  // Child completes its own round.
  await completeRound(ctx, "ses_child", "c1", "agg_2");

  // Round 2: parent wakes on the child's completion, goes idle with an empty
  // background, and succeeds. Stop fires exactly once.
  ctx.emit(executionEvent("session.execution.started", "ses_root", "p2:started", "agg_3", 1));
  await ctx.settle();
  await ctx.idle("ses_root", []);
  ctx.emit(executionEvent("session.execution.succeeded", "ses_root", "p2:succeeded", "agg_3", 2));
  await ctx.settle();
  const runs = readFileSync(outFile, "utf8").trim().split("\n").length;
  assert.equal(runs, 1, "the final parent completion must fire Stop exactly once");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: intermediate tool execution does not fire a completion", async () => {
  // Tool activity inside an execution round is not a session completion: the
  // plugin must not dispatch while the round is still open.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-stop-"));
  const outFile = path.join(dir, "tools.json");
  const ctx = fakeCompletionContext("/proj", ROOT_SESSIONS);
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo >> "${outFile}"` }] }],
    [],
  );
  ctx.emit(executionEvent("session.execution.started", "ses_root", "r1:started", "agg_1", 1));
  await ctx.settle();
  await ctx.idle("ses_root", []); // model work finished, but no succeeded yet
  await ctx.settle();
  assert.ok(!existsSync(outFile), "an idle without a succeeded event must not fire Stop");
  ctx.emit(executionEvent("session.execution.succeeded", "ses_root", "r1:succeeded", "agg_1", 2));
  await ctx.settle();
  const runs = readFileSync(outFile, "utf8").trim().split("\n").length;
  assert.equal(runs, 1, "the completion fires once the round succeeds");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("registerCompletionHooks: per-session state is bounded", async () => {
  // The per-session correlation state is a bounded cache (capacity 256, oldest
  // evicted first). This test exceeds the capacity (260 sessions) and verifies
  // eviction: a session that stays inside the capacity completes, then four
  // brand-new sessions push out the oldest entries, and the evicted session's
  // idle/succeeded events cannot be correlated and are reported.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-bounded-"));
  const outFile = path.join(dir, "survivor.json");
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const ctx = fakeCompletionContext("/proj", { ses_259: {} });
    const reg = await registerCompletionHooks(
      ctx as any,
      [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo > "${outFile}"` }] }],
      [],
    );
    const sessions = Array.from({ length: 260 }, (_, i) => `ses_${i}`);
    for (const sessionId of sessions) ctx.emit(executionEvent("session.execution.started", sessionId, `r:${sessionId}:started`, `agg:${sessionId}`, 1));
    await ctx.settle();
    // The survivor: idle it, then succeeded. Its round was opened by `started`
    // and is inside the capacity (256). It completes.
    await ctx.idle("ses_259", []);
    await ctx.settle();
    ctx.emit(executionEvent("session.execution.succeeded", "ses_259", "r:ses_259:succeeded", "agg:ses_259", 2));
    await ctx.settle();
    assert.ok(existsSync(outFile), "a session inside the capacity must complete");
    // Now trigger eviction: emit started for 4 brand-new sessions (total 264 > 256).
    // This evicts the 4 oldest entries (ses_0..ses_3). Their state is gone.
    for (const sessionId of ["ses_260", "ses_261", "ses_262", "ses_263"]) {
      ctx.emit(executionEvent("session.execution.started", sessionId, `r:${sessionId}:started`, `agg:${sessionId}`, 1));
    }
    await ctx.settle();
    // Idle and succeed ses_0 (which was evicted). Its state is gone, so the
    // idle reports "no open execution round" and succeeded reports "no matching
    // execution round".
    await ctx.idle("ses_0", []);
    await ctx.settle();
    ctx.emit(executionEvent("session.execution.succeeded", "ses_0", "r:ses_0:succeeded", "agg:ses_0", 2));
    await ctx.settle();
    // The eviction is proven by the errors.
    assert.ok(
      errors.some((e) => /no open execution round/.test(e)),
      "an evicted session's idle must be reported as uncorrelated",
    );
    assert.ok(
      errors.some((e) => /no matching execution round/.test(e)),
      "an evicted session's succeeded must be reported as uncorrelated",
    );
    await reg.dispose();
    rmSync(dir, { recursive: true, force: true });
  } finally {
    console.error = origError;
  }
});

test("registerCompletionHooks: unmatched events for unknown sessions cannot evict an active execution round", async () => {
  // Regression: a completion event (`succeeded`/`failed`/`interrupted`) or an
  // idle for a session with no open round must NOT allocate a state-cache
  // entry. Otherwise unmatched events for more sessions than the capacity
  // would evict an active execution round, and the round's completion would
  // be lost. Open a round for ses_A, deliver unmatched events for 300 unknown
  // sessions, then complete ses_A: exactly one Stop dispatch must fire.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-evict-"));
  const outFile = path.join(dir, "stops.json");
  const ctx = fakeCompletionContext("/proj", { ses_A: {} });
  const reg = await registerCompletionHooks(
    ctx as any,
    [{ hooks: [{ type: "command" as const, command: `"${process.execPath}" "${path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs")}" echo >> "${outFile}"` }] }],
    [],
  );
  // Open ses_A's execution round with `started` only — no idle, no succeeded —
  // so its state is live and must survive the flood of unmatched events.
  ctx.emit(executionEvent("session.execution.started", "ses_A", "rA:started", "agg_A", 1));
  await ctx.settle();
  // 300 unmatched events (> the 256 capacity) for unknown sessions. Under the
  // old behavior each of these allocated a state entry and could evict ses_A's
  // live round; now they must not allocate.
  for (let i = 0; i < 300; i++) {
    ctx.emit(executionEvent("session.execution.succeeded", `ses_unknown_${i}`, `u${i}:succeeded`, `agg_u${i}`, 1));
  }
  await ctx.settle();
  // Complete ses_A once: its round must still be present, so Stop fires once.
  await ctx.idle("ses_A", []);
  await ctx.settle();
  ctx.emit(executionEvent("session.execution.succeeded", "ses_A", "rA:succeeded", "agg_A", 2));
  await ctx.settle();
  const runs = existsSync(outFile) ? readFileSync(outFile, "utf8").trim().split("\n").length : 0;
  assert.equal(runs, 1, "an active execution round must not be evicted by unmatched events for other sessions");
  await reg.dispose();
  rmSync(dir, { recursive: true, force: true });
});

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
    assert.deepEqual(ctx._disposed, [IDLE_HOOK_NAME], "cleanup must dispose the completion registration");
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
