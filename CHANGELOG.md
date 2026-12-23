# Changelog

This project follows [Semantic Versioning](https://semver.org/) and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - 2026-12-22

First public release of **OpenCode Hooks** (`@itsjjstack/opencode-hooks`): a Claude Code-compatible hooks implementation for the OpenCode plugin SDK.

### Added

- Five lifecycle events wired to the OpenCode plugin SDK (`@opencode/plugin@2.6.6`): `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, `SubagentStop`.
- `PreToolUse` blocking: a hook that exits with code 2 (or times out) throws from `execute.before` and fails the tool call alone; hook feedback is carried back as the rejection reason.
- `PostToolUse`, `Notification`, `Stop`, `SubagentStop` are informational: hooks never block, never throw, and never mutate the tool result or session lifecycle.
- Notification mapping: `permission.asked` → `permission_prompt`, `form.created` → `question_prompt` (OpenCode-specific extension).
- `Stop`/`SubagentStop` correlation: a completion fires only for a root session with an open execution round, an empty `background` array at idle, a succeeded execution event, and root classification; child sessions fire `SubagentStop`. Failed/interrupted rounds never fire.
- Typed, validated configuration: `.opencode/hooks.json` (or the `configPath` option) with per-path actionable errors; missing file is a clean no-op; invalid config yields no hooks. Only `type: "command"` hooks (max 20 per group, timeout default 10 s / cap 300 s).
- Matcher semantics: case-insensitive full-string matching; regex by default, with `glob` and `auto` selector; malformed patterns rejected at config load.
- Hardened subprocess runner: platform-shell execution, payload via stdin JSON, 1 MiB per-stream output caps, exit 0 = success / exit 2 = blocked / other = failure, timeout kills the whole process tree. The runner never throws and never settles twice.
- Explicit trusted-project activation: hooks register only when the user-level `~/.config/opencode/hooks-trust.json` lists an absolute path that canonicalizes (realpath) to the project directory. A missing or invalid trust file trusts nothing, and an untrusted project that has a hook config is reported to stderr. A `hooks.json` file alone never activates hooks; `configPath` never bypasses the gate.
- Transactional registration: all-or-nothing across all events, with dispose-all rollback on partial failure.
- Bounded memory: per-session completion state (256 entries) and dedupe sets (1000 keys each) evict oldest-first.
- GitHub Actions workflow that publishes the package to npm on every merge to `main`, gated by `npm test` and `npm run typecheck`.
- `typecheck` script using the repo-local TypeScript devDependency (`typescript@^5.9.3`); CI no longer depends on an external tsc.
- `CONTRIBUTING.md`, `SECURITY.md` and `VERSIONING.md`.

### Known limitations

- Only `PreToolUse` can block a call; completion hooks are informational (exit 2 from them is reported, never enforced).
- `experimental.idle` is marked Experimental by the SDK; its shape may change.
- Delivery order between the idle hook and the execution-event stream is not guaranteed; uncorrelated events are skipped and reported, never guessed.
- No completion fires for failed/interrupted sessions; background work suppresses completions until it finishes.
- `question_prompt` maps only to `form.created`; hooks never act on the user's behalf.
- The trust gate is user-owned (`hooks-trust.json` in the user's home), not a sandbox; it does not replace OpenCode's native permission system.

[0.1.0]: https://github.com/itsJJStack/opencode-hooks/releases/tag/v0.1.0