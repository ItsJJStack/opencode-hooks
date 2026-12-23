# Security Policy

## Reporting a Vulnerability

Please do not report security vulnerabilities in public issues or discussions.

Once GitHub's private vulnerability reporting is enabled for this repository, use **Report a vulnerability** on the repository's **Security** tab. This creates a private advisory visible only to the maintainers and the reporter.

If private vulnerability reporting is not available, do not post exploit details publicly. Open a minimal issue asking the maintainers to enable a private reporting channel, without including sensitive details.

Include the affected version, impact, and minimal reproduction steps. Redact API keys, tokens, passwords, and absolute personal paths.

The maintainers will acknowledge reports as soon as practical and coordinate a fix and disclosure with the reporter.

## Scope notes

This package executes user-authored shell commands by design (that is its purpose: Claude Code-compatible hooks). The trust boundary is the explicit trusted-project gate: hooks run only when the project's absolute path is listed in the user-level `~/.config/opencode/hooks-trust.json`. Reports that bypass this gate — for example a config path that activates hooks on an untrusted project, or an invalid trust file that still authorizes — are in scope. The gate is user-owned, not a sandbox; it does not replace OpenCode's native permission system, and behavior within an already-trusted project is by design.