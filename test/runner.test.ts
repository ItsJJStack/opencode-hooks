import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { runHookCommand, runHook, runHookGroup, isBlockingExitCode, serializePayload, MAX_OUTPUT_BYTES } from "../src/runner.ts";

const fixture = path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hook-echo.mjs");
const nodeCmd = (mode: string, extra = "") => `"${process.execPath}" "${fixture}" ${mode}${extra}`;

const SAMPLE_PAYLOAD = { sessionID: "ses_1", tool: "Edit", input: { filePath: "a.ts" } };

test("success: exit 0, stdin JSON received, stdout captured", async () => {
  const result = await runHookCommand(nodeCmd("ok"), SAMPLE_PAYLOAD, 5000);
  assert.equal(result.outcome, "success");
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /"tool":"Edit"/); // payload round-tripped through stdin
  assert.equal(result.stderr, "");
  assert.ok(result.durationMs >= 0);
});

test("echo: stdin payload is valid JSON on the hook side", async () => {
  const result = await runHookCommand(nodeCmd("echo"), { hello: "world" }, 5000);
  assert.equal(result.outcome, "success");
  assert.deepEqual(JSON.parse(result.stdout.trim()), { hello: "world" });
});

test("exit code 2 is classified as blocking", async () => {
  const result = await runHookCommand(nodeCmd("block"), SAMPLE_PAYLOAD, 5000);
  assert.equal(result.outcome, "blocked");
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /blocked: policy violation/);
  assert.equal(isBlockingExitCode(2), true);
});

test("other exit codes are failures with the code preserved", async () => {
  const result = await runHookCommand(nodeCmd("fail"), SAMPLE_PAYLOAD, 5000);
  assert.equal(result.outcome, "failure");
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /something went wrong/);
  assert.equal(isBlockingExitCode(1), false);

  const result7 = await runHookCommand(nodeCmd("code", " 7"), SAMPLE_PAYLOAD, 5000);
  assert.equal(result7.outcome, "failure");
  assert.equal(result7.exitCode, 7);
});

test("timeout kills the hook and reports outcome=timeout", async () => {
  const result = await runHookCommand(nodeCmd("hang"), SAMPLE_PAYLOAD, 300);
  assert.equal(result.outcome, "timeout");
  assert.equal(result.exitCode, null);
  assert.match(result.error ?? "", /timed out after 300ms/);
  assert.ok(result.durationMs < 5000, `should not wait for the 10s hang: ${result.durationMs}ms`);
});

test("large output is capped, not unbounded", async () => {
  // 2 MiB of output; cap is 1 MiB per stream.
  const result = await runHookCommand(
    `"${process.execPath}" -e "process.stdout.write('x'.repeat(2 * 1024 * 1024))"`,
    {},
    10_000,
  );
  assert.equal(result.outcome, "success");
  assert.ok(result.stdout.length <= MAX_OUTPUT_BYTES);
});

test("runHook applies the hook's own timeout", async () => {
  const result = await runHook({ type: "command", command: nodeCmd("hang"), timeout: 200 }, 3, SAMPLE_PAYLOAD);
  assert.equal(result.hookIndex, 3);
  assert.equal(result.outcome, "timeout");
});

test("runHookGroup stops at the first blocking hook", async () => {
  const hooks = [
    { type: "command", command: nodeCmd("ok") },
    { type: "command", command: nodeCmd("block") },
    { type: "command", command: nodeCmd("ok") },
  ] as const;
  const result = await runHookGroup(hooks, SAMPLE_PAYLOAD);
  assert.ok(result);
  assert.equal(result.outcome, "blocked");
  assert.equal(result.hookIndex, 1); // later hooks never ran
});

test("runHookGroup returns null when all hooks succeed", async () => {
  const hooks = [
    { type: "command", command: nodeCmd("ok") },
    { type: "command", command: nodeCmd("ok") },
  ] as const;
  const result = await runHookGroup(hooks, SAMPLE_PAYLOAD);
  assert.equal(result, null);
});

test("runHookGroup propagates non-blocking failures without stopping", async () => {
  const hooks = [
    { type: "command", command: nodeCmd("fail") },
    { type: "command", command: nodeCmd("ok") },
  ] as const;
  const result = await runHookGroup(hooks, SAMPLE_PAYLOAD);
  assert.equal(result, null); // exit 1 is a failure, not a block
});

// ---------------------------------------------------------------- Phase 1.1 --

const treeFixture = path.join(fileURLToPath(import.meta.url), "..", "..", "test", "fixtures", "hang-tree.mjs");

/**
 * Wait until the fixture's marker holds `expected` lines (or the deadline passes).
 * The marker proves the grandchild is alive, so this is what makes the
 * "killing only the shell" case fail instead of silently passing.
 */
const waitForMarker = async (marker: string, lines: number, timeoutMs: number): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  const count = () => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
  let n = count();
  while (n < lines && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    n = count();
  }
  return n;
};

// Long enough to be far past the 400ms timeout, short enough that the negative
// control and this test do not add half a minute to the suite.
const TREE_DELAY_MS = 3_000;

test("timeout kills the whole process tree, not just the shell", async () => {
  // The grandchild marks itself as started, then finishes its work after a long
  // delay. A kill that only takes the shell leaves it alive, and it later
  // appends the "done" line; a kill of the tree stops it before that.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-tree-"));
  const marker = path.join(dir, "tree-survived.txt");
  try {
    const result = await runHookCommand(`"${process.execPath}" "${treeFixture}" ${TREE_DELAY_MS} "${marker}"`, {}, 400);
    assert.equal(result.outcome, "timeout");
    assert.match(result.error ?? "", /timed out after 400ms/);
    assert.ok(result.durationMs < 5_000, `should not wait for the ${TREE_DELAY_MS / 1000}s tree: ${result.durationMs}ms`);
    // The fixture marks the grandchild before its work, so by the deadline the
    // marker exists no matter which side of the kill it was on.
    assert.ok(
      await waitForMarker(marker, 1, 5_000) >= 1,
      "the grandchild never started: the fixture did not run, so this proves nothing",
    );
    // Now watch past the grandchild's own completion time: if it survived, "done" lands.
    assert.ok(
      await waitForMarker(marker, 2, TREE_DELAY_MS + 2_000) < 2,
      "the grandchild finished its work after the timeout: the tree was not killed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the fixture does write its marker when the hook is not cancelled", async () => {
  // Negative control: proves the check above can actually fail. With a long
  // timeout the grandchild is not killed, so it runs to completion and finishes
  // its work. If this ever stops happening, the fixture -- not the runner -- broke.
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-hooks-tree-"));
  const marker = path.join(dir, "tree-survived.txt");
  try {
    const result = await runHookCommand(`"${process.execPath}" "${treeFixture}" 200 "${marker}"`, {}, 5_000);
    assert.equal(result.outcome, "success");
    assert.equal(result.exitCode, 0);
    assert.ok(
      await waitForMarker(marker, 2, 5_000) >= 2,
      "the uncancelled fixture did not finish its work: the marker check is vacuous",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hook that exits before reading stdin does not crash the host", async () => {
  const result = await runHookCommand(nodeCmd("exit-early"), SAMPLE_PAYLOAD, 5_000);
  assert.equal(result.outcome, "success"); // EPIPE on write is absorbed
  assert.equal(result.exitCode, 0);
});

test("stderr is capped independently of stdout", async () => {
  const result = await runHookCommand(nodeCmd("big-stderr"), {}, 10_000);
  assert.equal(result.outcome, "success");
  assert.ok(result.stderr.length <= MAX_OUTPUT_BYTES);
  assert.equal(result.stdout, "");
});

test("a non-serializable payload is a controlled error, not a throw", async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const result = await runHookCommand(nodeCmd("ok"), circular, 5_000);
  assert.equal(result.outcome, "error");
  assert.match(result.error ?? "", /not JSON-serializable/);
  assert.equal(serializePayload(circular), undefined);
  assert.equal(serializePayload({ ok: 1 }), '{"ok":1}');
  // `undefined` has no JSON text either, so it is rejected the same way.
  assert.equal(serializePayload(undefined), undefined);
  const noPayload = await runHookCommand(nodeCmd("ok"), undefined, 5_000);
  assert.equal(noPayload.outcome, "error");
});

test("a spawn failure is reported, not thrown", async () => {
  const result = await runHookCommand("this-command-does-not-exist-xyz", {}, 5_000);
  // cmd.exe reports 1 for a missing command; either way the host keeps running.
  assert.ok(["error", "failure"].includes(result.outcome));
  assert.equal(typeof result.durationMs, "number");
});

test("a timed-out hook settles exactly once", async () => {
  let settles = 0;
  const result = await runHookCommand(nodeCmd("hang"), {}, 300).then((r) => {
    settles++;
    return r;
  });
  assert.equal(settles, 1);
  assert.equal(result.outcome, "timeout");
  // Re-running after a timeout still works: timers and handles were cleaned up.
  const again = await runHookCommand(nodeCmd("ok"), {}, 5_000);
  assert.equal(again.outcome, "success");
});

test("concurrent hooks all settle", async () => {
  const results = await Promise.all([
    runHookCommand(nodeCmd("ok"), { i: 1 }, 5_000),
    runHookCommand(nodeCmd("hang"), { i: 2 }, 300),
    runHookCommand(nodeCmd("block"), { i: 3 }, 5_000),
    runHookCommand(nodeCmd("fail"), { i: 4 }, 5_000),
  ]);
  const outcomes = results.map((r) => r.outcome);
  assert.deepEqual(outcomes.sort(), ["blocked", "failure", "success", "timeout"].sort());
});
