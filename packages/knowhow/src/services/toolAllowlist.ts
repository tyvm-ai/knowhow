/**
 * Role-specific runtime tool allowlists.
 *
 * An allowlist is a list of exact tool names and/or glob patterns (`*`, `?`,
 * `[..]`, `{a,b}` via minimatch). It is case-sensitive and strict:
 * - `undefined` => unrestricted
 * - `[]`        => nothing is allowed
 * - there are NO implicit exemptions. Include `finalAnswer` / `waitForInput`
 *   (see AGENT_CONTROL_TOOLS) yourself if the role needs to end or park.
 *
 * Enforcement points (all use these helpers):
 * - BaseAgent filters what it advertises (enabled tools + deferred catalog).
 * - BaseAgent runs every tool call inside `runWithToolAllowlist`, and
 *   ToolsService checks the active allowlist on every call path (callTool,
 *   getFunction/MCP, MinimalToolsService hidden dispatch + the `callTool`
 *   meta-tool, `multi_tool_use.parallel` sub-calls, nested agentCall /
 *   executeScript calls which inherit the async context).
 * - Nested contexts can only narrow: a call must satisfy every layer.
 */
import { AsyncLocalStorage } from "async_hooks";
import { minimatch } from "minimatch";

/** Agent-control tools a long-lived role typically needs to end a turn or park. */
export const AGENT_CONTROL_TOOLS = ["finalAnswer", "waitForInput"];

export type ToolAllowlist = string[];

export class ToolAllowlistDeniedError extends Error {
  constructor(public toolName: string) {
    super(
      `Tool call denied: ${toolName} is not in this session's tool allowlist`
    );
    this.name = "ToolAllowlistDeniedError";
  }
}

/** Validate and de-duplicate an allowlist. Throws on malformed input. */
export function normalizeToolAllowlist(
  patterns: readonly string[] | undefined | null
): ToolAllowlist | undefined {
  if (patterns === undefined || patterns === null) return undefined;
  if (!Array.isArray(patterns)) {
    throw new Error("toolAllowlist must be an array of tool names/globs");
  }
  for (const p of patterns) {
    if (typeof p !== "string" || !p.trim()) {
      throw new Error("toolAllowlist entries must be non-empty strings");
    }
    // A leading "!" would make minimatch match everything EXCEPT the name,
    // silently widening the allowlist; "#" is a comment. Fail closed.
    if (/^\s*[!#]/.test(p)) {
      throw new Error(
        `toolAllowlist entry "${p}" is invalid: negation ("!") and comment ("#") patterns are not supported`
      );
    }
  }
  return [...new Set(patterns.map((p) => p.trim()))];
}

/** Does one allowlist permit this tool name? `undefined` allows everything. */
export function isToolNameAllowed(
  allowlist: readonly string[] | undefined,
  toolName: string
): boolean {
  if (!allowlist) return true;
  if (!toolName) return false;
  return allowlist.some(
    (pattern) =>
      pattern === toolName ||
      // Never negate/comment, even if an unvalidated list reaches here.
      (!/^\s*[!#]/.test(pattern) &&
        minimatch(toolName, pattern, { nonegate: true, nocomment: true }))
  );
}

/** Filter a list of tools (or names via `getName`) down to the allowed ones. */
export function filterByToolAllowlist<T>(
  allowlist: readonly string[] | undefined,
  items: T[],
  getName: (item: T) => string
): T[] {
  if (!allowlist) return items;
  return items.filter((item) => isToolNameAllowed(allowlist, getName(item)));
}

// ---------------------------------------------------------------------------
// Per-call (async context) layers, inherited by everything a tool call spawns.
// ---------------------------------------------------------------------------
const allowlistStorage = new AsyncLocalStorage<ToolAllowlist[]>();

/** Active allowlist layers (each must allow a call), or undefined if none. */
export function getActiveToolAllowlists(): ToolAllowlist[] | undefined {
  return allowlistStorage.getStore();
}

/** Is the tool allowed by every active layer? True when none are active. */
export function isToolAllowedByActiveAllowlist(toolName: string): boolean {
  const layers = allowlistStorage.getStore();
  if (!layers) return true;
  return layers.every((layer) => isToolNameAllowed(layer, toolName));
}

/**
 * Filter a name list by the active allowlist (used by discovery tools such as
 * listAvailableTools / inspectTools so they don't leak hidden tools).
 */
export function filterByActiveToolAllowlist<T>(
  items: T[],
  getName: (item: T) => string
): T[] {
  const layers = allowlistStorage.getStore();
  if (!layers) return items;
  return items.filter((item) =>
    layers.every((layer) => isToolNameAllowed(layer, getName(item)))
  );
}

/** Throws ToolAllowlistDeniedError unless the active allowlist permits the tool. */
export function assertToolAllowedByActiveAllowlist(toolName: string): void {
  if (!isToolAllowedByActiveAllowlist(toolName)) {
    throw new ToolAllowlistDeniedError(toolName);
  }
}

/**
 * Run fn with `allowlist` narrowing any allowlist already active.
 * `undefined` leaves the current context untouched (no restriction added).
 */
export function runWithToolAllowlist<T>(
  allowlist: readonly string[] | undefined | null,
  fn: () => T
): T {
  const normalized = normalizeToolAllowlist(allowlist);
  if (!normalized) return fn();
  const layers = allowlistStorage.getStore() || [];
  return allowlistStorage.run([...layers, normalized], fn);
}

/**
 * Isolation boundary for trusted, independent roles. Runs fn with NO inherited
 * allowlist layers, so e.g. a tool the operator is allowed to call (voiceEngineer)
 * can start a separate interactive agent that is governed only by its own
 * allowlist. Only trusted code (tool implementations, runtimes) should call
 * this; the model can't reach it. Interactive runs inherit the caller's
 * allowlist by default (fail closed); pass `inheritToolAllowlist: false` to
 * detach explicitly.
 */
export function runDetachedFromToolAllowlist<T>(fn: () => T): T {
  return allowlistStorage.run(undefined as unknown as ToolAllowlist[], fn);
}
