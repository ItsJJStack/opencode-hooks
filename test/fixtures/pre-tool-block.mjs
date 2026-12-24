/**
 * Test fixture: a PreToolUse-style hook that blocks (exit 2) when the stdin
 * payload's tool_input.command matches a forbidden pattern, else allows.
 * Used to test end-to-end block propagation through the SDK adapter.
 */
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  data += chunk;
});
process.stdin.on("end", () => {
  const payload = data ? JSON.parse(data) : null;
  const cmd = payload?.tool_input?.command ?? "";
  if (/rm\s+-rf/.test(cmd)) {
    console.error("blocked: destructive command not allowed");
    process.exit(2);
  }
  console.log("allowed");
  process.exit(0);
});
