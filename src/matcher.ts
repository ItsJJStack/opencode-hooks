/**
 * Matcher for hook groups: a pattern is either a regex or a glob.
 *
 * Phase 1.1 refinement (intentional compatibility change):
 *   Phase 1 guessed the kind from glob metacharacters, which silently misread
 *   valid regexes like `.*`, `mcp__.*` or `[A-Z]*` as globs. Nonempty patterns
 *   are now regex by default; use matcherType "glob" (or "auto") to opt in.
 *   `*` alone means match-all, and an omitted/blank matcher matches everything.
 *
 * Both kinds are case-insensitive and match the WHOLE candidate string.
 */

const GLOB_META = /[*?[\]]/;

export type Matcher = (candidate: string) => boolean;
export type MatcherType = "regex" | "glob" | "auto";

const MATCH_ALL = () => true;

// Translate a glob to an anchored, case-insensitive RegExp.
// `*` = any chars except a slash; `?` = one char except a slash;
// `**` = any chars; `**/` = zero or more path segments (so `**/edit*` also
// matches a bare `edit`); `[...]` and `[!...]` = character class, where the
// glob `!` negation maps to the regex `^`.
function translateGlob(pattern: string): RegExp {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 2;
        if (pattern[i] === "/") {
          i++; // `**/` : zero or more path segments
          out += "(?:[^/]*/)*";
        } else {
          out += "(?:.*)"; // bare `**`: anything
        }
      } else {
        out += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i++;
    } else if (ch === "[") {
      // Character class; glob `!` negation maps to regex `^`.
      let j = i + 1;
      let cls = "";
      if (pattern[j] === "!" || pattern[j] === "^") {
        cls += "^";
        j++;
      }
      while (j < pattern.length && pattern[j] !== "]") {
        cls += pattern[j].replace(/[\\\]\-]/g, "\\$&");
        j++;
      }
      if (j >= pattern.length) {
        out += "\\["; // unterminated class: treat `[` literally
        i++;
      } else {
        out += `[${cls}]`;
        i = j + 1;
      }
    } else if (/[\\^$.|(){}+]/.test(ch)) {
      out += `\\${ch}`;
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  return new RegExp(`^(?:${out})$`, "i");
}

function compileRegex(pattern: string): RegExp {
  return new RegExp(`^(?:${pattern})$`, "i");
}

/**
 * Compile a matcher from an explicit pattern and kind. Throws on malformed
 * patterns so the config validator can report an actionable error.
 * `type: "auto"` keeps the Phase 1 glob-metacharacter heuristic; the default
 * is regex, so valid regexes like `.*` or `mcp__.*` are no longer misread.
 */
export function createMatcher(pattern: string, type: MatcherType = "regex"): Matcher {
  const kind = type === "auto" ? (GLOB_META.test(pattern) ? "glob" : "regex") : type;
  if (pattern === "*" || pattern === "/**" || pattern === "**") return MATCH_ALL;
  const re = kind === "glob" ? translateGlob(pattern) : compileRegex(pattern);
  return (candidate: string) => re.test(candidate);
}

/** Validate a pattern the way it will be compiled; returns an error message or null. */
export function validateMatcher(pattern: string, type: MatcherType = "regex"): string | null {
  try {
    createMatcher(pattern, type);
    return null;
  } catch (e) {
    const reason = (e as Error).message;
    return type === "glob"
      ? `invalid glob matcher '${pattern}': ${reason}`
      : `invalid regex matcher '${pattern}': ${reason} (set matcherType to "glob" if this is a glob)`;
  }
}

/**
 * Compile a group matcher. An omitted, blank or `*` matcher matches everything;
 * otherwise `matcherType` decides the interpretation (default: regex).
 */
export function compileMatcher(
  pattern: string | undefined,
  matcherType: MatcherType = "regex",
): Matcher {
  const trimmed = (pattern ?? "").trim();
  if (trimmed === "" || trimmed === "*") return MATCH_ALL;
  return createMatcher(trimmed, matcherType);
}
