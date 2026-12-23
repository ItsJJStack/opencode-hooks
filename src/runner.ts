/**
 * Cross-platform subprocess runner for hook commands.
 *
 * - Command runs through the platform shell (`shell: true`: cmd.exe on Windows,
 *   /bin/sh elsewhere), matching how Claude Code executes hook commands.
 * - The hook payload is serialized to JSON and written to stdin; stdin is closed
 *   immediately so the command sees EOF (prevents deadlocks when the command
 *   does not read stdin).
 * - Captures stdout/stderr (with a per-stream byte cap) and the exit code.
 * - On timeout it kills the whole process tree, not just the shell: on Windows
 *   `taskkill /T` walks the tree, on POSIX `detached` + `kill(-pid)` takes the
 *   process group the shell started.
 * - Never throws: every failure mode is reported as a HookRunResult with
 *   `outcome: "error"`, so a broken hook cannot crash the host session.
 */

import { spawn } from "node:child_process";
import process from "node:process";
import { effectiveTimeout } from "./config.ts";
import type { CommandHook } from "./config.ts";

export const MAX_OUTPUT_BYTES = 1_000_000; // per stream, 1 MiB
export const DEFAULT_TIMEOUT_MS = 10_000;

export type HookOutcome = "success" | "blocked" | "failure" | "error" | "timeout";

export interface HookRunResult {
  readonly hookIndex: number;
  readonly command: string;
  readonly outcome: HookOutcome;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  /** Present when outcome is "error" or "timeout": human-readable cause. */
  readonly error?: string;
}

/** Claude Code semantics: exit code 2 blocks PreToolUse; other nonzero is a failure. */
export function isBlockingExitCode(exitCode: number | null): boolean {
  return exitCode === 2;
}

/**
 * Serialize a hook payload. Returns undefined when it cannot be serialized
 * (circular reference, BigInt, ...), which the caller reports as a controlled
 * error instead of throwing at the trust boundary.
 */
export function serializePayload(payload: unknown): string | undefined {
  try {
    return JSON.stringify(payload);
  } catch (e) {
    return undefined;
  }
}

function killTree(child: ReturnType<typeof spawn> | undefined, pid: number | undefined): void {
  if (!child) return;
  if (process.platform === "win32") {
    // cmd.exe spawns the real command as a grandchild that survives child.kill();
    // taskkill /T walks the tree.
    try {
      const tk = spawn("taskkill", ["/PID", String(pid ?? child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      tk.on("error", () => {
        try {
          child?.kill();
        } catch {
          // process may already be gone
        }
      });
    } catch {
      try {
        child?.kill();
      } catch {
        // ignore
      }
    }
    return;
  }
  // POSIX: `detached` made the child a process-group leader, so a negative pid
  // signals the whole group (shell plus everything it spawned).
  try {
    process.kill(-(pid ?? child?.pid ?? 0), "SIGKILL");
  } catch {
    try {
      child?.kill("SIGKILL");
    } catch {
      // process may already be gone
    }
  }
}

export function runHookCommand(command: string, payload: unknown, timeoutMs?: number): Promise<HookRunResult> {
  const started = Date.now();
  const limitMs = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fail = (error: string) => ({
    hookIndex: 0,
    command,
    outcome: "error" as const,
    exitCode: null,
    stdout: "",
    stderr: "",
    durationMs: Date.now() - started,
    error,
  });

  return new Promise<HookRunResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn> | undefined;
    let killerTimer: ReturnType<typeof setTimeout> | undefined;

    // Single settlement point: no hook can resolve twice, whatever races it.
    const finish = (result: HookRunResult) => {
      if (settled) return;
      settled = true;
      if (killerTimer !== undefined) clearTimeout(killerTimer);
      resolve(result);
    };

    const append = (stream: "out" | "err", chunk: string) => {
      const room = MAX_OUTPUT_BYTES;
      if (stream === "out") {
        if (stdout.length >= room) return;
        stdout += chunk.slice(0, room - stdout.length);
      } else {
        if (stderr.length >= room) return;
        stderr += chunk.slice(0, room - stderr.length);
      }
    };

    const json = serializePayload(payload);
    if (json === undefined) {
      finish(fail(`payload is not JSON-serializable: ${(payload as object)?.constructor?.name ?? typeof payload}`));
      return;
    }

    try {
      child = spawn(command, [], {
        shell: true,
        windowsHide: true,
        // POSIX only: makes the child a process-group leader so a timeout can
        // signal the whole group. Harmless (ignored) on Windows.
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, OPENCODE_HOOK_PAYLOAD: "1" },
      });
    } catch (e) {
      finish(fail(`spawn failed: ${(e as Error).message}`));
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => append("out", chunk));
    child.stderr?.on("data", (chunk: string) => append("err", chunk));

    // Write the JSON payload, then close stdin so the command gets EOF. A hook
    // that exits before reading closes the pipe; EPIPE must not crash the host.
    const stdin = child.stdin;
    if (stdin !== null && stdin !== undefined) {
      stdin.on("error", () => {
        // EPIPE/ECONNRESET: the hook already exited. The close handler decides.
      });
      try {
        stdin.write(json);
        stdin.end();
      } catch {
        // same as above: the exit handler covers it
      }
    }

    child.on("error", (e: Error) => {
      finish({ ...fail(`process error: ${e.message}`), stdout, stderr });
    });

    killerTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, child.pid);
    }, limitMs);

    child.on("close", (code: number | null, signal: string | null) => {
      const durationMs = Date.now() - started;
      if (timedOut) {
        finish({ hookIndex: 0, command, outcome: "timeout", exitCode: null, stdout, stderr, durationMs, error: `hook timed out after ${limitMs}ms` });
        return;
      }
      if (code === null) {
        finish({ hookIndex: 0, command, outcome: "error", exitCode: null, stdout, stderr, durationMs, error: `process killed by signal ${signal ?? "?"}` });
        return;
      }
      if (code === 0) {
        finish({ hookIndex: 0, command, outcome: "success", exitCode: code, stdout, stderr, durationMs });
        return;
      }
      if (code === 2) {
        finish({ hookIndex: 0, command, outcome: "blocked", exitCode: code, stdout, stderr, durationMs });
        return;
      }
      finish({ hookIndex: 0, command, outcome: "failure", exitCode: code, stdout, stderr, durationMs, error: `hook exited with code ${code}` });
    });
  });
}

export async function runHook(hook: CommandHook, hookIndex: number, payload: unknown): Promise<HookRunResult> {
  const timeoutMs = effectiveTimeout(hook);
  const result = await runHookCommand(hook.command, payload, timeoutMs);
  return { ...result, hookIndex };
}

/**
 * Run all hooks of a group sequentially (order matters: a blocking exit 2
 * should stop later hooks). Returns the first blocking/timeout result, else null.
 */
export async function runHookGroup(
  hooks: readonly CommandHook[],
  payload: unknown,
): Promise<HookRunResult | null> {
  for (let i = 0; i < hooks.length; i++) {
    const result = await runHook(hooks[i], i, payload);
    if (result.outcome === "blocked" || result.outcome === "timeout") {
      return result;
    }
  }
  return null;
}
