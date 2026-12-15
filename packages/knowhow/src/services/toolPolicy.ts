/**
 * Tool-call policy: argument-aware allowlist evaluated outside every override
 * and wrapper in ToolsService.
 *
 * Rule format: { tool, workerId?, allow?: [{ argName: literal | literal[] | "*" }] }
 * - rules are OR'ed; fields inside one allow entry are AND'ed
 * - values match exactly (strings compared after String()), lists = any-of,
 *   "*" = anything; no prefix / regex / index-wise matching
 * - fields omitted from an allow entry count as "*", except REQUIRED_PINS
 * - no matching rule => deny
 */
import { AsyncLocalStorage } from "async_hooks";

export type ArgMatcher = string | number | boolean | (string | number | boolean)[];

export interface ToolPolicyRule {
  tool: string;
  workerId?: string;
  allow?: { [argName: string]: ArgMatcher }[];
}

export interface ToolPolicy {
  rules: ToolPolicyRule[];
  /** Narrowing layers: a call must also be allowed by each of these. */
  and?: ToolPolicy[];
}

export interface PolicyVerdict {
  allowed: boolean;
  reason?: string;
}

export interface EvaluateOptions {
  workerId?: string;
  /**
   * Map a concrete tool name (e.g. worker_0_execCommand) to { base, workerId, cwd }.
   * `cwd` is the remote root the tool runs in (matched against a pinned `cwd`).
   */
  resolveToolName?: (
    name: string
  ) => { base: string; workerId?: string; cwd?: string } | undefined;
}

/** Tools whose allow entries must pin these fields (omitting them is not "*"). */
export const REQUIRED_PINS: { [tool: string]: string[] } = {
  execCommand: ["command", "cwd"],
  workerExec: ["worker", "command"],
};

/** Reserved/transport args ignored by the matcher. */
export const RESERVED_ARGS = ["__grantId", "__sessionId", "_ctx"];

export class ToolPolicyDeniedError extends Error {
  constructor(public toolName: string, public reason: string) {
    super(`Tool call denied by policy: ${toolName} (${reason})`);
    this.name = "ToolPolicyDeniedError";
  }
}


/**
 * Rebuild named args for a call. Positional tools get args zipped with the
 * declared property order; non-positional tools take args[0]. Reserved args
 * are stripped.
 */
export function normalizeArgs(
  tool: { function?: { parameters?: any } } | undefined,
  args: any[] | { [k: string]: any }
): { [k: string]: any } {
  const params = tool?.function?.parameters || {};
  let named: { [k: string]: any } = {};
  if (Array.isArray(args)) {
    if (params.positional) {
      const keys = Object.keys(params.properties || {});
      keys.forEach((k, i) => {
        if (i < args.length && args[i] !== undefined) named[k] = args[i];
      });
    } else if (args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
      named = { ...args[0] };
    }
  } else if (args && typeof args === "object") {
    named = { ...args };
  }
  for (const r of RESERVED_ARGS) delete named[r];
  return named;
}

function isScalar(v: any) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

/** `cwd` values may be written as "~/..." (the worker Root header form). */
function canonical(key: string, v: string): string {
  if (key !== "cwd") return v;
  let out = v;
  if (out === "~" || out.startsWith("~/")) {
    try {
      out = require("os").homedir() + out.slice(1);
    } catch {
      /* browser-ish runtimes: keep as is */
    }
  }
  return out.length > 1 ? out.replace(/\/+$/, "") : out;
}

function matchValue(matcher: ArgMatcher, value: any, key = ""): boolean {
  if (matcher === "*") return true;
  if (value === undefined || value === null) return false;
  if (!isScalar(value)) return false; // objects/arrays only match "*"
  const v = canonical(key, String(value));
  if (Array.isArray(matcher)) {
    return matcher.some((m) => m !== "*" && canonical(key, String(m)) === v);
  }
  return canonical(key, String(matcher)) === v;
}

/** Validate a policy; returns a list of problems (empty = valid). */
export function validatePolicy(policy: any): string[] {
  const errors: string[] = [];
  if (!policy || typeof policy !== "object" || !Array.isArray(policy.rules)) {
    return ["policy must be an object with a rules array"];
  }
  policy.rules.forEach((rule: any, i: number) => {
    if (!rule || typeof rule.tool !== "string" || !rule.tool) {
      errors.push(`rules[${i}]: tool must be a non-empty string`);
      return;
    }
    if (rule.workerId !== undefined && typeof rule.workerId !== "string") {
      errors.push(`rules[${i}]: workerId must be a string`);
    }
    if (rule.allow !== undefined && !Array.isArray(rule.allow)) {
      errors.push(`rules[${i}]: allow must be an array`);
      return;
    }
    const pins = REQUIRED_PINS[rule.tool] || [];
    if (pins.length && (!rule.allow || rule.allow.length === 0)) {
      errors.push(`rules[${i}]: ${rule.tool} requires allow entries pinning ${pins.join(", ")}`);
    }
    (rule.allow || []).forEach((entry: any, j: number) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        errors.push(`rules[${i}].allow[${j}]: must be an object`);
        return;
      }
      for (const [k, m] of Object.entries(entry)) {
        const ok =
          isScalar(m) || (Array.isArray(m) && m.length > 0 && m.every(isScalar));
        if (!ok) errors.push(`rules[${i}].allow[${j}].${k}: must be a literal, list of literals, or "*"`);
      }
      for (const p of pins) {
        if (!(p in entry)) errors.push(`rules[${i}].allow[${j}]: ${rule.tool} must pin "${p}"`);
        else if (entry[p] === "*" || (Array.isArray(entry[p]) && entry[p].includes("*"))) {
          errors.push(`rules[${i}].allow[${j}]: ${rule.tool} "${p}" may not be "*"`);
        }
      }
    });
  });
  return errors;
}

export function assertValidPolicy(policy: any): ToolPolicy {
  const errors = validatePolicy(policy);
  if (errors.length) throw new Error(`Invalid tool policy: ${errors.join("; ")}`);
  return policy as ToolPolicy;
}

/** Accepts a ToolPolicy or a bare rules array. */
export function toToolPolicy(input: any): ToolPolicy | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "string") input = JSON.parse(input);
  if (Array.isArray(input)) return { rules: input };
  return input;
}

const WORKER_PREFIX = /^worker_(\d+)_(.+)$/;


/** Default resolver: worker_N_<tool> -> <tool> (worker id unknown to the core). */
export function defaultResolveToolName(name: string) {
  const m = WORKER_PREFIX.exec(name);
  return m ? { base: m[2] } as { base: string; workerId?: string; cwd?: string } : undefined;
}

function ruleMatchesName(
  rule: ToolPolicyRule,
  name: string,
  opts: EvaluateOptions
): boolean {
  let workerId = opts.workerId;
  let candidates = [name];
  const resolved = (opts.resolveToolName || defaultResolveToolName)(name);
  if (resolved) {
    candidates.push(resolved.base);
    if (resolved.workerId) workerId = resolved.workerId;
  }
  if (!candidates.includes(rule.tool)) return false;
  if (rule.workerId !== undefined && rule.workerId !== workerId) return false;
  return true;
}

function evaluateRules(
  policy: ToolPolicy,
  toolName: string,
  namedArgs: { [k: string]: any },
  opts: EvaluateOptions
): PolicyVerdict {
  const rules = (policy.rules || []).filter((r) => ruleMatchesName(r, toolName, opts));
  if (rules.length === 0) return { allowed: false, reason: `no rule for tool ${toolName}` };
  for (const rule of rules) {
    if (!rule.allow || rule.allow.length === 0) {
      // A bare rule allows any args, unless the tool needs pinned fields.
      if ((REQUIRED_PINS[rule.tool] || []).length === 0) return { allowed: true };
      continue;
    }
    for (const entry of rule.allow) {
      const pins = REQUIRED_PINS[rule.tool] || [];
      if (pins.some((p) => !(p in entry))) continue;
      const ok = Object.entries(entry).every(([k, m]) => matchValue(m, namedArgs[k], k));
      if (ok) return { allowed: true };
    }
  }
  return { allowed: false, reason: `arguments not allowed for ${toolName}` };
}

/** Evaluate a policy (and every policy it was narrowed with). Default deny. */
export function evaluatePolicy(
  policy: ToolPolicy & { and?: ToolPolicy[] },
  toolName: string,
  namedArgs: { [k: string]: any },
  opts: EvaluateOptions = {}
): PolicyVerdict {
  const args = { ...(namedArgs || {}) };
  for (const r of RESERVED_ARGS) delete args[r];
  const own = evaluateRules(policy, toolName, args, opts);
  if (!own.allowed) return own;
  for (const sub of (policy as any).and || []) {
    const v = evaluatePolicy(sub, toolName, args, opts);
    if (!v.allowed) return v;
  }
  return { allowed: true };
}

/**
 * Narrow: the result allows a call only if BOTH policies allow it. Nested
 * policies can therefore never widen what an outer policy granted.
 */
export function intersectPolicies(
  a: ToolPolicy | undefined,
  b: ToolPolicy | undefined
): ToolPolicy | undefined {
  if (!a) return b;
  if (!b) return a;
  return { rules: a.rules, and: [...(((a as any).and as ToolPolicy[]) || []), b] } as ToolPolicy;
}

/** True when some rule (in every narrowed layer) names this tool. Used to filter tool lists. */
export function policyMentionsTool(
  policy: ToolPolicy & { and?: ToolPolicy[] },
  toolName: string,
  opts: EvaluateOptions = {}
): boolean {
  const own = (policy.rules || []).some((r) => ruleMatchesName(r, toolName, opts));
  return own && ((policy as any).and || []).every((p: ToolPolicy) => policyMentionsTool(p, toolName, opts));
}

// ---------------------------------------------------------------------------
// Per-call (async context) policy, used by agentCall / executeScript so a
// sub-agent or script started with a policy can only use what it allows.
// ---------------------------------------------------------------------------
const toolPolicyStorage = new AsyncLocalStorage<ToolPolicy>();

export function getActiveToolPolicy(): ToolPolicy | undefined {
  return toolPolicyStorage.getStore();
}

/** Run fn with `policy` narrowed by any policy already active. */
export function runWithToolPolicy<T>(policy: ToolPolicy | undefined, fn: () => T): T {
  if (!policy) return fn();
  const narrowed = intersectPolicies(getActiveToolPolicy(), policy);
  return toolPolicyStorage.run(narrowed!, fn);
}
