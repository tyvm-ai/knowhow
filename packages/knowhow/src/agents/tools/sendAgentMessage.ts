import { Tool } from "../../clients/types";
import { ToolCallContext } from "../../services/Tools";
import { agentTasks } from "../../services/AgentTaskService";

export interface SendAgentMessageParams {
  /** The taskId of the agent to send a message to. */
  taskId: string;
  /** The message body to deliver. */
  message: string;
  /**
   * Optional sender identifier. If omitted, resolved from the calling agent's
   * own taskId via _ctx. Included as a `[from:...]` envelope so the recipient
   * knows who to reply to.
   */
  from?: string;
  /**
   * When true, deliver as a `/poke` (interrupts the recipient's current step)
   * rather than a queued user message. Default false.
   */
  poke?: boolean;
  _ctx?: ToolCallContext;
}

/**
 * Send a message to another agent (child, peer or parent). Routing — live
 * in-memory handle, persisted input.txt, or remote task — is done by
 * AgentTaskService; the sender identity is resolved from `_ctx` when `from`
 * isn't supplied.
 */
export async function sendAgentMessage(
  params: SendAgentMessageParams
): Promise<string> {
  return agentTasks.sendMessage(params);
}

export const sendAgentMessageDefinition: Tool = {
  type: "function",
  function: {
    name: "sendAgentMessage",
    description:
      "Send a message to another running agent (a child you spawned, a peer, or your parent) by " +
      "appending it to that agent's input queue. The recipient picks it up on its next sync cycle " +
      "as a user message. This is the down/lateral communication edge (complement to replyToParent). " +
      "Set poke:true to interrupt the recipient's current step (delivered as /poke). Also works for remote " +
      "tasks (UUID returned by startAgentTask {worker}). Your sender " +
      "identity is attached automatically so the recipient can reply back to you.",
    parameters: {
      type: "object",
      positional: false,
      usesContext: true,
      properties: {
        taskId: {
          type: "string",
          description: "The taskId of the agent to send the message to.",
        },
        message: {
          type: "string",
          description: "The message to deliver to the recipient agent.",
        },
        from: {
          type: "string",
          description:
            "Optional sender id. Defaults to the calling agent's own taskId.",
        },
        poke: {
          type: "boolean",
          description:
            "When true, deliver as a /poke that interrupts the recipient's current step. Default false.",
        },
      },
      required: ["taskId", "message"],
    },
  },
};
