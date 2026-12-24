import test from "node:test";
import assert from "node:assert/strict";
import { createMatcher, compileMatcher, validateMatcher } from "../src/matcher.ts";

test("regex matcher matches Claude Code style patterns", () => {
  const m = createMatcher("edit|write");
  assert.equal(m("Edit"), true);
  assert.equal(m("Write"), true);
  assert.equal(m("Bash"), false);
  // case-insensitive, per Claude Code matcher semantics
  assert.equal(m("edit"), true);
});

test("regex matcher anchors work as written", () => {
  const m = createMatcher("^Edit$");
  assert.equal(m("Edit"), true);
  assert.equal(m("EditFile"), false);
  assert.equal(m("xEdit"), false);
});

test("regex is the default: `.*` is not misread as a glob", () => {
  const m = createMatcher(".*");
  assert.equal(m("anything"), true);
  assert.equal(m("edit/file"), true);
  // Phase 1 treated `.*` as a glob, which made it match only one segment.
  const globbed = createMatcher(".*", "glob");
  assert.equal(globbed("edit/file"), false);
});

test("regex is the default: `mcp__.*` keeps its semantics", () => {
  const m = createMatcher("mcp__.*");
  assert.equal(m("mcp__github_create"), true);
  assert.equal(m("mcp__"), true);
  assert.equal(m("mcp__a/b"), true);
  assert.equal(m("edit"), false);
});

test("regex is the default: character classes stay regex", () => {
  const m = createMatcher("[A-Z][a-z]+");
  assert.equal(m("Edit"), true);
  assert.equal(m("edit"), true); // case-insensitive
  assert.equal(m("1edit"), false);
});

test("glob matcher: single star matches within a segment", () => {
  const m = createMatcher("edit*", "glob");
  assert.equal(m("edit"), true);
  assert.equal(m("editor"), true);
  assert.equal(m("edit/file"), false); // `*` does not cross `/`
});

test("glob matcher: double star crosses segments", () => {
  const m = createMatcher("**/edit*", "glob");
  assert.equal(m("src/edit.ts"), true);
  assert.equal(m("a/b/edit"), true);
  assert.equal(m("edit"), true); // `**/` also means "no leading segments"
  assert.equal(m("src/a/b/edit.ts"), true);
});

test("glob matcher: question mark matches one char", () => {
  const m = createMatcher("edi?", "glob");
  assert.equal(m("edit"), true);
  assert.equal(m("editt"), false);
  assert.equal(m("edi/"), false);
});

test("glob matcher: character class and negation", () => {
  const m = createMatcher("[eE]dit", "glob");
  assert.equal(m("edit"), true);
  assert.equal(m("Edit"), true);
  assert.equal(m("writ"), false);
  const neg = createMatcher("e[i1]t", "glob");
  assert.equal(neg("eit"), true);
  assert.equal(neg("e1t"), true);
  assert.equal(neg("eat"), false);
  const bang = createMatcher("e[!a]t", "glob");
  assert.equal(bang("eit"), true);
  assert.equal(bang("eat"), false);
});

test("glob matcher is case-insensitive", () => {
  const m = createMatcher("Edit*", "glob");
  assert.equal(m("edit"), true);
  assert.equal(m("EDIT"), true);
});

test("glob metachars are literal in regex mode", () => {
  const m = createMatcher("edit*");
  assert.equal(m("edi"), true); // regex: zero or more `t`
  assert.equal(m("edit"), true);
  assert.equal(m("editor"), false);
});

test("malformed regex is reported, not swallowed", () => {
  assert.throws(() => createMatcher("("), /Invalid regular expression|missing|unterminated/i);
  const problem = validateMatcher("(");
  assert.ok(problem, "expected an error message");
  assert.match(problem, /invalid regex matcher/);
  assert.match(problem, /matcherType/); // actionable: names the escape hatch
  assert.equal(validateMatcher("edit|write"), null); // valid patterns are quiet
});

test("match-all patterns match every candidate", () => {
  for (const pattern of ["*", "**", "/**", ".*"]) {
    const m = compileMatcher(pattern);
    assert.equal(m("edit"), true, `${pattern} should match everything`);
    assert.equal(m("mcp__x/deep/path"), true, `${pattern} should match everything`);
    assert.equal(m(""), true, `${pattern} should match the empty candidate`);
  }
});

test("compileMatcher: omitted matcher matches everything", () => {
  const m = compileMatcher(undefined);
  assert.equal(m("anything"), true);
  const m2 = compileMatcher("   ");
  assert.equal(m2("anything"), true);
});

test("compileMatcher: explicit `*` matches everything", () => {
  const m = compileMatcher("*");
  assert.equal(m("edit"), true);
  assert.equal(m("mcp__anything/deep/path"), true);
});

test("compileMatcher defaults to regex and honours matcherType", () => {
  // default: regex, so `edit*` is "edi" + zero or more "t"
  const def = compileMatcher("edit*");
  assert.equal(def("edit"), true);
  assert.equal(def("editor"), false);
  // explicit glob restores the Phase 1 reading
  const glob = compileMatcher("edit*", "glob");
  assert.equal(glob("editor"), true);
  assert.equal(glob("write"), false);
  // `edit|write` was regex in Phase 1 and still is by default
  const re = compileMatcher("edit|write");
  assert.equal(re("write"), true);
  assert.equal(re("edit"), true);
  assert.equal(re("writee"), false);
  // `auto` keeps the Phase 1 heuristic for migration
  const auto = compileMatcher("edit*", "auto");
  assert.equal(auto("editor"), true);
  assert.equal(compileMatcher("edit|write", "auto")("write"), true);
});
