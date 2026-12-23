<p align="center">
  <img src="assets/banner.png" alt="opencode-hooks by ItsJJStack" width="100%">
</p>
<p align="center">
  <img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-2DD4BF?labelColor=0A0E14">
  <a href="https://nodejs.org"><img alt="Node.js 24" src="https://img.shields.io/badge/node-24-8B7CFF?labelColor=0A0E14"></a>
  <a href="https://opencode.ai"><img alt="OpenCode plugin" src="https://img.shields.io/badge/OpenCode-plugin-FFB020?labelColor=0A0E14"></a>
</p>

# OpenCode Hooks (`@itsjjstack/opencode-hooks`)

Typed configuration, matchers, a hardened subprocess runner, and a thin OpenCode
SDK integration that registers `PreToolUse` / `PostToolUse` / `Notification` /
`Stop` / `SubagentStop` hooks.

This is the first release (`0.1.0`): the feature set is complete, the full
unit-test suite passes on Windows and Linux, and the native lifecycle contracts
were verified against OpenCode CLI 2.6.7 / `@opencode/plugin@2.6.6`. See
`CHANGELOG.md` for the release notes and the "Validation" section below for what
was actually exercised.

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
   set `OPENCODE_HOOKS_TRUSTED_PROJECT` to the **absolute path** of the
   authorized project, in the shell/host environment only. Without it, the
   plugin registers **nothing**, no matter what the config says.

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

- **`execute.before`** is the `PreToolUse` hook. The hook dispatcher runs the
  matching command hooks; if any exits with code 2 (or times out), the callback
  throws, which fails the tool call alone — the documented block lever
  ("Only execute.before may reject a call"). The thrown message carries the
  hook's stderr (then stdout) as feedback.
- **`execute.after`** is the `PostToolUse` hook. It is informational only: the
  callback never throws and never mutates `result`/`error`, so the tool outcome
  is preserved. Hook feedback is captured but does not alter the call.
- **`context.event.subscribe`** is the `Notification` hook. One subscription
  covers both supported native events; each event is mapped to a
  `notification_type`, groups are matched against that type, and matching hooks
  run sequentially in config order. Informational only — see below.
- **`context.event.subscribe` + `context.session.hook("experimental.idle", cb)`**
  together drive the `Stop` / `SubagentStop` hooks. The event stream carries the
  native `session.execution.started|succeeded|failed|interrupted` events (each
  with a native `id` and a durable aggregate/sequence); the idle hook records
  whether background work is still pending for the session's current execution
  round. A completion is dispatched only when the round, the idle eligibility,
  and the success event all line up. See below for the verified contract and its
  limits.

The hook *dispatcher* (`src/sdk.ts`) is plain logic over the config, matcher,
and runner, so it is testable without an SDK. The adapters only wire it to
`context.tool.hook` and `context.event.subscribe`.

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

`PostToolUse` adds `tool_response` (the tool result when completed, or
`{ error: "..." }` when the call errored).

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
- `permission.replied`, `form.replied`, and `form.cancelled` are lifecycle
  *resolutions*, not attention requests, so they are not mapped.
- Arbitrary forms are **not** mapped to an `elicitation_dialog` type: the SDK
  exposes no verified MCP elicitation contract.
- Events fire when the request is **created**. This plugin implements no
  Claude Code notification delays, because the SDK delivers no "attention
  deadline" signal to wait on.
- Hooks **never** approve a permission or answer a question. The adapter does
  not call `context.permission.reply` or any form-reply API, so it cannot act
  on the user's behalf.
- A hook failure or timeout is reported to stderr (`[opencode-hooks] …`) and never
  blocks the host's notification lifecycle, nor becomes an unhandled rejection.
- Redelivered events are deduplicated on event type + session ID + request ID.
  The dedupe set is bounded (1000 keys, oldest evicted first), so memory stays
  capped over a long session. The same request ID under a different session is
  treated as a different notification.

### Stop / SubagentStop (session completion)

A session completion is only a *completion* when several independent native
signals line up. The plugin observes two channels:

1. `context.event.subscribe({ types: ["session.execution.started",
   "session.execution.succeeded", "session.execution.failed",
   "session.execution.interrupted"], signal })` — the **execution-round**
   channel. Each event carries a native `id` plus a `durable` envelope with
   `aggregateID`/`seq` (see `@opencode/client`'s generated types). The session
   id is **not** an execution id, so two rounds inside one session are
   distinguishable.
2. `context.session.hook("experimental.idle", cb)` — the **eligibility**
   channel. The payload is `SessionIdle` = `{ sessionID, background }`. The
   hook runs when the Session finishes model work with no pending input, just
   before it goes idle; it does **not** run after interruption, failure, or
   control-only work, and it re-runs when a background notice (a child session,
   a shell, a codemode job) wakes the session. It carries **no event id**.

A completion is dispatched only when **all** of these hold for the same
session:

1. a `session.execution.started` event was observed (the round is open);
2. the idle hook reported an **empty `background` array** for that round —
   pending background work (child session, shell, codemode job, image, video)
   suppresses the completion until it finishes and the session goes idle again;
3. a `session.execution.succeeded` event was observed for that round;
4. `context.session.get({ sessionID })` classifies the session — `parentID`
   absent → root → `Stop`; set → child → `SubagentStop`; a failed lookup
   skips the completion rather than guessing;
5. the succeeded event has not been processed before (redeliveries are
   deduplicated on the native event id, for every execution-event type).

`failed` / `interrupted` events invalidate the round: no completion fires.
Idle callbacks arrive without an event id, so they attach only to the round
currently open for that session. An idle with no open round, or a succeeded
with no recorded idle, cannot be correlated: the completion is **skipped** and
the limitation is reported to stderr (`[opencode-hooks] …`). Timestamps and
delays are never used to guess correlation. The idle callback never runs hook
commands itself — only the `succeeded` event drives dispatch, so a completion
is never executed from both native mechanisms.

```json
{
  "hook_event_name": "Stop",
  "session_id": "ses_...",
  "cwd": "/path/to/project"
}
```

`SubagentStop` adds `agent_type` when the SDK records one (`SessionInfo.agent`).
A group's `matcher` is compiled against the event name — `Stop` for a root
session, `SubagentStop` for a child session — **not** against a tool name.
An omitted matcher, `""`, or a match-all expression (`*`, `**`) matches either.

The root/child decision comes from `session.get`; the lookup is cached per
session (bounded, 256 entries, oldest evicted). All per-session state (open
round, idle eligibility, classification) and the seen-event dedupe set are
bounded, so a long session cannot grow them without limit. Only a valid
`session.execution.started` event allocates completion state; an idle,
succeeded, failed, or interrupted event for a session with no open round does
**not** create a cache entry, so unmatched events cannot evict an active
execution round. Under legitimate capacity pressure — more than 256 sessions
that each actually started an execution — the oldest state is evicted to make
room; that is the only eviction path, and it is bounded by the configured
capacity.

#### Verified SDK contracts (`@opencode/plugin@2.6.6`)

| Channel | Fires when | Contract |
|---|---|---|
| `session.execution.started/succeeded/failed/interrupted` | Each session execution round changes state. | `{ id: EventID, created, type, durable: { aggregateID, seq, version: 1 }, data: { sessionID } }`; `failed` adds `data.error`, `interrupted` adds `data.reason`. |
| `session.hook("experimental.idle", cb)` | The Session finishes model work and has no pending input, just before it goes idle. Does **not** run after interruption, failure, or control-only work. | `SessionIdle` = `{ sessionID, background: SessionIdleBackground[] }` — kinds: `codemode`, `shell`, `subagent`, `image`, `video`. No event id. |

Classification: `context.session.get({ sessionID })` → `SessionInfo.parentID?`
(absent → root → `Stop`; set → child → `SubagentStop`).

#### Informational behavior (no continuation, no blocking)

Completion hooks are **informational only**. The SDK's only documented block
lever is `execute.before` (the tool domain); a session hook cannot reject a
lifecycle event. This plugin does **not** inject synthetic messages, resume
sessions, or trigger model requests from a completion hook. Exit 2 reports
unsupported completion blocking; other non-zero exits report failure; timeouts
report timeout. The Session goes idle regardless of the hook's exit code.

#### Limitations (documented, not invented)

- The `experimental.idle` hook is marked **Experimental** by the SDK; its shape
  may change.
- **Delivery order is not guaranteed.** The idle hook and the event stream are
  separate channels. If `succeeded` arrives before the idle callback (or before
  the round's `started`), or an idle arrives with no open round, the plugin
  **skips** the completion and reports the limitation — it never guesses with
  timestamps or delays. In practice the observed order is `started` → idle →
  `succeeded`, but the plugin treats any deviation as uncorrelated.
- An idle hook does **not** fire after interruption, failure, or control-only
  work — a failed or interrupted session produces no `Stop`/`SubagentStop`
  (its round is invalidated anyway).
- Background work suppresses the completion: while a child session or shell is
  still pending, the idle `background` array is non-empty and no `Stop` fires.
  The completion fires only once the background work finishes and the session
  goes idle again with an empty array (then `succeeded` arrives).
- **Exit 2 does not truly block.** The SDK's only documented block lever is
  `execute.before` (the tool domain); a session hook cannot reject. Exit 2
  from a completion hook is reported to stderr as unsupported completion
  blocking. Everything else Claude Code does with a blocked Stop (stopping the
  agent, returning control to the user) is **unsupported**.
- A hook failure or timeout is reported to stderr (`[opencode-hooks] …`) and never
  blocks the completion lifecycle, nor becomes an unhandled rejection.
- Redelivered execution events are deduplicated on the native event `id`
  (bounded set, 1000 keys, oldest evicted first), so a redelivery does not
  re-run the completion hooks. The dedupe set is **bounded**: once 1000 keys
  are held, the oldest is evicted, so a long session cannot grow it without
  limit. The tradeoff is that a redelivery whose event id was already evicted
  is treated as new — the set trades completeness for bounded memory, and the
  capacity (1000) is chosen to exceed any realistic redelivery window.

### Config gating

- `.opencode/hooks.json` (or the plugin option `configPath`) is loaded at
  setup. A **missing** file (ENOENT) is a clean no-op: no hooks registered,
  the host session unaffected.
- Any **other** read failure (permission denied, is-a-directory, …) is reported
  to stderr and yields no hooks — a broken config is surfaced, never silently
  skipped.
- Invalid config is reported to stderr (`[opencode-hooks] <path>: <message>`) and
  yields no hooks — it never crashes the host.
- `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, and `SubagentStop` are
  all wired. A config entry for any of them registers the corresponding
  registration; a missing entry registers nothing for that event.

### Timeout policy (plugin policy)

A hook that exceeds its `timeout` (default 10 s, cap 300 s) is killed (whole
process tree) and classified `timeout`. For `PreToolUse`, **a timeout blocks
the call** — same as exit 2. This mirrors Claude Code, where a hung hook stalls
the tool call; it is a deliberate plugin policy, not an SDK feature. For
`PostToolUse` a timeout is captured like any other non-success result and never
affects the already-completed call.

### Trust / trusted activation

**A `hooks.json` file alone never activates hooks.** Mere existence of
`.opencode/hooks.json` (or a `configPath` option) is not proof of
authorization: a repository that ships such a file is untrusted until the user
explicitly opts in.

Opt-in is the user-controlled environment variable
`OPENCODE_HOOKS_TRUSTED_PROJECT`, set **outside** the project (in the
shell or host environment, never in a file the repo ships). It holds an
**absolute path** to the authorized project. The plugin registers hooks only
when:

1. the env var is set to a non-empty absolute path, **and**
2. the current project directory (`context.location.directory`) resolves —
   via `realpath`, following symlinks and normalizing case — to that same path.

If either check fails, **no hooks are registered**, regardless of config
contents. The `configPath` plugin option does **not** bypass this gate: it only
relocates where the config is read from, never whether the project is trusted.

#### Package identity migration (Phase 5.5)

The trusted-project environment variable was renamed as part of rebranding the
plugin to the `@itsjjstack/opencode-hooks` package identity:

- **Canonical:** `OPENCODE_HOOKS_TRUSTED_PROJECT` — use this one.
- **Deprecated compatibility alias:**
  `OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT` — still honored, but only as a
  fallback while the canonical variable is absent or empty.

Precedence and fail-closed rule:

- If **only** the canonical variable is set, it authorizes (subject to the
  absolute-path and canonical-path checks above).
- If **only** the deprecated alias is set, it authorizes the same way — old
  setups keep working unchanged.
- If **both** are set to the **same** value, the project is trusted (they agree;
  no double registration happens — the gate reads one value).
- If **both** are set to **different** values, the gate **fails closed**:
  neither value is used and **no hooks are registered**. A conflicting pair is
  reported to stderr (`[opencode-hooks] ... fail closed`). This is deliberate:
  a stale or half-migrated environment must never silently authorize hooks.

Set `OPENCODE_HOOKS_TRUSTED_PROJECT` and remove
`OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT` from your environment to complete the
migration. Leaving the deprecated alias in place is safe only while it matches
the canonical value (or the canonical one is unset).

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

- The env var is only as trustworthy as whatever sets the process environment.
  Anything able to set it can already execute code, so this is an explicit,
  user-owned gate — not a sandbox or an isolation boundary.
- Canonical-path matching means a symlinked or case-different path that resolves
  to the authorized directory is accepted; a path that resolves elsewhere is not.
- This gate does **not** replace OpenCode's native permission system; it only
  decides whether this plugin registers hooks at all.

The installed `@opencode/plugin` SDK exposes no trust signal and no
input-mutation or feedback channel beyond throwing from `execute.before`, so
the gate lives in this plugin and deliberately does not invent one or alter
native permissions.

### Transactional registration

Registration is all-or-nothing across `PreToolUse`, `PostToolUse`,
`Notification`, and `Stop`/`SubagentStop`. If a later registration fails after
earlier ones succeeded, the earlier registrations are disposed and the original
registration error is rethrown — a partially activated plugin is never left
behind. Normal cleanup disposes **every** registration, attempting all of them
even when one disposal throws, then surfaces the first disposal error.
Notification disposal aborts the event subscription and waits for its loop to
finish, so no hook starts after cleanup begins. Completion disposal aborts its
execution-event subscription and waits for its loop to finish, disposes the
idle registration, and clears all per-session state. A completion command that
is **already running** when disposal begins is not interrupted: the runner's
`AbortSignal` only gates the *start* of a command (and the timeout kill), so an
in-flight command is allowed to finish on its own. Normal cleanup does not
force-kill it; only a configured `timeout` will terminate it.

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
  rejected. Events: `PreToolUse`, `PostToolUse`, `Notification`, `Stop`,
  `SubagentStop`.
- Each event maps to an **array of hook groups**. Each group is
  `{ matcher?, matcherType?, hooks }`.
- Each hook is `{ type: "command", command, timeout? }`. Only `type: "command"`
  is supported; a non-empty `command` string is required; `timeout` is a
  positive finite number of milliseconds (default 10 s, cap 300 s).
- Maximum 20 hooks per group.
- A `matcher` is validated for the declared `matcherType` and malformed
  patterns are rejected at config load, not at match time.

## Matcher semantics (Phase 1.1 refinement)

`matcher` is matched against the tool name, case-insensitively, as a **full string**.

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
- **`PostToolUse` / `Notification`**: every hook in every matching group runs
  to completion; results are collected for reporting only. Even an exit 2
  here does not stop the run — the tool (or notification) has already
  finished, and these hooks are informational.
- **`Stop` / `SubagentStop`**: same as PostToolUse/Notification — all matching
  hooks run, nothing is blocked, the session goes idle regardless of exit
  codes.

## Exit codes and timeout behavior

The runner maps each hook's outcome to a Claude Code-compatible result:

| Exit / condition | Outcome | PreToolUse | Other events |
|---|---|---|---|
| exit 0 | `success` | allowed | informational |
| exit 2 | `blocked` | **blocks the tool call** (callback throws; feedback = stderr, then stdout) | informational only |
| any other nonzero exit | `failure` | reported, does not block | informational |
| spawn error / non-serializable payload / killed by signal | `error` | reported, does not block | informational |
| timeout | `timeout` | **blocks the tool call** (plugin policy) | informational |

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
node --test --test-timeout=20000 --test-reporter=spec test/config.test.ts test/matcher.test.ts test/runner.test.ts test/sdk.test.ts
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

- **Blocking surface.** Claude Code can block on several events; here only
  `PreToolUse` can block a call (the SDK's only documented block lever is
  `execute.before`). `PostToolUse`, `Notification`, `Stop`, and `SubagentStop`
  are informational: exit 2 from them is reported, never enforced. A blocked
  Stop in Claude Code (stop the agent, return control) has **no equivalent**
  here — there is no synthetic continuation, no session resume, no injected
  message.
- **`question_prompt` is an OpenCode-specific extension.** Claude Code has no
  question-notification type; the SDK exposes interactive prompts only as
  `form.created`. There is no separate question event, no
  `elicitation_dialog` mapping, and no notification delay semantics (the SDK
  delivers no "attention deadline" signal).
- **Hooks never act on the user's behalf.** The plugin never calls
  `context.permission.reply` or any form-reply API; it cannot approve a
  permission or answer a question.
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

- **Completion hooks are informational and cannot block** — the SDK's only
  documented block lever is `execute.before`. Exit 2 from a completion hook is
  reported to stderr as unsupported completion blocking; the session goes idle
  regardless.
- **`experimental.idle` is marked Experimental** by the SDK; its shape may
  change between releases.
- **Delivery order between the idle hook and the event stream is not
  guaranteed.** If `succeeded` arrives before the idle callback (or before the
  round's `started`), or an idle arrives with no open round, the completion is
  **skipped** and the limitation is reported to stderr — the plugin never
  guesses correlation with timestamps or delays.
- **No completion fires for failed/interrupted sessions.** The idle hook does
  not run after interruption, failure, or control-only work, and the round is
  invalidated anyway.
- **Background work suppresses completions** until it finishes and the session
  goes idle again with an empty `background` array.
- **Bounded caches trade completeness for memory.** The per-session completion
  state (256 entries) and the dedupe sets (1000 keys each, for notification
  and completion events) evict oldest-first under pressure; a redelivery whose
  event id was already evicted is treated as new. Only a valid
  `session.execution.started` event allocates completion state, so unmatched
  events cannot evict an active round.
- **`question_prompt` maps only to `form.created`.** No verified
  `question.asked`-style contract exists in the installed SDK.
- **Timeout behavior for PreToolUse is plugin policy**, not an SDK feature.
- **The trust gate is user-owned, not a sandbox.** The env var is only as
  trustworthy as whatever sets the process environment; it does not replace
  OpenCode's native permission system.

## Verified platforms

Validation here is **unit-level**: the full test suite and the strict
TypeScript check. Native OpenCode integration was verified separately through
the host CLI (see "Native integration validation" below).

- **Windows 11, Node 24:** full unit-test suite (**135 tests**) and
  `tsc --noEmit` pass, including the process-tree timeout test. The test
  proves the grandchild really started (it marks itself before its work),
  watches past the grandchild's completion time, and has a negative control:
  run without a timeout, the same fixture *does* finish its work. Weakening
  the kill to shell-only was also confirmed to make that test fail, so it is
  not vacuous.
- **Linux (Docker), Node 24:** the same full unit-test suite (**135 tests**)
  passes, including the POSIX process-group timeout path
  (`detached` + `kill(-pgid, SIGKILL)`). Strict `tsc --noEmit` passes as well.
  This is **unit-test validation only** — it exercises `src/runner.ts` and the
  SDK adapters against fake contexts, not the native OpenCode host.
- **OpenCode CLI 2.6.7 / `@opencode/plugin@2.6.6` (native integration):**
  - `PreToolUse` and `PostToolUse` verified through native integration
    scenarios (real tool calls through the host).
  - `Stop` and `SubagentStop` verified using correlated native lifecycle
    events.
  - `Notification` verified interactively: `permission_prompt` (one request →
    one marker) and `question_prompt` (two intentional requests → two markers).
  - Explicit trusted-project activation and transactional registration /
    subscription cleanup verified.

## Validation

Unit-level (reproducible):

```
npm test
# 135 tests, 135 pass, 0 fail, 0 skipped

npm run typecheck
# exits 0 (clean, local TypeScript devDependency)
```

Native integration (OpenCode CLI 2.6.7) — recorded, not scripted in this repo:
PreToolUse/PostToolUse native scenarios; Stop/SubagentStop correlated
lifecycle events; Notification permission_prompt and question_prompt
interactive checks; trusted-project activation and registration cleanup. See
"Verified platforms" for the exact scope of each.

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
