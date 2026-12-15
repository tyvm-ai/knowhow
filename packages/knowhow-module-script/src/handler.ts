import { ToolsService } from "@tyvm/knowhow/ts_build/src/services/Tools";
import { resolveToolsService } from "./toolsServiceGuard";
import { ScriptExecutor } from "./ScriptExecutor";
import {
  assertValidPolicy,
  getActiveToolPolicy,
  intersectPolicies,
  toToolPolicy,
  ToolPolicy,
  ToolPolicyRule,
} from "@tyvm/knowhow/ts_build/src/services/toolPolicy";

export async function executeScript(
  this: ToolsService | void,
  {
    script,
    args,
    maxToolCalls,
    maxTokens,
    maxExecutionTimeMs,
    maxCostUsd,
    maxSleepMs,
    allowNetworkAccess,
    policy,
  }: {
    script: string;
    args?: Record<string, unknown>;
    maxToolCalls?: number;
    maxTokens?: number;
    maxExecutionTimeMs?: number;
    maxCostUsd?: number;
    maxSleepMs?: number;
    allowNetworkAccess?: boolean;
    /** Optional tool policy for the script (can only narrow the caller's). */
    policy?: ToolPolicy | ToolPolicyRule[] | string;
  }
) {
  try {
    // Get context from bound ToolsService
    const toolService = resolveToolsService(this);
    const toolContext = toolService.getContext();
    const { Clients, Tools } = toolContext;

    if (!Clients) {
      throw new Error("Clients not available in tool context");
    }

    // Optional argument-aware tool policy. Narrowed with any policy already
    // active for this call (e.g. a sub-agent started via agentCall with a
    // policy), so a script can never widen what its caller may do.
    const requested = policy ? assertValidPolicy(toToolPolicy(policy)) : undefined;
    const toolPolicy = intersectPolicies(getActiveToolPolicy(), requested);

    // Create script executor with access to tools and clients
    const executor = new ScriptExecutor(Tools, Clients);

    // Execute the script
    const result = await executor.execute({
      script,
      args,
      quotas: {
        maxToolCalls,
        maxTokens,
        maxExecutionTimeMs,
        maxCostUsd,
        maxSleepMs,
        maxMemoryMb: 100,
      },
      policy: {
        allowNetworkAccess: allowNetworkAccess ?? false,
        ...(toolPolicy ? { toolPolicy } : {}),
      },
    });

    // If there were policy violations, include them in the response
    const violations = result.trace.events
      .filter((e) => e.type.includes("violation") || e.type.includes("error"))
      .map((e) => e.data);

    return {
      success: result.success,
      result: result.result,
      error: result.error,
      artifacts: result.artifacts.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type,
        contentLength: a.content.length,
        createdAt: a.createdAt,
      })),
      consoleOutput: result.consoleOutput,
      metrics: result.trace.metrics,
      violations,
      executionTimeMs: result.trace.endTime - result.trace.startTime,
      quotaUsage: {
        toolCalls: result.trace.metrics.toolCallCount,
        tokens: result.trace.metrics.tokenUsage.total,
        costUsd: result.trace.metrics.costUsd,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      result: null,
      artifacts: [],
      consoleOutput: [],
      metrics: null,
      violations: [],
      executionTimeMs: 0,
      quotaUsage: {
        toolCalls: 0,
        tokens: 0,
        costUsd: 0,
      },
    };
  }
}
