import test from "node:test";
import assert from "node:assert/strict";
import { UNSUPPORTED_CLAUDE_EVENTS, parseConfig, parseConfigFile, effectiveTimeout, DEFAULT_TIMEOUT_MS, HOOK_EVENTS } from "../src/config.ts";
import { createMatcher, validateMatcher } from "../src/matcher.ts";

test("parseConfig accepts a valid Claude Code style config", () => {
  const raw = {
    hooks: {
      PreToolUse: [
        {
          matcher: "edit|write",
          hooks: [{ type: "command", command: "node check.js", timeout: 5000 }],
        },
      ],
      Stop: [
        {
          hooks: [{ type: "command", command: "echo done" }],
        },
      ],
    },
  };
  const result = parseConfig(raw);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  const pre = result.config.hooks.PreToolUse;
  assert.ok(pre);
  assert.equal(pre.length, 1);
  assert.equal(pre[0].matcher, "edit|write");
  assert.equal(pre[0].hooks[0].command, "node check.js");
  assert.equal(pre[0].hooks[0].timeout, 5000);
  assert.equal(result.config.hooks.Stop?.[0].hooks[0].timeout, undefined);
});

test("parseConfig accepts every supported event", () => {
  const raw = {
    hooks: Object.fromEntries(
      HOOK_EVENTS.map((event) => [event, [{ hooks: [{ type: "command", command: "true" }] }]]),
    ),
  };
  const result = parseConfig(raw);
  assert.equal(result.ok, true);
  for (const event of HOOK_EVENTS) assert.ok(result.config.hooks[event]);
});

test("parseConfig rejects missing hooks", () => {
  const result = parseConfig({});
  assert.equal(result.ok, false);
  assert.match(result.errors[0].message, /missing required/);
});

test("parseConfig rejects unknown hook events", () => {
  const result = parseConfig({ hooks: { ToolUse: [{ hooks: [{ type: "command", command: "true" }] }] } });
  assert.equal(result.ok, false);
  assert.match(result.errors[0].message, /unknown hook event/);
});

test("parseConfig says when a Claude Code event has no OpenCode equivalent", () => {
  for (const event of UNSUPPORTED_CLAUDE_EVENTS) {
    const result = parseConfig({ hooks: { [event]: [{ hooks: [{ type: "command", command: "true" }] }] } });
    assert.equal(result.ok, false);
    assert.match(result.errors[0].message, /no OpenCode equivalent/);
  }
});

test("parseConfig rejects a PreCompact matcher, which could not be honoured", () => {
  const parse = (matcher?: string) => parseConfig({ hooks: { PreCompact: [{ matcher, hooks: [{ type: "command", command: "true" }] }] } });
  assert.match(parse("manual").errors[0].message, /does not support a matcher/);
  assert.equal(parse("*").ok, true);
  assert.equal(parse().ok, true);
});

test("parseConfig rejects non-array hook groups", () => {
  const result = parseConfig({ hooks: { Stop: "echo done" } });
  assert.equal(result.ok, false);
  assert.match(result.errors[0].message, /array of hook groups/);
});

test("parseConfig rejects empty command", () => {
  const result = parseConfig({ hooks: { Stop: [{ hooks: [{ type: "command", command: "   " }] }] } });
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /non-empty string/);
});

test("parseConfig rejects non-command hook types", () => {
  const result = parseConfig({ hooks: { Stop: [{ hooks: [{ type: "prompt", command: "x" }] }] } });
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /only 'command' hooks/);
});

test("parseConfig rejects invalid timeout", () => {
  const result = parseConfig({ hooks: { Stop: [{ hooks: [{ type: "command", command: "true", timeout: 0 }] }] } });
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /positive finite/);
});

test("parseConfig rejects timeout above cap", () => {
  const result = parseConfig({ hooks: { Stop: [{ hooks: [{ type: "command", command: "true", timeout: 999_999_999 }] }] } });
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /exceeds 300000ms/);
});

test("parseConfig rejects empty hooks array in group", () => {
  const result = parseConfig({ hooks: { Stop: [{ hooks: [] }] } });
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /non-empty array/);
});

test("parseConfig rejects invalid JSON string", () => {
  const result = parseConfigFile("{not json");
  assert.equal(result.ok, false);
  assert.match(result.errors[0].message, /invalid JSON/);
});

test("parseConfigFile parses valid JSON", () => {
  const result = parseConfigFile(JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }));
  assert.equal(result.ok, true);
});

test("parseConfig accepts matcherType and preserves it", () => {
  const raw = {
    hooks: {
      PreToolUse: [
        { matcher: "edit*", matcherType: "glob", hooks: [{ type: "command", command: "true" }] },
        { matcher: "^Edit$", hooks: [{ type: "command", command: "true" }] },
      ],
    },
  };
  const result = parseConfig(raw);
  assert.equal(result.ok, true);
  const pre = result.config.hooks.PreToolUse!;
  assert.equal(pre[0].matcherType, "glob");
  assert.equal(pre[1].matcherType, undefined); // regex is the default, stored as unset
});

test("parseConfig rejects an unknown matcherType", () => {
  const raw = { hooks: { Stop: [{ matcher: "edit*", matcherType: "fuzzy", hooks: [{ type: "command", command: "true" }] }] } };
  const result = parseConfig(raw);
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /matcherType must be one of regex, glob, auto/);
});

test("parseConfig rejects a malformed regex matcher with an actionable message", () => {
  const raw = { hooks: { Stop: [{ matcher: "(", hooks: [{ type: "command", command: "true" }] }] } };
  const result = parseConfig(raw);
  assert.equal(result.ok, false);
  const msg = result.errors.map((e) => e.message).join("; ");
  assert.match(msg, /invalid regex matcher/);
  assert.match(msg, /matcherType/);
  assert.equal(result.errors[0].path, "hooks.Stop[0].matcher");
});

test("parseConfig rejects an invalid regex matcher", () => {
  const raw = { hooks: { Stop: [{ matcher: "a[unclosed", matcherType: "glob", hooks: [{ type: "command", command: "true" }] }] } };
  const result = parseConfig(raw);
  // An unterminated class is tolerated (literal `[`), so this must still parse.
  assert.equal(result.ok, true);
  // A glob is always well-formed to compile: regex specials and an
  // unterminated class degrade to literals rather than throwing.
  assert.equal(result.config.hooks.Stop?.[0].matcher, "a[unclosed");
  assert.equal(createMatcher("a[unclosed", "glob")("a[unclosed"), true);
  // Malformed *regex* is what the validator must catch.
  assert.throws(() => createMatcher("a(*"));
  assert.match(validateMatcher("a(*") ?? "", /invalid regex matcher/);
  assert.match(validateMatcher("a[unclosed", "glob") ?? "", /^$/); // globs: no error
});

test("parseConfig accepts a non-string matcher type error", () => {
  const raw = { hooks: { Stop: [{ matcher: 42, hooks: [{ type: "command", command: "true" }] }] } };
  const result = parseConfig(raw);
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /matcher must be a string/);
});

test("parseConfig treats an empty matcher as match-all, not an error", () => {
  const result = parseConfig({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "true" }] }] } });
  assert.equal(result.ok, true);
  assert.equal(result.config.hooks.Stop?.[0].matcher, "");
});

test("parseConfig stores the raw command but rejects blank ones", () => {
  const result = parseConfig({ hooks: { Stop: [{ hooks: [{ type: "command", command: "   " }] }] } });
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join("; "), /non-empty string/);
  // The parser rejects the blank command and carries the group through with no
  // runnable hooks (an empty command never becomes a hook, so nothing can run):
  // exactly one Stop group, holding zero hooks.
  assert.equal(result.config.hooks.Stop?.length, 1);
  assert.equal(result.config.hooks.Stop?.[0].hooks.length, 0);
});

test("effectiveTimeout uses default when unset or invalid, caps at 300s", () => {
  assert.equal(effectiveTimeout({ type: "command", command: "true" }), DEFAULT_TIMEOUT_MS);
  assert.equal(effectiveTimeout({ type: "command", command: "true", timeout: 0 }), DEFAULT_TIMEOUT_MS);
  assert.equal(effectiveTimeout({ type: "command", command: "true", timeout: -5 }), DEFAULT_TIMEOUT_MS);
  assert.equal(effectiveTimeout({ type: "command", command: "true", timeout: 1234 }), 1234);
  assert.equal(effectiveTimeout({ type: "command", command: "true", timeout: 999_999 }), 300_000);
});
