/**
 * Generic, app-agnostic extension point for automation adapters that need more than the
 * baseline safety checks (exact-name launch matching, target URL check, focus gating).
 * Voice runtime files (automationHandoff, voiceTeamTools, performanceReview) consult
 * registered policies by exact adapter name and contain no adapter-specific logic.
 */

/** Script observations, not proof of success. Implementations keep only numeric aggregates. */
export interface ProgressTracker {
  observe(entry: { t: number; data: any }): void;
  readonly value: Record<string, unknown> | undefined;
}

export interface AutomationPolicy {
  /** Stable identifier for logs/tests. */
  id: string;
  /** Exact adapter names this policy applies to. Registration never grants READY. */
  names: readonly string[];
  /**
   * Extra READY validation. Return a short problem description when the launch is
   * incompatible with this adapter, or undefined when acceptable.
   */
  validateLaunch?(launch: { name: string; params: Record<string, unknown> }, targetUrl: string): string | undefined;
  /** Launch params that are user-directed budgets rather than calibration; excluded from the reviewed-params comparison. */
  ignoredParams?: readonly string[];
  /** Creates a per-run tracker fed from runner onLog entries. */
  createProgress?(): ProgressTracker;
  /** Refines the outcome of a script-stopped run from its final log data and observed progress. */
  classifyOutcome?(finalData: any, progress: ProgressTracker | undefined): string | undefined;
  /** Extra numeric/string telemetry from runner log data (final stop entry is `end`). */
  telemetryExtras?(logData: any[], end: any): Record<string, unknown>;
  /** Extra guidance appended to performance-review prompts for this adapter. */
  reviewHint?: string;
}

const registry = new Map<string, AutomationPolicy>();

/** Registers (or replaces, by id) a policy. */
export function registerAutomationPolicy(policy: AutomationPolicy): void {
  for (const [name, existing] of registry) if (existing.id === policy.id) registry.delete(name);
  for (const name of policy.names) registry.set(name, policy);
}

export function unregisterAutomationPolicy(id: string): void {
  for (const [name, existing] of registry) if (existing.id === id) registry.delete(name);
}

/** Exact-name lookup. Explicit `policies` (when given) take precedence over the registry. */
export function findAutomationPolicy(name: unknown, policies?: readonly AutomationPolicy[]): AutomationPolicy | undefined {
  if (typeof name !== 'string') return undefined;
  if (policies) return policies.find(p => p.names.includes(name));
  return registry.get(name);
}
