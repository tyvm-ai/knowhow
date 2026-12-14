/**
 * toolGlobals.ts — the single implementation of "every tool is a top-level
 * function" for BOTH script paths (in-process ScriptExecutor and the forked
 * script-worker used by executeScript/startScript/startScriptFile).
 *
 * For every tool registered on the ToolsService (including tools the LLM
 * prompt hides, e.g. lazily-enabled ones) the sandbox gets:
 *
 *   - `<toolName>(params)`          shorthand for `callTool("<toolName>", params)`
 *   - `tools["<toolName>"](params)` the same, for EVERY name (works for names
 *                                    that are not valid identifiers, e.g. MCP
 *                                    `server.tool` / `my-tool`, and for names
 *                                    that collide with a reserved global or a
 *                                    JS builtin)
 *
 * Collision rules (a script must never lose a built-in capability):
 *   - names in RESERVED_SANDBOX_GLOBALS are never shadowed as globals;
 *   - names that are not JS identifiers get no global;
 *   - names that already exist as a global inside the isolate (Object, Array,
 *     Date, JSON, ...) are not overwritten.
 * Skipped names stay reachable through `callTool(name, params)` and `tools[name]`
 * and are listed in the `tool_globals_registered` trace event.
 *
 * Shorthand and `tools[...]` always route through `callTool`, so the
 * ScriptPolicy allow/deny lists, quotas (maxToolCalls), pause/cancel gate and
 * the nested-executeScript block apply identically to every call style.
 */
import type ivm from "isolated-vm";

/** Globals the sandbox owns. A tool with one of these names is never shadowed. */
export const RESERVED_SANDBOX_GLOBALS: ReadonlySet<string> = new Set([
  "callTool",
  "llm",
  "decide",
  "noul",
  "choice",
  "score",
  "agent",
  "sleep",
  "createArtifact",
  "getQuotaUsage",
  "console",
  "globalThis",
  "executeScript",
  "tools",
  "workers",
  "remoteAgent",
  "phone",
  // worker-only helpers (reserved everywhere so both paths behave the same)
  "scriptArgs",
  "scriptState",
  "runInfo",
  "setState",
  "checkpoint",
  "emit",
  "waitForMessage",
  "onMessage",
  "offMessage",
  "isCancelled",
  "untilCancelled",
]);

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export interface ToolGlobalPlan {
  /** names exposed as top-level functions (valid identifier, not reserved) */
  shorthand: string[];
  /** every tool name, exposed through `tools[name]` */
  all: string[];
  /** names not exposed as globals because they are reserved sandbox globals */
  reserved: string[];
  /** names not exposed as globals because they are not valid JS identifiers */
  invalid: string[];
}

export function planToolGlobals(names: unknown): ToolGlobalPlan {
  const plan: ToolGlobalPlan = { shorthand: [], all: [], reserved: [], invalid: [] };
  const seen = new Set<string>();
  for (const n of Array.isArray(names) ? names : []) {
    if (typeof n !== "string" || !n || seen.has(n)) continue;
    seen.add(n);
    plan.all.push(n);
    if (RESERVED_SANDBOX_GLOBALS.has(n)) plan.reserved.push(n);
    else if (!IDENTIFIER.test(n)) plan.invalid.push(n);
    else plan.shorthand.push(n);
  }
  return plan;
}

/** Runs inside the isolate. Returns a JSON string: the shorthand names that collided with an existing global. */
export const TOOL_GLOBALS_JS = `
(function () {
  var shorthand = globalThis.__tool_names || [];
  var all = globalThis.__tool_all_names || [];
  var map = Object.create(null);
  all.forEach(function (n) {
    map[n] = function (params) { return callTool(n, params || {}); };
  });
  globalThis.tools = Object.freeze(map);
  var collisions = [];
  shorthand.forEach(function (n) {
    if (typeof globalThis[n] === "undefined") globalThis[n] = map[n];
    else collisions.push(n);
  });
  return JSON.stringify(collisions);
})()
`;

export interface InstalledToolGlobals {
  plan: ToolGlobalPlan;
  /** shorthand names skipped because the isolate already had a global of that name */
  collisions: string[];
  /** the data for the `tool_globals_registered` trace event */
  event: Record<string, unknown>;
}

/** Install `<tool>()` shorthands and the `tools` map into an isolate context. */
export async function installToolGlobals(
  vmContext: ivm.Context,
  ivmRuntime: typeof ivm,
  toolNames: unknown
): Promise<InstalledToolGlobals> {
  const plan = planToolGlobals(toolNames);
  const globalRef = vmContext.global;
  // `__tool_names` is also read by the phone.* helpers (worker_<i>_* tools).
  await globalRef.set("__tool_names", new ivmRuntime.ExternalCopy(plan.shorthand).copyInto());
  await globalRef.set("__tool_all_names", new ivmRuntime.ExternalCopy(plan.all).copyInto());
  let collisions: string[] = [];
  try {
    collisions = JSON.parse(String(await vmContext.eval(TOOL_GLOBALS_JS)));
  } catch {
    collisions = [];
  }
  const skippedShorthand = new Set(collisions);
  return {
    plan,
    collisions,
    event: {
      count: plan.shorthand.length - skippedShorthand.size,
      total: plan.all.length,
      skipped: {
        reserved: plan.reserved,
        invalidIdentifier: plan.invalid,
        collidesWithGlobal: collisions,
      },
    },
  };
}

/**
 * Throw when a ToolsService.callTool response is the error shape
 * (`toolMessages[0].name === "error"`, `functionResp: undefined`). Without this a
 * failing tool silently becomes `null` inside the script.
 */
export function throwIfToolError(raw: unknown, toolName: string): void {
  const msg: any = (raw as any)?.toolMessages?.[0];
  if (msg && msg.name === "error") {
    throw new Error(`Tool '${toolName}' failed: ${msg.content ?? "unknown error"}`);
  }
}
