# Contributing

Thanks for considering a contribution to `@itsjjstack/opencode-hooks`.

## Development setup

- Node.js 24
- npm

Clone the repository, install the locked dependencies, then test and typecheck:

```bash
git clone https://github.com/ItsJJStack/opencode-hooks.git
cd opencode-hooks
npm ci
npm test
npm run typecheck
```

The test suite runs with `node --test` on the TypeScript files directly (Node 24 strips types); there is no build step.

## Before opening a pull request

- Keep changes focused and explain the user-facing effect.
- Add or update tests for behavior changes. The current suite (135 tests) must pass.
- Run `npm test` and `npm run typecheck`; include their results in the pull request.
- Do not add API keys, tokens, passwords, or absolute personal paths to code, tests, logs, or issues.
- Keep hook fixtures in `test/fixtures/` synthetic. Do not modify fixtures unless the change specifically requires it and explains why.
- Do not add dependencies without explaining why they are needed. Runtime dependencies stay minimal: `@opencode/plugin` is pinned exactly and `effect` is a peer dependency supplied by the host.
- Preserve the trust gate invariants: a `hooks.json` file alone must never activate hooks, `configPath` must never bypass the gate, and conflicting trust env values must fail closed.
- Preserve the payload and event contracts: hooks.json format, lifecycle event names, and stdin/stdout payload shapes are public API (see [VERSIONING.md](VERSIONING.md)).

## Pull requests

Open a pull request against `main`. The CI workflow runs `npm ci`, the typecheck, and the test suite on every pull request and on every merge to `main`; the publish workflow then publishes to npm automatically and tags the release as `v<version>`. Describe any security, compatibility, or migration impact, and bump the version in `package.json` when the merge should publish a new version. A maintainer may ask for changes before merging.

## Issues

Use GitHub issues so maintainers get the context needed to triage the report. Include the affected version, the hooks.json snippet (redacted), and the stderr output. Never include secrets, tokens, or exploit details in a public issue.

## Reporting security issues

Use the private process in [SECURITY.md](SECURITY.md). Do not disclose an exploitable vulnerability in a public issue.