# OpenCode Hooks versioning

OpenCode Hooks follows [Semantic Versioning 2.0.0](https://semver.org/). Choose the version by the highest compatibility impact since the previous release, regardless of commit count.

## Public API

Consumers can rely on the following interfaces as documented in the [README](README.md) for their installed version:

- **Hook configuration:** the `.opencode/hooks.json` format (or the `configPath` plugin option) — hook group shape, `matcher`/`matcherType` semantics, `type: "command"` hooks, and timeout rules (default 10 s, cap 300 s, max 20 hooks per group).
- **Lifecycle events:** the names, payload contracts, and blocking semantics of `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, and `SubagentStop`, including the `permission_prompt` and `question_prompt` notification mappings.
- **Trusted activation:** `OPENCODE_HOOKS_TRUSTED_PROJECT` as the canonical trust variable, and `OPENCODE_CLAUDE_HOOKS_TRUSTED_PROJECT` as a deprecated alias that is honored only while the canonical one is absent or empty, and fails closed when the two conflict.
- **Subprocess contract:** stdin JSON payload, stdout/stderr capture with caps, exit-code classification (0 = success, 2 = blocked, other = failure), and timeout behavior that kills the whole process tree.

Internal TypeScript modules, exact log wording, and the plugin id string are outside this contract.

## Choosing a release

SemVer treats `0.x` as initial development. The API may change. Our convention is to increment PATCH for compatible fixes and MINOR for new features, deprecations, or incompatible changes. Identify breaking changes and migration steps in the [changelog](CHANGELOG.md).

`1.0.0` establishes the stable public API. From then on:

| Change | Increment | Example |
| --- | --- | --- |
| Compatible bug fix | PATCH | `1.2.3` → `1.2.4` |
| Compatible public feature or deprecation | MINOR | `1.2.3` → `1.3.0` |
| Incompatible public change, such as removing the deprecated env var alias or a `hooks.json` field | MAJOR | `1.2.3` → `2.0.0` |

## Candidates and traceability

- Use the bare version in `package.json` and the lockfile; prefix Git tags with `v` (for example `v0.1.0`). Record the tag and commit for each published version in the [changelog](CHANGELOG.md).
- The publish workflow creates and pushes the `v<version>` tag automatically after a successful npm publish on `main`; if the tag already exists (a version was merged twice), it skips tagging instead of failing.
- Never replace a published version or move its tag; npm does not allow re-publishing. Publish corrections under a new version.
- Before publishing, confirm the version in `package.json` differs from the last published one (`npm view @itsjjstack/opencode-hooks version`); the CI publish fails on `EPUBLISHCONFLICT` otherwise.