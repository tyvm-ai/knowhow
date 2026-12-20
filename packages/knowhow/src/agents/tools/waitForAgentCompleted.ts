import { Tool } from "../../clients/types";
import { ToolCallContext } from "../../services/Tools";
import { agentTasks, lastAssistantText } from "../../services/AgentTaskService";
import type {
  AgentTaskResult as AgentTaskResultType,
  WaitReason as WaitReasonType,
} from "../../services/AgentTaskService";

// Re-exported for existing importers (RemoteWorkers, tests).
export { lastAssistantText };
export type WaitReason = WaitReasonType;
export type AgentTaskResult = AgentTaskResultType;

export interface WaitForAgentCompletedParams {
  /** The taskId of the agent to wait for. */
  taskId?: string;
  /**
   * Wait for the FIRST of several local children to finish. Combined with
   * `taskId` when both are given.
   */
  taskIds?: string[];
  /**
   * Return early (interrupted: true, reason "pending_message") as soon as the
   * calling agent has an unhandled incoming message. Default true.
   */
  interruptOnMessages?: boolean;
  /**
   * Return early (reason "child_status") when a child is/enters
   * waiting/paused/needs-approval. Default true.
   */
  interruptOnChildStatus?: boolean;
  /** Max time to wait in milliseconds before returning timedOut. Default 30 min. */
  timeoutMs?: number;
  /** How often to poll status in milliseconds. Default 2000ms. */
  pollIntervalMs?: number;
  /** Force polling a remote (backend-synced) task by UUID. */
  remote?: boolean;
  /**
   * How long to wait for a just-spawned task's directory to appear before reporting it
   * missing. Default 20000ms; pass 0 to fail immediately.
   */
  dirGraceMs?: number;
  _ctx?: ToolCallContext;
}

/**
 * Block until a spawned agent task reaches a terminal status, then return a
 * structured JSON result: { status, costUsd, finalAnswer, artifacts, reason }.
 * Routing (live in-memory / persisted / remote) lives in AgentTaskService.
 */
export async function waitForAgentCompleted(
  params: WaitForAgentCompletedParams
): Promise<string> {
  return agentTasks.waitForCompleted(params);
}

export const waitForAgentCompletedDefinition: Tool = {
  type: "function",
  function: {
    name: "waitForAgentCompleted",
    description:
      "Block until a spawned agent task (started via startAgentTask or runGenerate) reaches a " +
      "terminal status (completed/failed/killed), then return a structured JSON result with " +
      "{ status, reason, costUsd, finalAnswer, artifacts, elapsedMs }. This is the native way to 'join' a " +
      "subagent — prefer it over shell polling loops with sleep. Returns immediately if the task is " +
      "already finished, and gives up with timedOut:true after timeoutMs. Also works for remote tasks " +
      "started with startAgentTask {worker} (polls the backend by UUID). " +
      "INTERRUPTIBLE: the wait returns early with { interrupted: true, reason, status } when (a) you " +
      "receive a message — a child's replyToParent / sendAgentMessage, a user message, a /poke or a " +
      "remote message (reason 'pending_message'; the message is NOT consumed, you will see it on your " +
      "next turn), (b) a child enters waiting/paused/needs-approval (reason 'child_status'), or (c) the " +
      "user interrupts the call (reason 'user_interrupt'). When the result has interrupted:true the child " +
      "is NOT finished: handle the message / child, then CALL waitForAgentCompleted AGAIN if you still " +
      "need the child's result. Pass taskIds to wait for the FIRST of several local children to finish " +
      "(result.taskId is the one that completed, reason 'completed'). Set interruptOnMessages:false to " +
      "wait uninterrupted by messages.",
    parameters: {
      type: "object",
      positional: false,
      usesContext: true,
      properties: {
        taskId: {
          type: "string",
          description:
            "The taskId of the agent task to wait for (as returned/used by startAgentTask).",
        },
        taskIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Wait for the FIRST of several local child tasks to complete. Can be used instead of, or together with, taskId. Local tasks only.",
        },
        timeoutMs: {
          type: "number",
          description:
            "Maximum time to wait in milliseconds before returning with timedOut:true. Default: 1800000 (30 min).",
        },
        pollIntervalMs: {
          type: "number",
          description:
            "How often to poll the task status in milliseconds. Default: 2000.",
        },
        dirGraceMs: {
          type: "number",
          description:
            "How long to wait for a just-spawned task's directory to appear before reporting it missing. Default: 20000; 0 fails immediately.",
        },
        remote: {
          type: "boolean",
          description:
            "Force polling a remote (backend-synced) task by UUID, e.g. one started with startAgentTask {worker}. Auto-detected for UUID task ids with no local task dir.",
        },
        interruptOnMessages: {
          type: "boolean",
          description:
            "Return early (interrupted:true, reason 'pending_message') when you have an incoming message pending. Default: true.",
        },
        interruptOnChildStatus: {
          type: "boolean",
          description:
            "Return early (interrupted:true, reason 'child_status') when a child is waiting/paused/needs approval. Default: true.",
        },
      },
      required: [],
    },
  },
};
