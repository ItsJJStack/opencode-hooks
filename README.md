<p align="center">
  <img src="assets/banner.png" alt="opencode-hooks by ItsJJStack" width="100%">
</p>
<p align="center">
  <img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-2DD4BF?labelColor=0A0E14">
  <a href="https://nodejs.org"><img alt="Node.js 24" src="https://img.shields.io/badge/node-24-8B7CFF?labelColor=0A0E14"></a>
  <a href="https://opencode.ai"><img alt="OpenCode plugin" src="https://img.shields.io/badge/OpenCode-plugin-FFB020?labelColor=0A0E14"></a>
</p>

# OpenCode Hooks (`@itsjjstack/opencode-hooks`)

Claude Code-compatible hooks for OpenCode: run your own commands on 31 events,
such as a session starting, a prompt being submitted, a tool running, a
permission being requested or the agent stopping. Hooks can block, approve, or add context where
OpenCode allows it. See "Events" for the full list.

This is the first release (`0.1.0`), verified against OpenCode CLI 2.6.7 /
`@opencode/plugin@2.6.6`. See `CHANGELOG.md` for the release notes and "Verified
platforms" for what was actually exercised.

## Installation

The plugin lives in this directory and is intended to be loaded by OpenCode as
a local plugin directory. OpenCode resolves a plugin directory through its
conventional root entry (`index.ts` here), so no `exports` map, `main`, or
`files` field is needed.

1. Place (or keep) this directory under the OpenCode plugins location
   (`.opencode/plugins/opencode-hooks` inside the project you want to trust).
2. Install the runtime dependency in this directory:
   `npm install` (installs `@opencode/plugin@2.6.6`; `effect@^4.1.0` is a peer
   dependency already provided by the host).
3. Author the hook config at `.opencode/hooks.json` in the project (or point
   the plugin option `configPath` at another location). A missing file is a
   clean no-op.
4. Activate trust explicitly (see "Trust / trusted activation" below):
   list the **absolute path** of the project in your user-level
   `~/.config/opencode/hooks-trust.json`. Without it, the plugin registers
   **nothing**, no matter what the config says.

## Runtime and version requirements

- **Node.js**: 24 (the runtime used for all validation; no other runtime
  features are required). The runner uses `node:child_process` spawn options
  (`shell`, `detached`, `windowsHide`) available on all supported Node
  versions, but the tested baseline is Node 24.
- **OpenCode CLI**: 2.6.7 (native integration verified against it).
- **`@opencode/plugin`**: 2.6.6, pinned exactly in `package.json`
  (`dependencies`), version-matched to the CLI. `effect@^4.1.0` is a peer
  dependency supplied by the host.

The plugin adds no other dependencies and no build step: `index.ts` is the
conventional root entry and OpenCode loads the directory as-is.

## SDK integration

The plugin registers hooks on the OpenCode plugin API
(`@opencode/plugin@2.6.6`, version-matched to the CLI):

| SDK surface | Events |
|---|---|
| `tool.hook("execute.before")` | `PreToolUse` |
| `tool.hook("execute.after")` | `PostToolUse`, `PostToolUseFailure` |
| `permission.hook("evaluate")` | `PermissionRequest` |
| `session.hook("prompt")` | `UserPromptSubmit` |
| `session.hook("compaction")` | `PreCompact` |
| `session.hook("experimental.step")` | `SessionStart`, `SubagentStart`, and delivery of all added context |
| `session.hook("experimental.idle")` | `Stop`, `SubagentStop` |
| `event.subscribe` | `Notification` and every informational event |

### Events

"Context" means the hook can add text the model sees.

| Event | Matcher | Event-specific payload | Exit 2 | Context |
|---|---|---|---|---|
| `SessionStart` | source: `startup`, `resume`, `fork`, `compact` | `source`, `agent_type?`, `session_title?` | ignored | yes |
| `UserPromptSubmit` | none | `prompt` | rejects the prompt | yes |
| `PreToolUse` | tool name | see below | blocks the call | no |
| `PermissionRequest` | permission action, such as `shell` | `tool_name` (the action), `tool_input.resources` | no decision | no |
| `PostToolUse` | tool name | see below | sent to the model | yes |
| `PostToolUseFailure` | tool name | see below | sent to the model | yes |
| `Notification` | `permission_prompt`, `question_prompt` | see below | ignored | no |
| `SubagentStart` | agent | `agent_id`, `agent_type` | ignored | yes |
| `SubagentStop` | agent | `stop_hook_active`, `last_assistant_message?`, `agent_id`, `agent_type?` | continues the subagent | yes |
| `Stop` | none | `stop_hook_active`, `last_assistant_message?`, `agent_type?` | continues the turn | yes |
| `PreCompact` | not supported | none | prevents it, **and fails the turn** | no |

These are informational: they cannot change anything.

| Event | Matcher | Event-specific payload |
|---|---|---|
| `StopFailure` | error type | `error`, `error_details` |
| `Interrupt` | `user`, `shutdown`, `superseded`, `inactivity` | `source` |
| `PostCompact` | `auto`, `manual` | `trigger`, `compact_summary` |
| `PostModelSwitch` | `provider/model` | `from_model?`, `to_model` |
| `FileChanged` | file name, without its path | `file_path`, `event` (`add`, `change`, `unlink`) |
| `ConfigChange` | none | none |
| `CwdChanged` | none | `new_cwd` |
| `Elicitation` | none | `elicitation_id`, `message`, `fields` |
| `ElicitationResult` | `accept`, `cancel` | `elicitation_id`, `action`, `content?` |
| `SessionEnd` | `deleted`, `archived` | `reason` |

OpenCode-only events, also informational:

| Event | Matcher | Event-specific payload |
|---|---|---|
| `SessionFork` | none | `parent_session_id` |
| `SessionRename` | none | `title` |
| `SessionRevert` | none | `message_id` |
| `AgentSwitch` | new agent | `from_agent?`, `to_agent` |
| `RetryScheduled` | error type | `attempt`, `retry_at`, `error`, `error_details` |
| `SkillActivated` | skill name | `skill_id`, `skill_name` |
| `BranchChanged` | branch | `branch?` |
| `McpStatusChanged` | server | `mcp_server_name` |
| `ShellStarted` | none | `shell_id`, `command` |
| `ShellEnded` | none | `shell_id`, `command`, `status`, `exit_code?` |

Every payload also has `hook_event_name` and `cwd`, and `session_id` when the
event belongs to a session. A matcher on an event marked "none" is ignored.

### Control output

On exit 0, a hook can print one JSON object. These fields are read:

```jsonc
{
  "decision": "block",            // UserPromptSubmit, PostToolUse(Failure), Stop, SubagentStop, PreCompact
  "reason": "Run the tests first",
  "hookSpecificOutput": {
    "additionalContext": "...",   // events with "Context: yes"
    "decision": { "behavior": "allow", "message": "..." } // PermissionRequest: allow or deny
  }
}
```

For `SessionStart` and `UserPromptSubmit`, plain text on stdout is added as
context too. Added text is capped at 10,000 characters per event.
`PermissionRequest` runs only when OpenCode would ask the user, so it cannot
override a deny rule.

### Payload shape (stdin JSON, Claude Code style)

```json
{
  "hook_event_name": "PreToolUse",
  "session_id": "ses_...",
  "cwd": "/path/to/project",
  "tool_name": "Edit",
  "tool_input": { "...": "..." }
}
```

`tool_use_id` is included in all tool events. `PostToolUse` adds `tool_response`
and `PostToolUseFailure` adds `error`. A denied permission is also a
`PostToolUseFailure`.

### Notification

```json
{
  "hook_event_name": "Notification",
  "session_id": "ses_...",
  "cwd": "/path/to/project",
  "notification_type": "permission_prompt",
  "message": "bash: rm -rf build"
}
```

A group's `matcher` is compiled against `notification_type` — **not** against a
tool name, because these events carry no tool. An omitted matcher, `""`, or an
existing match-all expression (`*`, `**`) matches both types.

#### Verified SDK contracts (`@opencode/plugin@2.6.6`)

| Native event | Notification type | Request fields used |
|---|---|---|
| `permission.asked` | `permission_prompt` | `data.id`, `data.sessionID`, `data.action`, `data.resources`, `data.message` |
| `form.created` | `question_prompt` | `data.form.id`, `data.form.sessionID`, `data.form.title` |

Both come from `Context.event.subscribe({ types, signal })`
(`dist/promise/event.d.ts`), whose options accept an event-type list and an
`AbortSignal` (`@opencode/client` `dist/shared-events.d.ts`). The event
payloads are declared in `@opencode/client`
`dist/promise/generated/types.d.ts`.

`question_prompt` is an **OpenCode-specific extension**: Claude Code has no
equivalent, because the SDK exposes interactive prompts only as `form.created`.

#### Limitations (documented, not invented)

- The installed SDK has **no question/prompt event distinct from forms**.
  `@opencode/schema/question.d.ts` declares `Question.Prompt` / `Question.Answer`,
  but it is a schema, not an `EventDomain` member — there is no verified
  `question.asked`-style contract to bind, so no separate question event is
  mapped.
- `permission.replied` is a *resolution*, not an attention request, so it is not
  mapped. Forms are also available through `Elicitation` / `ElicitationResult`.
- Events fire when the request is **created**. This plugin implements no
  Claude Code notification delays, because the SDK delivers no "attention
  deadline" signal to wait on.
- `Notification` hooks **never** approve a permission or answer a question. The adapter does
  not call `context.permission.reply` or any form-reply API, so it cannot act
  on the user's behalf.
- A hook failure or timeout is reported to stderr (`[opencode-hooks] …`) and never
  blocks the host's notification lifecycle, nor becomes an unhandled rejection.
- Redelivered events are deduplicated on event type + session ID + request ID.
  The dedupe set is bounded (1000 keys, oldest evicted first), so memory stays
  capped over a long session. The same request ID under a different session is
  treated as a different notification.

### Stop / SubagentStop

`Stop` runs when a root session is about to go idle, `SubagentStop` when a child
session is. Both use the SDK's `experimental.idle` hook, which OpenCode awaits,
so a hook can keep the turn going: on exit 2, `{"decision":"block"}` or
`additionalContext`, the text is sent to the model and the session continues.

- After **8 continuations in a row** the session stops anyway. New input resets
  the count. `stop_hook_active` is `true` while a turn is being continued; check
  it to avoid loops.
- Nothing runs while background work (a subagent, a shell) is pending. The hook
  runs when that work finishes and the session goes idle again.
- A failed session lookup or hook is reported and the session stops normally.

### Config gating

- `.opencode/hooks.json` (or the plugin option `configPath`) is loaded at
  setup. A **missing** file (ENOENT) is a clean no-op: no hooks registered,
  the host session unaffected.
- Any **other** read failure (permission denied, is-a-directory, …) is reported
  to stderr and yields no hooks — a broken config is surfaced, never silently
  skipped.
- Invalid config is reported to stderr (`[opencode-hooks] <path>: <message>`) and
  yields no hooks — it never crashes the host.
- Every event is wired only when it has a config entry.

### Timeout policy (plugin policy)

A hook that exceeds its `timeout` (default 10 s, cap 300 s) is killed (whole
process tree) and classified `timeout`. For `PreToolUse`, **a timeout blocks
the call** — same as exit 2. This mirrors Claude Code, where a hung hook stalls
the tool call; it is a deliberate plugin policy, not an SDK feature. For every
other event a timeout is reported and never blocks.

### Trust / trusted activation

**A `hooks.json` file alone never activates hooks.** Mere existence of
`.opencode/hooks.json` (or a `configPath` option) is not proof of
authorization: a repository that ships such a file is untrusted until the user
explicitly opts in.

Opt-in is the user-level file `~/.config/opencode/hooks-trust.json`
(`%USERPROFILE%\.config\opencode\hooks-trust.json` on Windows). It lives
**outside** every project, so no repo can ship it:

```json
{
  "trustedProjects": ["/home/me/project-a", "C:/work/project-b"]
}
```

The plugin registers hooks only when the current project directory
(`context.location.directory`) resolves - via `realpath`, following symlinks
and normalizing case - to the same path as one of the entries. Each entry
authorizes that exact directory: subdirectories are not included and wildcards
are not supported.

Otherwise **no hooks are registered**, regardless of config contents:

- If the project has a hook config but is not listed, the plugin reports the
  project and the trust file path to stderr.
- If the trust file is unreadable, is not valid JSON, or `trustedProjects` is not
  an array of absolute paths, the plugin reports it and trusts **nothing**. One
  invalid entry invalidates the whole file.

The `configPath` plugin option does **not** bypass this gate: it only relocates
where the hook config is read from, never whether the project is trusted. The
trust file location is fixed and cannot be changed by a plugin option, because
a project's own `opencode.jsonc` could then authorize itself. The file is read
when the plugin loads; after editing it, reload OpenCode.

#### Directory migration

The intended final plugin directory is `.opencode/plugins/opencode-hooks`. The
active directory was **not** renamed automatically, because OpenCode is running
and holds the directory open. To complete the migration, stop OpenCode first,
then run these steps manually from the project root:

```sh
# 1. Stop OpenCode (quit the TUI/app — do not rename while it is running).
# 2. Rename the directory:
mv .opencode/plugins/claude-hooks .opencode/plugins/opencode-hooks
# 3. Restart OpenCode. It will resolve the plugin from the new path.
```

If you prefer to keep the directory name, that also works — the package name
(`@itsjjstack/opencode-hooks`) and plugin id (`opencode-hooks`) are what
matter; the directory name is only a local convention. The `npm install` in
this directory is unaffected by the rename (no absolute paths are baked in).

Limitations:

- The trust file is only as trustworthy as your user account. Anything able to
  write to your home directory can already execute code, so this is an explicit,
  user-owned gate - not a sandbox or an isolation boundary.
- Canonical-path matching means a symlinked or case-different path that resolves
  to the authorized directory is accepted; a path that resolves elsewhere is not.
- This gate does **not** replace OpenCode's native permission system; it only
  decides whether this plugin registers hooks at all.

The installed `@opencode/plugin` SDK exposes no trust signal, so the gate lives
in this plugin.

### Transactional registration

Registration is all-or-nothing across every configured event. If one
registration fails, the earlier ones are disposed and the original error is
rethrown - a partially activated plugin is never left behind. Normal cleanup
disposes **every** registration, attempting all of them even when one disposal
throws, then surfaces the first disposal error. Disposal aborts the event
subscriptions and waits for their loops, so no hook starts after cleanup begins.
A command that is **already running** is allowed to finish; only its `timeout`
terminates it.

### Security / trust limits

- Hook commands come **only** from the trusted config file; tool args and tool
  output are never interpolated into a command string. The payload is written
  to stdin as JSON.
- No raw sensitive data is logged: diagnostics carry config paths and messages,
  not tool input or output.

## Configuration

Config file: `.opencode/hooks.json` by default, or the plugin option
`configPath` to relocate it. A missing file is a clean no-op; any other read
failure or invalid config is reported to stderr (`[opencode-hooks] <path>:
<message>`) and yields **no hooks** — a broken config is surfaced, never
silently skipped.

```jsonc
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "edit|write",           "hooks": [ { "type": "command", "command": "node check.js", "timeout": 10000 } ] },
      { "matcher": "mcp__github_.*",       "hooks": [ { "type": "command", "command": "node audit.js" } ] },
      { "matcher": "edit*", "matcherType": "glob", "hooks": [ { "type": "command", "command": "node lint.js" } ] },
      {                                 "hooks": [ { "type": "command", "command": "true" } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "echo done" } ] }
    ]
  }
}
```

Schema rules (validated at load, with actionable per-path error messages):

- Top level is `{ "hooks": { ... } }`; unknown keys inside `hooks` are
  rejected, and then no hooks load. The events are listed under "Events".
- Each event maps to an **array of hook groups**. Each group is
  `{ matcher?, matcherType?, hooks }`.
- Each hook is `{ type: "command", command, timeout? }`. Only `type: "command"`
  is supported; a non-empty `command` string is required; `timeout` is a
  positive finite number of milliseconds (default 10 s, cap 300 s).
- Maximum 20 hooks per group.
- A `matcher` is validated for the declared `matcherType` and malformed
  patterns are rejected at config load, not at match time.

## Matcher semantics (Phase 1.1 refinement)

`matcher` is matched against the value listed for each event under "Events" (the
tool name for tool events), case-insensitively, as a **full string**.

| Pattern | `matcherType` | Meaning |
|---|---|---|
| omitted / `""` / whitespace | any | matches every tool |
| `*` | any | matches every tool (explicit match-all) |
| `edit\|write`, `^Edit$`, `.*`, `mcp__.*` | `regex` (default) | JavaScript regular expression |
| `edit*`, `**\/edit*`, `edi?`, `[eE]dit`, `[!a]` | `glob` | glob: `*` stays inside a path segment, `**` crosses segments |

`matcherType` accepts `"regex"` (default), `"glob"`, or `"auto"`. `"auto"` keeps the
Phase 1 heuristic (glob when the pattern contains glob metacharacters) and exists
only to ease migration.

### Compatibility changes from Phase 1

Phase 1 guessed the matcher kind from glob metacharacters. That silently broke
valid regexes: `.*`, `mcp__.*`, `[A-Z]+` were compiled as globs, so `.*` matched
a single path segment instead of anything, and `mcp__.*` never matched.

Phase 1.1 makes the kind explicit — **nonempty patterns are regex by default**.
A Phase 1 config that relied on the guess (for example `"matcher": "edit*"`)
must now say `"matcherType": "glob"`, or be rewritten as the regex `edit.*`.
Malformed regexes are now rejected at config load with an actionable message
instead of failing at match time.

Glob behaviour is unchanged from Phase 1 apart from `**\/x*`, which now also
matches a bare `x` (a leading `**\/` means "zero or more segments", the usual
glob reading).

## Hook execution order

Within every event, hooks run **sequentially in config order**: groups in the
order they appear in the array, and within a group, hooks in array order. No
concurrency, no parallelism.

- **`PreToolUse`**: dispatch stops at the first hook that exits with code 2 or
  times out — later hooks do not run. The blocking feedback text (stderr
  first, then stdout) is carried back as the rejection reason. Non-blocking
  results (exit 0, other exits, errors) are collected but do not stop the run.
- **Every other event**: all matching hooks run. Their context and block reasons
  are joined, and for `PermissionRequest` one denial outweighs any approval.

## Exit codes and timeout behavior

| Exit / condition | Outcome | PreToolUse | Other events |
|---|---|---|---|
| exit 0 | `success` | allowed | stdout is read, see "Control output" |
| exit 2 | `blocked` | **blocks the tool call** (feedback = stderr, then stdout) | see the "Exit 2" column under "Events" |
| any other nonzero exit | `failure` | does not block | reported, does not block |
| spawn error / non-serializable payload / killed by signal | `error` | does not block | reported, does not block |
| timeout | `timeout` | **blocks the tool call** (plugin policy) | reported, does not block |

Timeout policy (plugin policy, not an SDK feature):

- Default timeout is **10 s** per hook; a per-hook `timeout` overrides it and
  is clamped to **300 s** max.
- On timeout the **whole process tree** is killed: `taskkill /PID <pid> /T /F`
  on Windows; on POSIX the child is spawned `detached` (process-group leader)
  and the timeout signals the whole group with `kill(-pgid, SIGKILL)`.
- For `PreToolUse`, a timeout blocks the call exactly like exit 2 — this
  mirrors Claude Code, where a hung hook stalls the tool call. For every other
  event a timeout is captured and reported like any other non-success result.
- The runner never throws and never settles a result twice: every failure mode
  (spawn failure, EPIPE when a hook exits before reading stdin, non-JSON
  payload, signal death) is reported as `outcome: "error"`.

## Running the tests

```
npm test
```

which runs, in the foreground with a 20 s per-test timeout:

```
node --test --test-timeout=20000 --test-reporter=spec test/config.test.ts test/matcher.test.ts test/runner.test.ts test/sdk.test.ts test/lifecycle.test.ts
```

Type-checking needs `typescript` and `@types/node`; the plugin adds no
dependencies of its own, so point `--typeRoots` at an existing install:

```
tsc -p tsconfig.json --noEmit --typeRoots <path-to-node_modules>/@types
```

## Runner guarantees

- The command runs through the platform shell (`cmd.exe` on Windows, `/bin/sh` elsewhere).
- The payload is written to stdin as JSON, then stdin is closed so the hook sees EOF.
- stdout and stderr are captured, each capped at 1 MiB (`MAX_OUTPUT_BYTES`).
- Exit 0 is `success`, exit 2 is `blocked`, any other nonzero exit is `failure`.
- A timeout kills the whole process tree: `taskkill /T` on Windows, and
  `detached` + `kill(-pgid, SIGKILL)` on POSIX. Both paths are covered by the
  unit-test suite on their respective platforms (see "Verified platforms").
- Spawn failures, EPIPE on an early hook exit, and non-serializable payloads are
  reported as `outcome: "error"`; the runner never throws and never settles twice.

## Differences from native Claude Code hooks

The hook config shape, payload shape, exit-code semantics, and matcher style
are deliberately Claude Code-compatible, but this plugin is **not** a full
Claude Code hooks implementation. Differences:

- **Unsupported events.** `Setup`, `UserPromptExpansion`, `PreSkillShellCommand`,
  `PermissionDenied`, `PostToolBatch`, `MessageDisplay`, `TaskCreated`,
  `TaskCompleted`, `TeammateIdle`, `InstructionsLoaded`, `DirectoryAdded`,
  `WorktreeCreate`, `WorktreeRemove` and `PreModelSwitch` have no faithful
  OpenCode equivalent. Configuring one is a config error, not a silent no-op.
- **Control output.** Only the fields under "Control output" are read.
  `PreToolUse` supports exit 2 but not the JSON `permissionDecision` or
  `updatedInput` fields.
- **Informational events.** `ConfigChange`, `Elicitation` and
  `ElicitationResult` can block or answer in Claude Code; here they cannot.
- **Timeouts are in milliseconds**; Claude Code uses seconds.
- **`question_prompt` is an OpenCode-specific extension** of `Notification`, and
  there are no notification delay semantics.
- **Permissions.** Only a `PermissionRequest` hook you configure can decide a
  permission, and only when the user would have been asked.
- **Matcher semantics differ in one place:** nonempty patterns are regex by
  default here (see "Compatibility changes from Phase 1"), and matching is
  case-insensitive full-string.
- **Shell execution.** Commands run through the platform shell (`cmd.exe` on
  Windows, `/bin/sh` elsewhere), matching how Claude Code executes hook
  commands. Payloads are passed via stdin as JSON, never interpolated into the
  command string.
- **Trust gate.** Claude Code has no equivalent of this plugin's explicit
  trusted-project activation; here a `hooks.json` file alone never activates
  hooks (see "Trust / trusted activation").

## Known limitations

- **Rejected prompts show a generic error.** OpenCode 2.6.7 reports a prompt
  blocked by `UserPromptSubmit` as `UnexpectedStatus: 500`. The hook's reason
  goes to the server log.
- **Blocking `PreCompact` fails the running turn**, because OpenCode has no way
  to skip a compaction cleanly. An auto compaction means the context is full, so
  the next turn will hit the same limit.
- **`PreCompact` can run early**, for a summary OpenCode prepares ahead of time,
  and is not told whether the compaction is manual or auto.
- **`FileChanged` covers only files OpenCode itself watches**, such as
  `.git/HEAD`. Editing an ordinary project file does not fire it; use
  `PostToolUse` with an `edit|write|patch` matcher for files the agent changes.
- **`SessionEnd` fires only when a session is deleted or archived.** Closing
  OpenCode does not fire it.
- **`experimental.idle` and `experimental.step` are marked experimental** by the
  SDK and may change between releases. `Stop`, `SubagentStop` and all context
  injection depend on them.
- **No `Stop` fires for failed or interrupted turns.** Use `StopFailure` and
  `Interrupt`.
- **`SessionStart` is tracked in memory.** After the plugin reloads, a session
  that was already open reports `resume` on its next turn.
- **Bounded caches trade completeness for memory.** Per-session state (256
  sessions) and dedupe sets (1000 keys) evict oldest-first.
- **Timeout behavior for PreToolUse is plugin policy**, not an SDK feature.
- **The trust gate is user-owned, not a sandbox.** The trust file is only as
  trustworthy as your user account; it does not replace OpenCode's native
  permission system.

## Verified platforms

Validation here is **unit-level**: the full test suite and the strict
TypeScript check. Native OpenCode integration was verified separately through
the host CLI (see "Native integration validation" below).

- **Windows 11, Node 24:** full unit-test suite (**161 tests**) and
  `tsc --noEmit` pass, including the process-tree timeout test. The test
  proves the grandchild really started (it marks itself before its work),
  watches past the grandchild's completion time, and has a negative control:
  run without a timeout, the same fixture *does* finish its work.
- **Linux, Node 24:** the unit-test suite runs in CI on every pull request,
  including the POSIX process-group timeout path.
- **OpenCode CLI 2.6.7 / `@opencode/plugin@2.6.6` (native integration, Windows,
  against a scripted local model):**
  - Context reached the model from `SessionStart` (startup, resume, compact),
    `UserPromptSubmit`, `SubagentStart`, `PostToolUse` and `PostToolUseFailure`.
  - `UserPromptSubmit` rejected a prompt, `PermissionRequest` allowed and denied
    a call, `PreCompact` prevented an auto compaction, and `Stop` and
    `SubagentStop` continued the turn.
  - `PreToolUse`, `PostCompact`, `StopFailure` and `SessionRename` ran.
  - `Notification` was verified interactively for both of its types.
  - **Unit tests only:** the `fork` source of `SessionStart` and every other
    bus event. Their payloads follow the SDK type declarations.

## Validation

```
npm test
# 161 tests, 161 pass, 0 fail, 0 skipped

npm run typecheck
# exits 0 (clean, local TypeScript devDependency)
```

The native integration checks are recorded above, not scripted in this repo.

## Development notes

OpenCode Hooks was developed through a human-supervised, AI-assisted software
engineering workflow using **OpenCode V2** and **Qwen4-35B-A3B Compact**,
hosted locally on a dedicated inference server with **Strata**. OmniRoute
routes model requests from OpenCode on the Windows development workstation.

| Component | Final development configuration |
|---|---|
| CPU | Intel Core i5 (8th generation) |
| System memory | 32 GB RAM |
| GPU | NVIDIA GeForce RTX 3060 (12 GB VRAM) |
| Inference engine | Strata 0.1.84 (CUDA) |
| Model | Qwen4-35B-A3B Compact |
| Context window | 256K (262,144 tokens) |
| KV cache | INT8, elastic allocation |
| Speculative decoding | MTP, specification 3 |
| Coding agent | OpenCode CLI 2.6.7 |

Selected development sessions reported generation speeds of approximately
53–74 tokens per second in OpenCode. These are observed session metrics,
not a project-wide average or guaranteed server-side decoding rate.

For the complete hardware and software specification, final Strata inference
configuration, and development workflow, see
[Development and local AI infrastructure](DEVELOPMENT.md).

The inference stack describes the environment used to develop this project;
it is not a runtime requirement for the plugin.

---

<p align="center">
  <img src="assets/icon.png" alt="ItsJJStack" width="64"><br>
  Built by <a href="https://github.com/itsJJStack"><b>ItsJJStack</b></a> · open-source tools for AI-assisted development
</p>
