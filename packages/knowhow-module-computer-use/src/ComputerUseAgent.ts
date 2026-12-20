import { BaseAgent, AgentContext } from "@tyvm/knowhow/ts_build/src/agents/base/base";
import type { Message } from "@tyvm/knowhow/ts_build/src/clients/types";
import { COMPUTER_USE_PROMPT } from "./prompt";

/** Dedicated, low-latency agent registered for voice and direct computer control. */
export class ComputerUseAgent extends BaseAgent {
  name = "ComputerUseAgent";
  description = "A concise, low-latency agent that can see and control the computer";

  constructor(
    context: AgentContext,
    model = "gpt-6-luna",
    provider: any = "openai"
  ) {
    super(context);
    this.setModelPreferences([{ model, provider }]);
    // Pre-enable computer-use (including overlay) and execCommand tools at startup
    // so the agent can act immediately without wasting turns on listAvailableTools/enableTools.
    const lazyTools = this.tools as any;
    if (typeof lazyTools?.enableTools === "function") {
      lazyTools.enableTools(["computerUse*", "execCommand"]);
    }
  }

  async getInitialMessages(userInput: string): Promise<Message[]> {
    const instructions = COMPUTER_USE_PROMPT.replace(/\nTask:\n\{text\}\s*$/, "");
    const operator = this.tools.getTool("voiceEngineer");
    return [
      {
        role: "system",
        content: operator ? [
          ...instructions.split("\n").filter(line => !/execCommand|browser MCP|computerUseListAutomations|sdk\./.test(line)),
          "You are the voice desktop operator. For every requested task ask: can the goal or any step be automated, or would existing automation help? If so, involve voiceEngineer immediately to find and review saved automations first, unless already preparing or ready for this goal.",
          "Make safe manual progress in parallel. Use an applicable READY handoff with current user consent instead of continuing manually. Leave script changes and dry runs to the engineer. Never use a shell or terminal.",
        ].join("\n") :
          `${instructions}\n\nYou are being controlled conversationally by voice. ` +
          "Keep spoken responses concise and act promptly. Your computerUse* tools (including " +
          "screen/displays, mouse/keyboard, accessibility, and the persistent multi-monitor " +
          "HTML/WebGL overlay tools) and execCommand are already enabled — call them directly " +
          "without calling listAvailableTools/enableTools first. Use execCommand for shell/OS " +
          "queries (like date/time) rather than driving a terminal window through the GUI.",
      },
      { role: "user", content: userInput },
    ];
  }
}
