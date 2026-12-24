// Test fixture: append the stdin payload to argv[2] as one JSON line, print the
// base64 text in argv[3] to stdout (stderr on exit 2), and exit with argv[4].
import { appendFileSync } from "node:fs";

let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  data += chunk;
});
process.stdin.on("end", () => {
  const [, , file, output = "", code = "0"] = process.argv;
  appendFileSync(file, `${JSON.stringify(JSON.parse(data))}\n`);
  const text = Buffer.from(output, "base64").toString("utf8");
  (code === "2" ? process.stderr : process.stdout).write(text);
  process.exitCode = Number(code);
});
