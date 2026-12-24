// Test fixture: a long-running grandchild process, so the runner must kill the
// whole tree (shell -> node -> grandchild), not just the shell.
//
// argv[2] = milliseconds the grandchild sleeps before finishing its work
//           (default 30_000, so it outlives any runner timeout).
// argv[3] = the grandchild's marker file. The marker is written *before* the
//           work is done, so the test can (a) see it once the grandchild is up,
//           and (b) prove the work never finishes afterwards.
//
// Every path comes from the caller (the test makes a unique temp directory), so
// concurrent runs cannot see each other's markers and the test cleans up after
// itself. The grandchild deliberately shares this process's process group: that
// is what lets a correct runner kill it together with the tree.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const marker = process.argv[3];
const ms = Number(process.argv[2] ?? 30_000);
if (marker === undefined || marker === "") {
  process.stderr.write("usage: hang-tree.mjs <marker-file> [delay-ms]\n");
  process.exit(2);
}

// "started" lands immediately, before the work; "done" only after the delay.
const grandchild = spawn(process.execPath, [
  "-e",
  `import("node:fs").then(m => { const f = process.argv[1]; m.appendFileSync(f, "started\\n"); setTimeout(() => { m.appendFileSync(f, "done\\n"); process.exit(0); }, ${ms}); })`,
  marker,
]);

// Fail-safe: never let the test hang even if the grandchild outlives us. Only
// the process this fixture spawned is signalled -- never a pid it guessed.
const failsafe = setTimeout(() => {
  try {
    grandchild.kill();
  } catch {
    // process may already be gone
  }
  process.exit(0);
}, ms + 10_000);

// Once the grandchild is gone the marker is final: the test is done with it.
grandchild.on("close", () => {
  clearTimeout(failsafe);
  process.exit(0);
});
