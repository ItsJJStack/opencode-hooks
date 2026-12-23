/**
 * Test fixture: a PostToolUse-style hook that records the tool_response it
 * received to a file (path in argv[2]) and exits 0. Used to verify the
 * PostToolUse payload carries the tool result and that the result is preserved.
 */
import { writeFileSync } from "node:fs";

let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  data += chunk;
});
process.stdin.on("end", () => {
  const payload = data ? JSON.parse(data) : null;
  const out = process.argv[2];
  if (out) {
    writeFileSync(out, JSON.stringify(payload));
  }
  process.exit(0);
});
