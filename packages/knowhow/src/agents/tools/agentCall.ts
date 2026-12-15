import { services, ToolsService } from "../../services";
import { ToolPolicy, ToolPolicyRule } from "../../services/toolPolicy";

/**
 * Ask another registered agent a question. Resolves with a structured
 * `{ answer, costUsd }` object (via `AgentService.callAgent`) so callers — most
 * importantly the script sandbox — can account the subagent's spend against a
 * budget. `answer` is the target agent's final response.
 */
export async function agentCall(
  agentName: string,
  userInput: string,
  plugins?: string[],
  policy?: ToolPolicy | ToolPolicyRule[]
) {
  return new Promise(async (resolve, reject) => {
    const toolService = (
      this instanceof ToolsService ? this : services().Tools
    ) as ToolsService;

    const { Events, Plugins } = toolService.getContext();

    let fullPrompt = `${userInput}`;
    if (Array.isArray(plugins) && plugins.length > 0) {
      const pluginText = await Plugins.callMany(plugins, userInput);
      fullPrompt += `\n ${pluginText}`;
    }

    Events.emit("agents:call", {
      name: agentName,
      query: fullPrompt,
      policy,
      resolve,
      reject,
    });
  });
}
