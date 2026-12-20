/**
 * Task metadata synced to the Knowhow backend alongside thread writes:
 * effective runtime, requested runtime, provider/model and provider usage.
 *
 * Rules (see .knowhow/docs/cloud-worker-runtimes.md):
 *  - `runtime` is EFFECTIVE (what ran); a request never sets it.
 *  - `requestedRuntime` is what the user/parent asked for.
 *  - usage is cumulative; unknown values are omitted, never sent as 0.
 */
import {
  isTaskRuntime,
  TaskRuntime,
  TaskRuntimeFields,
  TaskUsage,
} from "../../KnowhowClient";
import type { AgentState } from "./types";

/** Provider ids of external-runtime adapters mapped onto a backend runtime. */
const EXTERNAL_PROVIDER_RUNTIME: Record<string, TaskRuntime> = {
  "claude-code": "claude-code",
  "claude-code-acp": "claude-code",
  codex: "codex",
};

/**
 * Effective runtime for an agent. External adapters are identified by their
 * provider id (claude-code / codex); any other agent with a runtime handle is
 * unknown (undefined); a regular in-process agent runs on "knowhow".
 */
export function resolveEffectiveRuntime(agent: unknown): TaskRuntime | undefined {
  const a = agent as any;
  const provider = typeof a?.getProvider === "function" ? String(a.getProvider() ?? "") : "";
  if (Object.prototype.hasOwnProperty.call(EXTERNAL_PROVIDER_RUNTIME, provider)) {
    return EXTERNAL_PROVIDER_RUNTIME[provider];
  }
  // external adapter on a runtime the backend doesn't know (acp, gemini...)
  if (a && "runtimeSessionId" in a) return undefined;
  // only real agents (with a provider) are proof of the built-in runtime
  return typeof a?.getProvider === "function" ? "knowhow" : undefined;
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const int = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : Math.round(n);
};

/**
 * Build the cumulative usage payload. Adapter-provided `externalUsage` wins per
 * key; otherwise token totals are taken from the agent (only when > 0, as
 * zero is indistinguishable from "not reported").
 */
export function buildTaskUsage(state: AgentState, final: boolean): TaskUsage | undefined {
  const ext = state.externalUsage ?? {};
  const t = state.tokenUsage;
  const pos = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
  const usage: TaskUsage = {
    inputTokens: int(ext.inputTokens) ?? int(pos(t?.totalInputTokens)),
    outputTokens: int(ext.outputTokens) ?? int(pos(t?.totalOutputTokens)),
    cacheReadTokens: int(ext.cacheReadTokens) ?? int(pos(t?.totalCacheReadTokens)),
    cacheWriteTokens: int(ext.cacheWriteTokens) ?? int(pos(t?.totalCacheWriteTokens)),
    reasoningTokens: int(ext.reasoningTokens),
    contextUsed: int(ext.contextUsed),
    contextSize: int(ext.contextSize),
    // provider-reported cost only for external runtimes; for the knowhow
    // runtime totalUsdCost already carries the inference cost.
    costUsd:
      num(ext.costUsd) ??
      (state.runtime && state.runtime !== "knowhow" ? num(pos(state.totalCostUsd)) : undefined),
  };
  const present = Object.entries(usage).filter(([, v]) => v !== undefined);
  if (!present.length) return undefined;
  const out: TaskUsage = Object.fromEntries(present) as TaskUsage;
  out.source = ext.source ?? "provider";
  // adapters may report "none" (nothing seen yet): the wire only knows partial|final
  out.completeness = final || ext.completeness === "final" ? "final" : "partial";
  return out;
}

export interface TaskMetadataDefaults {
  requestedRuntime?: string;
  runtime?: string;
  provider?: string;
}

/** The metadata fields to attach to a task write (invalid values are dropped). */
export function buildTaskMetadata(
  state: AgentState,
  final: boolean,
  defaults: TaskMetadataDefaults = {}
): TaskRuntimeFields {
  const runtime = state.runtime ?? defaults.runtime;
  const requestedRuntime = state.requestedRuntime ?? defaults.requestedRuntime;
  // The external adapters use the harness id internally for dispatch. Only
  // translate that id for reporting; preserve explicit provider overrides.
  const id = (state.provider || defaults.provider || "").trim().slice(0, 200);
  const provider = runtime === "codex" && id === "codex" ? "openai"
    : runtime === "claude-code" && (id === "claude-code" || id === "claude-code-acp") ? "anthropic"
    : id;
  const model = (state.model || "").trim().slice(0, 200);
  const usage = buildTaskUsage({ ...state, runtime: isTaskRuntime(runtime) ? runtime : undefined }, final);
  return {
    ...(isTaskRuntime(runtime) ? { runtime } : {}),
    ...(isTaskRuntime(requestedRuntime) ? { requestedRuntime } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(usage ? { usage } : {}),
  };
}
