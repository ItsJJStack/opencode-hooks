// Test fixture: reads the whole stdin payload, then acts on argv[2].
// Modes: ok | echo | block | fail | hang | code | exit-early | big-stderr
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  data += chunk;
});
process.stdin.on("end", () => {
  const mode = process.argv[2];
  const payload = data ? JSON.parse(data) : null;
  if (mode === "echo") {
    console.log(data.trim());
    process.exit(0);
  }
  if (mode === "ok") {
    console.log(`payload:${JSON.stringify(payload)}`);
    process.exit(0);
  }
  if (mode === "block") {
    console.error("blocked: policy violation");
    process.exit(2);
  }
  if (mode === "fail") {
    console.error("something went wrong");
    process.exit(1);
  }
  if (mode === "hang") {
    setTimeout(() => process.exit(0), 10_000);
    return;
  }
  if (mode === "exit-early") {
    // Leave before reading stdin: the runner's write must not crash the host.
    process.exit(0);
  }
  if (mode === "big-stderr") {
    process.stderr.write("y".repeat(2 * 1024 * 1024));
    process.exit(0);
  }
  if (mode === "code") {
    process.exit(Number(process.argv[3] ?? 0));
  }
  process.exit(0);
});
