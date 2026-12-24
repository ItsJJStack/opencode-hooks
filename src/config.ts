/**
 * Typed hook configuration for the Claude Code-compatible hooks plugin.
 *
 * Config shape (Claude Code style):
 * {
 *   "hooks": {
 *     "PreToolUse": [
 *       { "matcher": "edit|write", "hooks": [ { "type": "command", "command": "...", "timeout": 10000 } ] }
 *     ]
 *   }
 * }
 *
 * `matcher` matches a tool name for tool events and an event-specific value (for example
 * the SessionStart source) for lifecycle events; see the README for the value per event.
 * `matcherType` selects the interpretation of `matcher`: "regex" (default), "glob",
 * or "auto" (glob when the pattern has glob metacharacters, regex otherwise).
 * `timeout` is in milliseconds; default DEFAULT_TIMEOUT_MS.
 */

import { validateMatcher, type MatcherType } from "./matcher.ts";

export const HOOK_EVENTS = [
  // Claude Code events
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "StopFailure",
  "Interrupt",
  "PreCompact",
  "PostCompact",
  "PostModelSwitch",
  "FileChanged",
  "ConfigChange",
  "CwdChanged",
  "Elicitation",
  "ElicitationResult",
  "SessionEnd",
  // OpenCode-only events
  "SessionFork",
  "SessionRename",
  "SessionRevert",
  "AgentSwitch",
  "RetryScheduled",
  "SkillActivated",
  "BranchChanged",
  "McpStatusChanged",
  "ShellStarted",
  "ShellEnded",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Claude Code events that OpenCode gives a plugin no faithful way to observe. */
export const UNSUPPORTED_CLAUDE_EVENTS = [
  "Setup",
  "UserPromptExpansion",
  "PreSkillShellCommand",
  "PermissionDenied",
  "PostToolBatch",
  "MessageDisplay",
  "TaskCreated",
  "TaskCompleted",
  "TeammateIdle",
  "InstructionsLoaded",
  "DirectoryAdded",
  "WorktreeCreate",
  "WorktreeRemove",
  "PreModelSwitch",
] as const;
const UNSUPPORTED_SET = new Set<string>(UNSUPPORTED_CLAUDE_EVENTS);

export interface CommandHook {
  readonly type: "command";
  readonly command: string;
  /** Milliseconds before the hook process is killed. */
  readonly timeout?: number;
}

export interface HookGroup {
  /** Tool name pattern. Omit or `*` to match every tool. */
  readonly matcher?: string;
  /** How to read `matcher`: "regex" (default), "glob", or "auto". */
  readonly matcherType?: MatcherTypeConfig;
  readonly hooks: readonly CommandHook[];
}

export interface HookConfig {
  readonly hooks: Partial<Record<HookEvent, readonly HookGroup[]>>;
}

export const DEFAULT_TIMEOUT_MS = 10_000;

export const MATCHER_TYPES = ["regex", "glob", "auto"] as const;
export type MatcherTypeConfig = (typeof MATCHER_TYPES)[number];
const MATCHER_TYPE_SET = new Set<string>(MATCHER_TYPES);

export interface ConfigError {
  readonly path: string;
  readonly message: string;
}

export interface ConfigResult {
  readonly ok: boolean;
  readonly config: HookConfig;
  readonly errors: readonly ConfigError[];
}

const EVENT_SET = new Set<string>(HOOK_EVENTS);
const MAX_TIMEOUT_MS = 300_000;
const MAX_HOOKS_PER_GROUP = 20;

export function parseConfig(raw: unknown): ConfigResult {
  const errors: ConfigError[] = [];
  const root = raw as Record<string, unknown>;
  const hooksObj = root?.hooks;
  if (hooksObj === undefined) {
    return { ok: false, config: { hooks: {} }, errors: [{ path: "hooks", message: "missing required 'hooks' object" }] };
  }
  if (typeof hooksObj !== "object" || Array.isArray(hooksObj)) {
    return { ok: false, config: { hooks: {} }, errors: [{ path: "hooks", message: "'hooks' must be an object" }] };
  }

  const parsed: Partial<Record<HookEvent, readonly HookGroup[]>> = {};
  for (const [eventKey, groups] of Object.entries(hooksObj as Record<string, unknown>)) {
    if (UNSUPPORTED_SET.has(eventKey)) {
      errors.push({ path: `hooks.${eventKey}`, message: `'${eventKey}' is a Claude Code event with no OpenCode equivalent; remove it` });
      continue;
    }
    if (!EVENT_SET.has(eventKey)) {
      errors.push({ path: `hooks.${eventKey}`, message: `unknown hook event '${eventKey}'; expected one of ${HOOK_EVENTS.join(", ")}` });
      continue;
    }
    const event = eventKey as HookEvent;
    if (!Array.isArray(groups)) {
      errors.push({ path: `hooks.${eventKey}`, message: "expected an array of hook groups" });
      continue;
    }
    const parsedGroups: HookGroup[] = [];
    groups.forEach((group, i) => {
      const groupPath = `hooks.${eventKey}[${i}]`;
      if (typeof group !== "object" || group === null || Array.isArray(group)) {
        errors.push({ path: groupPath, message: "hook group must be an object" });
        return;
      }
      const g = group as Record<string, unknown>;
      const matcher = g.matcher;
      const matcherType = g.matcherType;
      let resolvedType: MatcherTypeConfig | undefined;
      if (matcherType !== undefined) {
        if (typeof matcherType !== "string" || !MATCHER_TYPE_SET.has(matcherType)) {
          errors.push({
            path: `${groupPath}.matcherType`,
            message: `matcherType must be one of ${MATCHER_TYPES.join(", ")}`,
          });
        } else {
          resolvedType = matcherType as MatcherTypeConfig;
        }
      }
      if (matcher !== undefined && typeof matcher !== "string") {
        errors.push({ path: `${groupPath}.matcher`, message: "matcher must be a string" });
      } else if (typeof matcher === "string") {
        const problem = validateMatcher(matcher.trim(), resolvedType ?? "regex");
        if (problem !== null) {
          errors.push({ path: `${groupPath}.matcher`, message: problem });
        } else if (event === "PreCompact" && matcher.trim() !== "" && matcher.trim() !== "*") {
          // Ignoring it would run a "manual"-only hook on every compaction.
          errors.push({
            path: `${groupPath}.matcher`,
            message: "PreCompact does not support a matcher: OpenCode does not tell the hook whether a compaction is manual or auto",
          });
        }
      }
      const hooksList = g.hooks;
      if (!Array.isArray(hooksList) || hooksList.length === 0) {
        errors.push({ path: `${groupPath}.hooks`, message: "expected a non-empty array of hook commands" });
        return;
      }
      if (hooksList.length > MAX_HOOKS_PER_GROUP) {
        errors.push({ path: `${groupPath}.hooks`, message: `too many hooks (max ${MAX_HOOKS_PER_GROUP} per group)` });
        return;
      }
      const parsedHooks: CommandHook[] = [];
      hooksList.forEach((hook, j) => {
        const hookPath = `${groupPath}.hooks[${j}]`;
        if (typeof hook !== "object" || hook === null || Array.isArray(hook)) {
          errors.push({ path: hookPath, message: "hook entry must be an object" });
          return;
        }
        const h = hook as Record<string, unknown>;
        if (typeof h.command !== "string" || h.command.trim().length === 0) {
          errors.push({ path: `${hookPath}.command`, message: "command must be a non-empty string" });
          return;
        }
        if (h.type !== "command") {
          errors.push({ path: `${hookPath}.type`, message: "only 'command' hooks are supported in phase 1" });
        }
        let timeout: number | undefined;
        if (h.timeout !== undefined) {
          if (typeof h.timeout !== "number" || !Number.isFinite(h.timeout) || h.timeout <= 0) {
            errors.push({ path: `${hookPath}.timeout`, message: "timeout must be a positive finite number (milliseconds)" });
          } else if (h.timeout > MAX_TIMEOUT_MS) {
            errors.push({ path: `${hookPath}.timeout`, message: `timeout exceeds ${MAX_TIMEOUT_MS}ms` });
          } else {
            timeout = Math.floor(h.timeout);
          }
        }
        parsedHooks.push({ type: "command", command: h.command, timeout });
      });
      parsedGroups.push({
        matcher: typeof matcher === "string" ? matcher : undefined,
        matcherType: resolvedType,
        hooks: parsedHooks,
      });
    });
    parsed[event] = parsedGroups;
  }

  const config: HookConfig = { hooks: parsed };
  return { ok: errors.length === 0, config, errors };
}

export function parseConfigFile(json: string): ConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    return { ok: false, config: { hooks: {} }, errors: [{ path: "<file>", message: `invalid JSON: ${(e as Error).message}` }] };
  }
  return parseConfig(raw);
}

/** Effective timeout for a hook: explicit value clamped to (0, MAX_TIMEOUT_MS], else default. */
export function effectiveTimeout(hook: CommandHook): number {
  const t = hook.timeout;
  if (t === undefined) return DEFAULT_TIMEOUT_MS;
  if (t <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(t, MAX_TIMEOUT_MS);
}
