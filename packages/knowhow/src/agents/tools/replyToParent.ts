import { Tool } from "../../clients/types";
import { ToolCallContext } from "../../services/Tools";
import { agentTasks } from "../../services/AgentTaskService";

/**
 * Send a message back to the parent agent that spawned this task. The parent is
 * discovered from `_ctx` (threaded in by ToolsService.callTool as the LAST
 * positional argument) and the message is routed by AgentTaskService (live
 * in-memory parent, persisted input.txt, or remote).
 */
export async function replyToParent(
  message: string,
  _ctx?: ToolCallContext
): Promise<string> {
  return agentTasks.replyToParent(message, _ctx);
}

export const replyToParentDefinition: Tool = {
  type: "function",
  function: {
    name: "replyToParent",
    description:
      "Send a message back to the parent agent that spawned this task. Use this " +
      "to report progress, ask a question, or alert the parent to something. The " +
      "message is delivered to the parent's input queue and picked up on its next " +
      "sync cycle. Works across machines too (parent on another machine / remote parent). " +
      "Only works when this agent was spawned by another agent (i.e. it has a parent taskId).",
    parameters: {
      type: "object",
      positional: true,
      usesContext: true,
      properties: {
        message: {
          type: "string",
          description: "The message to send back to the parent agent",
        },
      },
      required: ["message"],
    },
  },
};
