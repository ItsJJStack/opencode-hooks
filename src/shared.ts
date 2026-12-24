/** Helpers shared by the SDK adapters: hook output, group matching, bounded state. */

import type { HookGroup } from "./config.ts";
import { compileMatcher } from "./matcher.ts";
import { runHook, type HookRunResult } from "./runner.ts";

export interface Registration {
  readonly dispose: () => Promise<void>;
}

/** Claude Code's cap on text a hook may add to the conversation. */
const MAX_CONTEXT_CHARS = 10_000;

/**
 * Pick the feedback text for a blocked/failed hook: stderr first (where Claude
 * Code hooks print their reason), then stdout. Empty when neither is present.
 */
export function pickFeedback(result: HookRunResult): string {
  const err = result.stderr.trim();
  const out = result.stdout.trim();
  if (err !== "") return err;
  if (out !== "") return out;
  return result.error ?? "";
}

/** Compile groups once; the returned function selects those matching a value, in config order. */
export function compileGroups(groups: readonly HookGroup[]): (value: string) => HookGroup[] {
  const compiled = groups.map((group) => ({ group, matches: compileMatcher(group.matcher, group.matcherType ?? "regex") }));
  return (value) => compiled.filter((c) => c.matches(value)).map((c) => c.group);
}

export interface ControlOutcome {
  readonly blocked: boolean;
  readonly reason: string;
  /** Text to add to the conversation; empty when no hook produced any. */
  readonly context: string;
  readonly permission?: { readonly behavior: "allow" | "deny"; readonly message?: string };
  readonly results: readonly HookRunResult[];
}

interface HookOutput {
  readonly decision?: unknown;
  readonly reason?: unknown;
  readonly hookSpecificOutput?: {
    readonly additionalContext?: unknown;
    readonly decision?: { readonly behavior?: unknown; readonly message?: unknown };
  };
}

/** JSON stdout is read only on exit 0, as in Claude Code. Null when stdout is not a JSON object. */
function parseOutput(result: HookRunResult): HookOutput | null {
  const text = result.stdout.trim();
  if (result.outcome !== "success" || !text.startsWith("{")) return null;
  try {
    return JSON.parse(text) as HookOutput;
  } catch {
    return null;
  }
}

/**
 * Run every hook in config order, reading its control output. Block reasons and
 * context accumulate, and one permission denial outweighs any approval. A failed
 * or timed-out hook is reported and never blocks. `plainContext` makes non-JSON
 * stdout count as context.
 */
export async function runControl(
  event: string,
  groups: readonly HookGroup[],
  payload: unknown,
  options: { readonly plainContext?: boolean } = {},
): Promise<ControlOutcome> {
  const results: HookRunResult[] = [];
  const contexts: string[] = [];
  const reasons: string[] = [];
  let permission: ControlOutcome["permission"];

  let index = 0;
  for (const group of groups) {
    for (const hook of group.hooks) {
      const result = await runHook(hook, index++, payload);
      results.push(result);
      if (result.outcome === "blocked") {
        reasons.push(pickFeedback(result) || `${event} hook blocked`);
        continue;
      }
      if (result.outcome !== "success") {
        console.error(`[opencode-hooks] ${event} hook failed (${result.outcome}): ${result.error ?? pickFeedback(result)}`);
        continue;
      }
      const output = parseOutput(result);
      if (output === null) {
        if (options.plainContext === true && result.stdout.trim() !== "") contexts.push(result.stdout.trim());
        continue;
      }
      const specific = output.hookSpecificOutput;
      if (typeof specific?.additionalContext === "string" && specific.additionalContext !== "") contexts.push(specific.additionalContext);
      const behavior = specific?.decision?.behavior;
      if ((behavior === "allow" || behavior === "deny") && permission?.behavior !== "deny") {
        const message = specific?.decision?.message;
        permission = { behavior, ...(typeof message === "string" ? { message } : {}) };
      }
      if (output.decision === "block") {
        reasons.push(typeof output.reason === "string" && output.reason !== "" ? output.reason : `${event} hook blocked`);
      }
    }
  }
  return {
    blocked: reasons.length > 0,
    reason: reasons.join("\n\n").slice(0, MAX_CONTEXT_CHARS),
    context: contexts.join("\n\n").slice(0, MAX_CONTEXT_CHARS),
    ...(permission !== undefined ? { permission } : {}),
    results,
  };
}

/** Bounded set of seen keys, evicting oldest-first, so a long session cannot grow it without limit. */
const MAX_SEEN_KEYS = 1000;

export class SeenKeys {
  private keys = new Map<string, true>();
  /** Return true the first time a key is seen, false on every later delivery. */
  isNew(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.set(key, true);
    while (this.keys.size > MAX_SEEN_KEYS) {
      const oldest = this.keys.keys().next();
      if (oldest.done) break;
      this.keys.delete(oldest.value);
    }
    return true;
  }
}

/** A bounded map: on insert, the oldest key is evicted once the cap is exceeded. */
export class BoundedCache<K, V> {
  private map = new Map<K, V>();
  private cap: number;
  constructor(cap: number) {
    this.cap = cap;
  }
  get(key: K): V | undefined {
    return this.map.get(key);
  }
  set(key: K, value: V): void {
    this.map.set(key, value);
    while (this.map.size > this.cap) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }
  delete(key: K): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

/** Text waiting to be added to a session's history before its next model step. */
export class PendingContext {
  private bySession = new BoundedCache<string, readonly string[]>(256);
  add(sessionID: string, text: string): void {
    if (text !== "") this.bySession.set(sessionID, [...(this.bySession.get(sessionID) ?? []), text]);
  }
  take(sessionID: string): readonly string[] {
    const texts = this.bySession.get(sessionID) ?? [];
    this.bySession.delete(sessionID);
    return texts;
  }
}