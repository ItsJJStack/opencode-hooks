## Summary

<!-- What changed and why? -->

## Changes

-

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test` (135 tests must pass)
- [ ] Other checks (list below, or write "not run")

Additional verification:

## Safety and compatibility

- [ ] No secrets, credentials, or personal paths are included.
- [ ] Trust gate invariants preserved: a `hooks.json` file alone never activates hooks, `configPath` never bypasses the gate, and conflicting trust env values fail closed.
- [ ] Payload and event contracts unchanged, or the change is described with its migration impact: `hooks.json` format, lifecycle event names, stdin/stdout payload shapes (see `VERSIONING.md`).
- [ ] Hook fixtures in `test/fixtures/` are unchanged, or the change is explained below.
- [ ] User-facing, API, or configuration changes are described.
- [ ] Documentation is updated where needed.
- [ ] The version in `package.json` is bumped if this merge should publish a new version.

Notes:

## Checklist

- [ ] The change is scoped and tested.
- [ ] The PR description explains any known limitations.
