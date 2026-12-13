import { BaseChatModule } from "./BaseChatModule";
import { TraceAll } from "../../util/Trace";
import { CliChatService } from "../CliChatService";
import { ChatCommand, ChatMode, ChatContext } from "../types";
import { ask } from "../../utils";
import { services } from "../../services";
import { Models } from "../../types";
import {
  isModelDeprecated,
  warnIfModelDeprecated,
} from "../../clients/deprecation";

@TraceAll()
export class SystemModule extends BaseChatModule {
  name = "system";
  description = "System commands for model, provider, debug, and clear";

  getCommands(): ChatCommand[] {
    return [
      {
        name: "model",
        description: "Select AI model",
        handler: this.handleModelCommand.bind(this),
      },
      {
        name: "provider",
        description: "Select AI provider",
        handler: this.handleProviderCommand.bind(this),
      },
      {
        name: "debug",
        description: "Toggle debug mode",
        handler: this.handleDebugCommand.bind(this),
      },
      {
        name: "clear",
        description:
          "Clear chat history - AI will not remember previous messages",
        handler: this.handleClearCommand.bind(this),
      },
    ];
  }

  getModes(): ChatMode[] {
    return [];
  }

  async handleModelCommand(args: string[]): Promise<void> {
    const context = this.chatService?.getContext();

    const agent = context?.selectedAgent;
    const Clients = agent.clientService;
    const currentProvider = context?.currentProvider || "openai";
    const currentModel = context?.currentModel || "gpt-5.4-nano";

    // Hide deprecated models from the list; typing one by name still works
    // (and prints the deprecation warning below).
    const allModels = Clients.getRegisteredModels(currentProvider);
    const models = allModels.filter((m) => !isModelDeprecated(m));
    console.log(models);
    const hidden = allModels.length - models.length;
    if (hidden > 0) {
      console.log(`(${hidden} deprecated model${hidden === 1 ? "" : "s"} hidden)`);
    }

    const selectedModel = await ask(
      `\n\nCurrent Provider: ${currentProvider}\nCurrent Model: ${currentModel}\n\nWhich model would you like to use: `,
      models
    );

    if (!selectedModel) {
      return;
    }

    warnIfModelDeprecated(selectedModel);

    this.chatService?.setContext({
      currentModel: selectedModel,
      currentProvider,
    });
    console.log(
      `Model set to: ${selectedModel} for provider: ${currentProvider}`
    );

    // Update currently active agent if any
    if (context?.selectedAgent) {
      console.log(
        `Updating active agent ${context.currentAgent} model to: ${selectedModel}`
      );
      context?.selectedAgent?.updatePreferences({
        model: selectedModel,
        provider: currentProvider as any,
      });
    }
  }

  async handleProviderCommand(args: string[]): Promise<void> {
    const context = this.chatService?.getContext();

    const agent = context?.selectedAgent;
    const Clients = agent.clientService;

    const currentProvider = context?.currentProvider || "openai";
    const currentModel = context?.currentModel || "gpt-5.4-nano";

    const providers = Object.keys(Clients.clients);
    console.log(providers);

    const selectedProvider = await ask(
      `\n\nCurrent Provider: ${currentProvider}\nCurrent Model: ${currentModel}\n\nWhich provider would you like to use: `,
      providers
    );

    if (!selectedProvider) {
      return;
    }

    // Get default model for new provider
    const ChatModelDefaults = {
      openai: Models.openai.GPT_62_Sol,
      anthropic: Models.anthropic.Sonnet5_5,
      google: Models.google.Gemini_4_Neon,
      xai: Models.xai.Grok4_5,
      knowhow: "anthropic/" + Models.anthropic.Sonnet5_5,
      fireworks: Models.fireworks.KimiK3,
    };

    const newModel =
      ChatModelDefaults[selectedProvider] ||
      (await Clients.getRegisteredModels(selectedProvider))[0];

    this.chatService?.setContext({
      currentProvider: selectedProvider,
      currentModel: newModel,
    });

    console.log(
      `Provider set to: ${selectedProvider}, Model set to: ${newModel}`
    );

    // Update currently active agent if any
    if (context?.selectedAgent) {
      console.log(
        `Updating active agent ${context.currentAgent} provider to: ${selectedProvider} and model to: ${newModel}`
      );

      context?.selectedAgent?.updatePreferences({
        model: newModel,
        provider: selectedProvider as any,
      });
    }
  }

  async handleDebugCommand(args: string[]): Promise<void> {
    const context = this.chatService?.getContext();
    const newDebugMode = !context?.debugMode;

    this.chatService?.setContext({ debugMode: newDebugMode });
    console.log(`Debug mode: ${newDebugMode ? "enabled" : "disabled"}`);
  }

  async handleClearCommand(args: string[]): Promise<void> {
    (this.chatService as CliChatService)?.clearHistory();
    console.log("Chat history cleared.");
  }

  async handleInput(input: string, context: ChatContext): Promise<boolean> {
    return false; // Commands are handled separately
  }

  async cleanup(): Promise<void> {
    // No cleanup needed
  }
}
