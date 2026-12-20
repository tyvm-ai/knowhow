/**
 * Runtime dispatch policy for `startAgentTask --runtime`, `knowhow agent --runtime`
 * and the remote-worker launch path.
 *
 * An explicit runtime selection (`knowhow | claude-code | codex`) is an
 * AUTHORIZATION decision, not just a syntax check: it picks a trusted,
 * hard-coded adapter (never project-supplied command/args/env/extraArgs), is
 * validated before anything is spawned or forwarded, and fails closed with a
 * structured error instead of falling back to another agent (e.g. Patcher).
 *
 * See .knowhow/docs/cloud-worker-runtimes.md ("Launch contract and code changes").
 */
import type { Assistant } from "../../types";
import { createExternalAgent, getExternalRuntime } from "./index";

export const RUNTIME_IDS = ["knowhow", "claude-code", "codex"] as const;
export type CliRuntime = (typeof RUNTIME_IDS)[number];
export type ExternalCliRuntime = Exclude<CliRuntime, "knowhow">;

/** Own-keys table: lookups never reach Object.prototype (`__proto__`, `constructor`...). */
const RUNTIME_LABELS: Readonly<Record<CliRuntime, string>> = Object.freeze({
  knowhow: "Knowhow",
  "claude-code": "Claude Code",
  codex: "Codex",
});

const EXTERNAL_AGENT_NAMES: Readonly<Record<ExternalCliRuntime, string>> = Object.freeze({
  "claude-code": "ClaudeCode",
  codex: "Codex",
});

export type RuntimeDispatchErrorCode =
  | "invalid_runtime"
  | "runtime_conflict"
  | "runtime_unavailable"
  | "runtime_unsupported_option"
  | "runtime_pinned"
  | "runtime_worker_unsupported"
  | "runtime_mismatch";

/** Structured, user-visible failure. `remediation` says what to do about it. */
export class RuntimeDispatchError extends Error {
  readonly code: RuntimeDispatchErrorCode;
  readonly remediation?: string;
  constructor(code: RuntimeDispatchErrorCode, message: string, remediation?: string) {
    super(remediation ? `${message} ${remediation}` : message);
    this.name = "RuntimeDispatchError";
    this.code = code;
    this.remediation = remediation;
  }
}

export function isCliRuntime(value: unknown): value is CliRuntime {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(RUNTIME_LABELS, value)
  );
}

export function isExternalRuntime(value: unknown): value is ExternalCliRuntime {
  return isCliRuntime(value) && value !== "knowhow";
}

export function runtimeLabel(runtime: CliRuntime): string {
  return RUNTIME_LABELS[runtime];
}

/**
 * Validate a user/model supplied runtime. `undefined`/`null` = not selected.
 * Anything else that is not exactly one of RUNTIME_IDS (case-sensitive, no
 * trimming, no near-misses) is rejected.
 */
export function validateRuntimeArg(value: unknown, label = "runtime"): CliRuntime | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isCliRuntime(value)) {
    const shown = typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : typeof value;
    throw new RuntimeDispatchError(
      "invalid_runtime",
      `Invalid ${label} ${shown}.`,
      `Expected one of: ${RUNTIME_IDS.join(", ")}.`
    );
  }
  return value;
}

export interface RuntimeRequest {
  runtime?: unknown;
  agentName?: string;
  provider?: string;
  model?: string;
  maxSpendLimit?: number;
  /** resume / fork launches take their runtime from the saved task, never from the caller */
  history?: boolean;
  /** Not supported in this prototype (no accounts). */
  runtimeAccountId?: unknown;
}

/**
 * Static request checks that need no loaded modules. Safe to run in the
 * launching process (before spawn / before forwarding to a worker).
 */
export function validateRuntimeRequest(req: RuntimeRequest): CliRuntime | undefined {
  if (req.runtimeAccountId !== undefined && req.runtimeAccountId !== null) {
    throw new RuntimeDispatchError(
      "runtime_unsupported_option",
      "runtimeAccountId is not supported by this CLI build.",
      "Remove it; accounts are not available yet and the runtime's own local login is used."
    );
  }
  const runtime = validateRuntimeArg(req.runtime);
  if (!runtime) return undefined;
  if (req.history) {
    throw new RuntimeDispatchError(
      "runtime_pinned",
      "A runtime cannot be selected when resuming or forking a task.",
      "The saved task's runtime is reused; start a new linked task to use a different runtime."
    );
  }
  if (isExternalRuntime(runtime)) {
    if (req.agentName) {
      throw new RuntimeDispatchError(
        "runtime_conflict",
        `agentName "${req.agentName}" cannot be combined with runtime "${runtime}".`,
        "Omit agentName: the external runtime is the agent. (Use runtime \"knowhow\" to run a named Knowhow agent.)"
      );
    }
    if (req.provider) {
      throw new RuntimeDispatchError(
        "runtime_unsupported_option",
        `provider "${req.provider}" is not valid with runtime "${runtime}" (the provider is fixed by the runtime).`,
        "Omit provider; pass a runtime-native model name via model if needed."
      );
    }
    if (req.maxSpendLimit !== undefined && req.maxSpendLimit !== null) {
      throw new RuntimeDispatchError(
        "runtime_unsupported_option",
        `maxSpendLimit is not enforced for runtime "${runtime}" (usage is provider-reported, not metered).`,
        "Omit maxSpendLimit and use maxTimeLimit to bound the run."
      );
    }
  }
  return runtime;
}

/** Trusted per-run descriptor. Contains only identity, never process config. */
export interface RuntimeDescriptor {
  runtime: CliRuntime;
  /** "knowhow" = the normal in-process loop; "external" = a hard-coded CLI adapter */
  kind: "knowhow" | "external";
  /** Agent name for external runtimes (fixed); undefined for knowhow (caller's agent is used). */
  agentName?: string;
  model?: string;
  label: string;
}

export function resolveRuntimeDescriptor(req: RuntimeRequest): RuntimeDescriptor {
  const runtime = validateRuntimeRequest({ ...req, history: false });
  if (!runtime) {
    throw new RuntimeDispatchError("invalid_runtime", "No runtime selected.");
  }
  if (isExternalRuntime(runtime)) {
    return {
      runtime,
      kind: "external",
      agentName: EXTERNAL_AGENT_NAMES[runtime],
      model: req.model,
      label: RUNTIME_LABELS[runtime],
    };
  }
  return { runtime, kind: "knowhow", model: req.model, label: RUNTIME_LABELS[runtime] };
}

/**
 * Build a FRESH external-runtime agent from a descriptor, after modules have
 * loaded. Uses the adapter's safe start (no project command/env/extraArgs, no
 * bypassPermissions, approvals rejected). Fails closed when the adapter is not
 * registered; never falls back to another agent.
 */
export function createRuntimeAgent(
  descriptor: RuntimeDescriptor,
  opts: { cwd?: string } = {}
): any {
  if (descriptor.kind !== "external") {
    throw new RuntimeDispatchError(
      "invalid_runtime",
      `Runtime "${descriptor.runtime}" does not use an external adapter.`
    );
  }
  const runtime = descriptor.runtime;
  if (!getExternalRuntime(runtime)) {
    const hint =
      runtime === "codex"
        ? "Runtime \"codex\" is provided by @tyvm/knowhow-module-acp: run `knowhow modules install @tyvm/knowhow-module-acp` and add it to \"modules\" in knowhow.json on this machine."
        : `Runtime "${runtime}" is not registered on this machine.`;
    throw new RuntimeDispatchError(
      "runtime_unavailable",
      `Runtime "${runtime}" is not available.`,
      hint
    );
  }
  const assistant = {
    name: descriptor.agentName ?? descriptor.label,
    description: `${descriptor.label} runtime`,
    instructions: "",
    model: descriptor.model,
    runtime,
  } as Assistant;
  let agent: any;
  try {
    agent = createExternalAgent(assistant, { safe: true, cwd: opts.cwd ?? process.cwd() });
  } catch (e: any) {
    throw new RuntimeDispatchError(
      "runtime_unavailable",
      `Could not start runtime "${runtime}": ${e?.message ?? e}`,
      "Check the runtime CLI is installed and logged in on this machine."
    );
  }
  if (!agent) {
    throw new RuntimeDispatchError("runtime_unavailable", `Runtime "${runtime}" produced no agent.`);
  }
  return agent;
}

/**
 * Check the agent that actually exists is on the requested runtime. Callers
 * pass the effective runtime derived from the instance (not from the request).
 */
export function assertEffectiveRuntime(
  requested: CliRuntime,
  effective: string | undefined
): void {
  if (effective !== requested) {
    throw new RuntimeDispatchError(
      "runtime_mismatch",
      `Requested runtime "${requested}" but the agent resolved to "${effective ?? "unknown"}".`,
      "Refusing to run on a different runtime; check the agent configuration."
    );
  }
}

/**
 * Reconcile a saved (pinned) runtime with the arguments of a resume/fork.
 * Returns the pin (undefined for tasks that never made an explicit selection).
 */
export function resolvePinnedRuntime(
  saved: { runtime?: unknown; requestedRuntime?: unknown },
  requested?: unknown
): CliRuntime | undefined {
  const asked = validateRuntimeArg(requested);
  // untrusted metadata: anything that is not a known id is ignored
  const pinned = isCliRuntime(saved.requestedRuntime) ? saved.requestedRuntime : undefined;
  const effective = isCliRuntime(saved.runtime) ? saved.runtime : undefined;
  if (asked && pinned && asked !== pinned) {
    throw new RuntimeDispatchError(
      "runtime_pinned",
      `This task is pinned to runtime "${pinned}"; "${asked}" was requested.`,
      "Start a new linked task to use a different runtime."
    );
  }
  if (asked && !pinned && effective && asked !== effective) {
    throw new RuntimeDispatchError(
      "runtime_pinned",
      `This task ran on runtime "${effective}"; "${asked}" was requested.`,
      "Start a new linked task to use a different runtime."
    );
  }
  if (pinned && effective && pinned !== effective) {
    throw new RuntimeDispatchError(
      "runtime_mismatch",
      `This task requested runtime "${pinned}" but ran on "${effective}".`,
      "Refusing to resume it on a different runtime; start a new linked task."
    );
  }
  // A task that ran on an external runtime stays there even if the explicit
  // request was never recorded (older metadata).
  return pinned ?? asked ?? (isExternalRuntime(effective) ? effective : undefined);
}

/**
 * A task pre-linked to a backend row (remote worker launch: --task-id <uuid>
 * --sync-remote) shows "running" until its agent reports. When the spawned
 * process fails before the agent/session exists (runtime resolution, missing
 * ACP module, conflict...), mark the row terminal-failed so it is not stuck.
 * Best-effort; never throws. Returns true when a row was targeted.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function markPrelinkedTaskFailed(
  link: { remoteTaskId?: string; taskId?: string; syncRemote?: boolean },
  error: unknown
): Promise<boolean> {
  const candidate =
    link.remoteTaskId ?? (link.syncRemote && link.taskId ? link.taskId : undefined);
  const id = candidate?.replace(/^remote:/i, "");
  if (!id || !UUID_RE.test(id)) return false;
  const e: any = error;
  if (e && typeof e === "object" && e.remoteTaskMarkedFailed) return true;
  const message =
    e instanceof RuntimeDispatchError
      ? `${e.code}: ${e.message}${e.remediation ? ` ${e.remediation}` : ""}`
      : String(e?.message ?? e);
  try {
    const { markRemoteTaskFailed } = await import("../../services/RemoteTaskLink");
    await markRemoteTaskFailed(id, message);
    if (e && typeof e === "object") e.remoteTaskMarkedFailed = true;
    return true;
  } catch {
    return false;
  }
}
