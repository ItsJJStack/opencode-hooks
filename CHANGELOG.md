# Changelog

This project follows [Semantic Versioning](https://semver.org/) and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - 2026-12-24

First public release of **OpenCode Hooks** (`@itsjjstack/opencode-hooks`): a Claude Code-compatible hooks implementation for the OpenCode plugin SDK.

### Added

- 31 events wired to the OpenCode plugin SDK (`@opencode/plugin@2.6.6`): 21 from Claude Code and 10 specific to OpenCode. The README lists each one. Claude Code events with no OpenCode equivalent are rejected with a clear config error.
- `PreToolUse` blocking: a hook that exits with code 2 (or times out) throws from `execute.before` and fails the tool call alone; hook feedback is carried back as the rejection reason.
- Context injection from `SessionStart`, `UserPromptSubmit`, `SubagentStart`, `PostToolUse`, `PostToolUseFailure`, `Stop` and `SubagentStop`.
- `UserPromptSubmit` can reject a prompt, `PermissionRequest` can allow or deny, and `PreCompact` can prevent a compaction.
- Notification mapping: `permission.asked` → `permission_prompt`, `form.created` → `question_prompt` (OpenCode-specific extension).
- `Stop`/`SubagentStop` can continue the turn, up to 8 times in a row. They wait for background work and do not fire for failed or interrupted turns.
- Typed, validated configuration: `.opencode/hooks.json` (or the `configPath` option) with per-path actionable errors; missing file is a clean no-op; invalid config yields no hooks. Only `type: "command"` hooks (max 20 per group, timeout default 10 s / cap 300 s).
- Matcher semantics: case-insensitive full-string matching; regex by default, with `glob` and `auto` selector; malformed patterns rejected at config load.
- Hardened subprocess runner: platform-shell execution, payload via stdin JSON, 1 MiB per-stream output caps, exit 0 = success / exit 2 = blocked / other = failure, timeout kills the whole process tree. The runner never throws and never settles twice.
- Explicit trusted-project activation: hooks register only when the user-level `~/.config/opencode/hooks-trust.json` lists an absolute path that canonicalizes (realpath) to the project directory. A missing or invalid trust file trusts nothing, and an untrusted project that has a hook config is reported to stderr. A `hooks.json` file alone never activates hooks; `configPath` never bypasses the gate.
- Transactional registration: all-or-nothing across all events, with dispose-all rollback on partial failure.
- Bounded memory: per-session state (256 sessions) and dedupe sets (1000 keys each) evict oldest-first.
- GitHub Actions workflow that publishes the package to npm on every merge to `main`, gated by `npm test` and `npm run typecheck`.
- `typecheck` script using the repo-local TypeScript devDependency (`typescript@^5.9.3`); CI no longer depends on an external tsc.
- `CONTRIBUTING.md`, `SECURITY.md` and `VERSIONING.md`.

### Known limitations

- A prompt rejected by `UserPromptSubmit` shows a generic error in OpenCode; the reason goes to the server log.
- Blocking `PreCompact` also fails the running turn. It can run early, and cannot tell manual from auto.
- `SessionEnd` fires only when a session is deleted or archived, not when OpenCode closes.
- `experimental.idle` and `experimental.step` are marked experimental by the SDK and may change.
- `question_prompt` maps only to `form.created`.
- The trust gate is user-owned (`hooks-trust.json` in the user's home), not a sandbox; it does not replace OpenCode's native permission system.

[0.1.0]: https://github.com/itsJJStack/opencode-hooks/releases/tag/v0.1.0