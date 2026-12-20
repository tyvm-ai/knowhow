/**
 * CLI Chat Service - Core service that manages chat context, commands, and modes
 */

import {
  ChatService,
  ChatContext,
  CommandResult,
  ChatCommand,
  ChatMode,
  InputMethod,
} from "./types";
import { ChatHistory, FormatChatInputOptions, RecordedChatInteraction } from "./types";
import {
  ChatHistoryIndex,
  ChatHistoryOptions,
  DEFAULT_CHAT_HISTORY_OPTIONS,
  buildChatHistoryContext,
  remoteApiUrlForMetadata,
  remoteTaskIdForMetadata,
} from "../services/ChatHistoryIndex";
import { getConfig } from "../config";
import { getDefaultRedactor } from "../services/secrets/Redactor";
import { getActiveRemoteSync } from "../remotes";
import { ask, setOnNewHistoryEntry } from "../utils/index";
import { ChatModule } from "./types";
import { ChatInteraction } from "../types";
import { recordAudio, voiceToText } from "../microphone";
import editor from "@inquirer/editor";
import fs from "fs";
import path from "path";
import { services } from "../services";
import { logger } from "../logger";
import { workerPromptPrefix } from "./modules/WorkerModule";
import { ModuleExtension } from "../services/ExtensionsService";

export interface ChatExtension extends ModuleExtension {
  type: "chat";
  commands: ChatCommand[];
}

export class CliChatService implements ChatService {
  private context: ChatContext;
  private commands: ChatCommand[] = [];
  private modes: ChatMode[] = [];
  private chatHistory: ChatInteraction[] = [];
  private modules: ChatModule[] = [];
  private inputHistory: string[] = [];
  private readonly historyFile = ".knowhow/chats/history.json";
  private historyIndex?: Promise<ChatHistoryIndex>;

  constructor(plugins: string[] = []) {
    this.context = {
      debugMode: false,
      agentMode: false,
      currentAgent: "Developer",
      searchMode: false,
      voiceMode: false,
      multilineMode: false,
      currentModel: "gpt-5.4-nano",
      currentProvider: "openai",
      chatHistory: this.chatHistory,
      plugins,
    };
    this.registerCommand({
      name: "reload",
      description: "Reload configuration, tools, MCP connections, and modules",
      handler: async () => {
        try {
          console.log("Reloading configuration...");
          const result = await services().RuntimeReload.reload();
          console.log(
            `✓ Reloaded ${result.tools} tools, ${result.mcps} MCP servers, and ${result.modules} modules`
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`⚠ Reload failed: ${message}`);
        }
      },
    });
    this.refreshExtensions();
    this.loadInputHistory();

    // Set up callback to add entries to inputHistory immediately when user presses Enter
    // This ensures the next ask() call has the updated history for navigation
    setOnNewHistoryEntry((entry: string) => {
      this.addToInputHistory(entry);
    });
  }

  getModuleByName(name: string) {
    return this.modules.find((module) => module.name === "agent");
  }

  /**
   * Load input history from disk for scrollback functionality
   */
  private loadInputHistory(): void {
    try {
      if (fs.existsSync(this.historyFile)) {
        const historyData = fs.readFileSync(this.historyFile, "utf8");
        const parsedHistory: ChatHistory = JSON.parse(historyData);
        this.inputHistory = parsedHistory.inputs || [];
      }
    } catch (error) {
      console.error("Error loading input history:", error);
      this.inputHistory = [];
    }
  }

  /**
   * Save input history to disk
   */
  private saveInputHistory(): void {
    try {
      // Ensure directory exists
      const dir = path.dirname(this.historyFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const inputHistory: ChatHistory = {
        inputs: this.inputHistory,
      };

      fs.writeFileSync(
        this.historyFile,
        JSON.stringify(getDefaultRedactor().redactDeep(inputHistory).value, null, 2)
      );
    } catch (error) {
      console.error("Error saving input history:", error);
    }
  }

  /**
   * Add input to history and persist it
   */
  private addToInputHistory(input: string): void {
    // Don't save commands or empty inputs
    if (!input.startsWith("/") && input.trim() !== "") {
      this.inputHistory.push(input);

      // Keep history size manageable (last 1000 inputs)
      if (this.inputHistory.length > 1000) {
        this.inputHistory = this.inputHistory.slice(-1000);
      }

      this.saveInputHistory();
    }
  }

  getContext(): ChatContext {
    return this.context;
  }

  getTools() {
    return this.context.selectedAgent?.tools;
  }

  setContext(context: Partial<ChatContext>): void {
    this.context = { ...this.context, ...context };
    // Keep chatHistory reference synchronized
    if (this.context.chatHistory !== this.chatHistory) {
      this.context.chatHistory = this.chatHistory;
    }
  }

  setInputMethod(method: InputMethod): void {
    this.context.inputMethod = method;
  }

  resetInputMethod(): void {
    delete this.context.inputMethod;
  }

  registerCommand(command: ChatCommand): void {
    const existing = this.commands.findIndex((item) => item.name === command.name);
    if (existing >= 0) {
      this.commands[existing] = command;
    } else {
      this.commands.push(command);
    }
  }

  registerMode(mode: ChatMode): void {
    this.modes.push(mode);
  }

  registerModule(module: ChatModule): void {
    this.modules.push(module);
  }

  getCommands(): ChatCommand[] {
    this.refreshExtensions();
    return this.commands;
  }

  /** Re-read the registry so services created before module setup still work. */
  refreshExtensions(): void {
    for (const extension of services().Extensions.list<ChatExtension>("chat")) {
      for (const command of extension.commands ?? []) this.registerCommand(command);
    }
  }

  /**
   * Get commands available in the current mode
   */
  getCommandsForMode(mode: string): ChatCommand[] {
    return this.commands.filter(
      (cmd) => !cmd.modes || cmd.modes.length === 0 || cmd.modes.includes(mode)
    );
  }

  getCommandsForActiveModes(): ChatCommand[] {
    this.refreshExtensions();
    const activeModes = this.modes
      .filter((mode) => mode.active)
      .map((mode) => mode.name);
    return this.commands.filter(
      (cmd) =>
        !cmd.modes ||
        cmd.modes.length === 0 ||
        cmd.modes.some((mode) => activeModes.includes(mode))
    );
  }

  setMode(mode: string): void {
    this.modes.forEach((m) => {
      if (m.name !== "default" && m.name !== mode) {
        m.active = false;
      } else if (m.name === mode) {
        m.active = true;
      }
    });
  }

  getModes(): ChatMode[] {
    return this.modes;
  }

  getMode(name: string): ChatMode | undefined {
    return this.modes.find((mode) => mode.name === name);
  }

  async processInput(input: string): Promise<boolean> {
    // Note: Input is added to history via setOnNewHistoryEntry callback when user presses Enter
    // Note: this actually sends all commands to modules if not handled by a command

    // Check if input is a command
    if (input.startsWith("/")) {
      const [commandName, ...args] = input.slice(1).split(" ");
      const availableCommands = this.getCommandsForActiveModes();
      const command = availableCommands.find((cmd) => cmd.name === commandName);

      if (command) {
        const result = await command.handler(args, this);

        // If handler returns a CommandResult and it's not handled, pass to modules
        if (result && typeof result === "object" && "handled" in result) {
          if (result.handled) {
            return true;
          }
          // Not handled, use contents if provided or original input
          input = result.contents || input;
        } else {
          // Old-style void handler, consider it handled
          return true;
        }
      } else {
        // Input starts with "/" but no matching command found - warn the user
        const availableCommands = this.getCommandsForActiveModes();
        // If the input looks like a filepath (contains path separators or file extensions),
        // don't treat it as a failed command - let it fall through to modules
        const looksLikeFilepath =
          commandName.includes("/") ||
          commandName.includes(".") ||
          commandName.includes("\\");
        if (!looksLikeFilepath) {
          console.log(
            `Unknown command "/${commandName}". Available commands: ${availableCommands
              .map((cmd) => `/${cmd.name}`)
              .join(", ")}`
          );
          return true;
        }
      }
    }

    // If not a command, try delegating to modules
    for (const module of this.modules) {
      try {
        const handled = await module.handleInput(input, this.context);
        if (handled) {
          return true;
        }
      } catch (error) {
        console.error(`Error in module ${module.name}:`, error);
      }
    }

    return false;
  }

  enableMode(name: string): void {
    const mode = this.modes.find((m) => m.name === name);
    if (mode) {
      mode.active = true;
    }
  }

  disableMode(name: string): void {
    const mode = this.modes.find((m) => m.name === name);
    if (mode) {
      mode.active = false;
    }
  }

  async getInput(
    prompt: string = "> ",
    options: string[] = [],
    inputPanel: boolean | any[] = false,
    initialValue?: string
  ): Promise<string> {
    if (this.context.inputMethod) {
      return await this.context.inputMethod.getInput(prompt, initialValue);
    }

    let value = "";
    if (this.context.voiceMode) {
      value = await voiceToText();
    } else if (this.context.multilineMode) {
      const renderer = this.context.renderer;
      if (renderer) renderer.pause();
      logger.silence();
      try {
        value = await editor({ message: prompt });
      } finally {
        if (renderer) renderer.resume();
        logger.unsilence();
      }
      this.context.multilineMode = false; // Disable after use like original
    } else {
      // Use saved input history for scrollback (InputQueueManager handles reverse access)
      const history = this.inputHistory.slice();
      if (inputPanel === true && process.stdout.isTTY) {
        const width = Math.max(24, process.stdout.columns || 80);
        const separator = `\x1b[2m${"─".repeat(width)}\x1b[0m`;
        value = await ask(
          `${separator}\n\x1b[36m❯\x1b[0m `,
          options,
          history,
          () => this.getStatusBar(width)
        );
      } else {
        value = await ask(prompt, options, history, undefined, initialValue);
      }
    }

    return value.trim();
  }

  private getStatusBar(width: number): string {
    const agent = this.context.selectedAgent;
    const usage = agent?.getTokenUsage?.();
    const tokens = usage
      ? usage.totalInputTokens + usage.totalOutputTokens +
        usage.totalCacheReadTokens + usage.totalCacheWriteTokens
      : 0;
    const compactNumber = (value: number): string =>
      value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}m` :
      value >= 1_000 ? `${(value / 1_000).toFixed(1)}k` : String(value);
    const agentName = agent?.name || this.context.currentAgent || "chat";
    const provider = agent?.getProvider?.() || this.context.currentProvider || "default";
    const model = agent?.getModel?.() || this.context.currentModel || "default";
    const reasoning = agent?.getReasoningEffort?.() || "default";
    const cost = agent?.getTotalCostUsd?.() || 0;
    const reasoningStatus = reasoning === "default" ? "" : `  ·  reasoning ${reasoning}`;
    const status = ` ${agentName}  ·  ${provider}/${model}${reasoningStatus}  ·  $${cost.toFixed(4)}  ·  ${compactNumber(tokens)} tokens`;
    const clipped = status.length > width ? `${status.slice(0, Math.max(1, width - 1))}…` : status;
    return `\x1b[2m${clipped.padEnd(width)}\x1b[0m`;
  }

  clearHistory(): void {
    this.chatHistory = [];
    this.context.chatHistory = this.chatHistory;
  }

  getChatHistory(): ChatInteraction[] {
    return this.chatHistory;
  }

  /**
   * Get input history for external access
   */
  getInputHistory(): string[] {
    return [...this.inputHistory];
  }

  /**
   * Clear input history
   */
  clearInputHistory(): void {
    this.inputHistory = [];
    this.saveInputHistory();
  }

  async formatChatInput(
    input: string,
    plugins: string[] = [],
    chatHistory: ChatInteraction[] = [],
    options: FormatChatInputOptions = {}
  ) {
    const { Plugins } = services();
    const [pluginText, historyMessage] = await Promise.all([
      Plugins.callMany(plugins, input),
      options.persistentHistory
        ? this.formatPersistentHistory(input, chatHistory)
        : Promise.resolve(this.formatLegacyHistory(chatHistory)),
    ]);
    const fullPrompt = `
    ${historyMessage} \n
    <PluginContext> ${pluginText} </PluginContext>
    <CurrentTask>${input}</CurrentTask>
  `;
    return fullPrompt;
  }

  private formatLegacyHistory(chatHistory: ChatInteraction[]): string {
    return `<PreviousChats>
  This information is provided as historical context and is likely not related to the current task:
  ${JSON.stringify(chatHistory)}
    </PreviousChats>`;
  }

  async getHistoryOptions(): Promise<ChatHistoryOptions> {
    try {
      const config = await getConfig();
      return { ...DEFAULT_CHAT_HISTORY_OPTIONS, ...(config.chat?.history || {}) };
    } catch {
      return { ...DEFAULT_CHAT_HISTORY_OPTIONS };
    }
  }

  /** The project's chat history index (created once per process). */
  getHistoryIndex(): Promise<ChatHistoryIndex> {
    if (!this.historyIndex) {
      this.historyIndex = (async () => {
        const [config, options] = await Promise.all([
          getConfig().catch(() => undefined),
          this.getHistoryOptions(),
        ]);
        let apiUrl: string | undefined;
        try {
          apiUrl = getActiveRemoteSync().apiUrl;
        } catch {
          apiUrl = undefined;
        }
        return new ChatHistoryIndex({
          embeddingModel: config?.embeddingModel,
          includeAgentTasks: options.includeAgentTasks,
          apiUrl,
        });
      })();
    }
    return this.historyIndex;
  }

  /**
   * Recent interactions + relevant older ones from the embedding index.
   * Falls back to the legacy block if anything goes wrong.
   */
  private async formatPersistentHistory(
    input: string,
    chatHistory: ChatInteraction[]
  ): Promise<string> {
    const options = await this.getHistoryOptions();
    if (!options.enabled) return this.formatLegacyHistory(chatHistory);
    try {
      const index = await this.getHistoryIndex();
      // Pick up tasks finished elsewhere (other chat processes) without
      // holding up the prompt for a first-time full build.
      await Promise.race([
        index.syncOnce(),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      const context = await buildChatHistoryContext({
        index,
        input,
        inProcess: chatHistory,
        options,
      });
      return context.text;
    } catch (error) {
      logger.log("chat-history", `Chat history index unavailable: ${(error as Error)?.message}`);
      return this.formatLegacyHistory(chatHistory);
    }
  }

  /** Add a finished chat task to the history index (embedded in the background). */
  async recordChatInteraction(interaction: RecordedChatInteraction): Promise<void> {
    const options = await this.getHistoryOptions();
    if (!options.enabled || !interaction.output) return;
    try {
      const index = await this.getHistoryIndex();
      let apiUrl: string | undefined;
      const knowhowTaskId = remoteTaskIdForMetadata(interaction.knowhowTaskId);
      if (knowhowTaskId) {
        try {
          apiUrl = getActiveRemoteSync().apiUrl;
        } catch {
          apiUrl = undefined;
        }
      }
      await index.upsert({
        id: interaction.taskId,
        input: interaction.input,
        output: interaction.output,
        metadata: {
          taskId: interaction.taskId,
          sessionFile: path.join(".knowhow/chats/sessions", `${interaction.taskId}.json`),
          agentName: interaction.agentName,
          model: interaction.model,
          startTime: interaction.startTime,
          endTime: interaction.endTime ?? Date.now(),
          totalCost: interaction.totalCost,
          source: "chat",
          ...(knowhowTaskId && { knowhowTaskId }),
          ...(remoteApiUrlForMetadata(apiUrl) && { apiUrl: remoteApiUrlForMetadata(apiUrl) }),
        },
      });
    } catch (error) {
      logger.log("chat-history", `Could not record chat history: ${(error as Error)?.message}`);
    }
  }

  async startChatLoop(initialCommand?: string): Promise<void> {
    // Display available commands like the original
    const availableCommands = this.getCommandsForActiveModes();
    const commandNames = availableCommands.map((cmd) => `/${cmd.name}`);
    console.log("Commands:", commandNames.join(", "));

    // Build/refresh the chat history index in the background so the first
    // task can use it (a first-time build embeds every past chat task).
    this.getHistoryOptions()
      .then((options) =>
        options.enabled ? this.getHistoryIndex().then((index) => index.syncOnce()) : undefined
      )
      .catch(() => undefined);

    // If an initial command was provided (e.g. from CLI), process it before
    // entering the interactive loop so the user lands in the right state.
    if (initialCommand) {
      await this.processInput(initialCommand.trim());
    }

    while (true) {
      // Recompute available commands each iteration so mode changes are reflected in autocomplete
      const currentCommandNames = this.getCommandsForActiveModes().map(
        (cmd) => `/${cmd.name}`
      );

      // Check active modes for a promptText first, then fall back to context.promptText, then default
      const activeModeWithPrompt = this.modes
        .filter((m) => m.active && m.promptText)
        .slice(-1)[0]; // last active mode with a promptText wins

      let modePrompt: string | undefined;
      if (activeModeWithPrompt?.promptText) {
        const p = activeModeWithPrompt.promptText;
        modePrompt = typeof p === "function" ? p() : p;
      }

      const promptText =
        modePrompt ||
        this.context.promptText ||
        (this.context.agentMode && this.context.currentAgent
          ? `\nAsk knowhow ${this.context.currentAgent}: `
          : `\nAsk knowhow: `);
      const workerPrefix =
        activeModeWithPrompt?.name === "agent:attached"
          ? ""
          : workerPromptPrefix(this.context);
      try {
        // Pass command names as autocomplete options
        const input = await this.getInput(
          promptText.replace(/^(\n*)/, `$1${workerPrefix}`),
          currentCommandNames,
          true
        );

        if (input.trim() === "") {
          continue;
        }

        // Process the input
        const handled = await this.processInput(input.trim());

        if (!handled) {
          // Default chat behavior - this would be handled by a chat module
          const interaction = {
            input,
            output: `I didn't understand that command. Available commands: ${currentCommandNames.join(
              ", "
            )}`,
          } as ChatInteraction;
          this.chatHistory.push(interaction);
          console.log(interaction.output);
        }
      } catch (error) {
        console.error("Error in chat loop:", error);
      }
    }
  }
}
