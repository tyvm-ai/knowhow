import { Tool } from "../../clients/types";
import { ToolCallContext } from "../../services/Tools";
import { agentTasks } from "../../services/AgentTaskService";

export interface ListAgentsParams {
  /** Include finished/stale tasks older than an hour. Default false. */
  all?: boolean;
  /** Only agents spawned by this parent taskId. "self" = children of the calling agent. */
  parentTaskId?: string;
  /** Only the calling agent's siblings (same parent), excluding itself. */
  siblings?: boolean;
  /** Only agents with this status (running, paused, completed, failed, ...). */
  status?: string;
  /** Max rows returned (newest first). Default 50. */
  limit?: number;
  _ctx?: ToolCallContext;
}

/**
 * Discover running / recent agents (persisted + live in-memory): the data
 * `knowhow agents list --json` prints, for delegating agents. Use it to find
 * siblings (same parent) or children, then sendAgentMessage /
 * waitForAgentMessage / waitForAgentCompleted.
 */
export async function listAgents(params: ListAgentsParams = {}) {
  return agentTasks.list(params);
}

export const listAgentsDefinition: Tool = {
  type: "function",
  function: {
    name: "listAgents",
    description:
      "List running/recent agents on this machine (same data as `knowhow agents list --json`): " +
      "taskId, agentName, status, parentTaskId, costUsd, elapsed, a one-line lastMessage, and a " +
      "best-effort reportPath. Use siblings:true to find the other agents spawned by your parent " +
      "(then sendAgentMessage them, or waitForAgentMessage for their reply), parentTaskId:'self' for " +
      "your own children. Newest first; finished tasks older than an hour are hidden unless all:true.",
    parameters: {
      type: "object",
      positional: false,
      usesContext: true,
      properties: {
        all: {
          type: "boolean",
          description: "Include finished/stale tasks older than an hour. Default false.",
        },
        siblings: {
          type: "boolean",
          description: "Only agents that share your parent (excluding you).",
        },
        parentTaskId: {
          type: "string",
          description: "Only agents spawned by this parent taskId; 'self' = your children.",
        },
        status: {
          type: "string",
          description: "Only agents with this status (running, paused, completed, failed...).",
        },
        limit: {
          type: "number",
          description: "Max rows (default 50).",
        },
      },
      required: [],
    },
  },
};
