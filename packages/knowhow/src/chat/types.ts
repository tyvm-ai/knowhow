/**
 * Core Types for Modular Chat System
 */
import { ChatInteraction, Config } from "../types";
import { BaseAgent } from "../agents/base/base";
import { ReasoningEffort } from "../clients/types";
import { ToolsService } from "../services";
import { AgentRenderer } from "./renderer/types";

export interface ChatContext {
  debugMode?: boolean;
  agentMode?: boolean;
  currentAgent?: string;
  defaultAgent?: string;
  defaultModel?: string;
  defaultProvider?: string;
  promptText?: string;
  searchMode?: boolean;
  voiceMode?: boolean;
  multilineMode?: boolean;
  currentModel?: string;
  currentProvider?: string;
  inputMethod?: InputMethod;
  selectedAgent?: BaseAgent;
  plugins: string[];
  activeAgentTaskId?: string;
  renderer?: AgentRenderer;
  chatHistory: ChatInteraction[];

  [key: string]: any;
}

export interface ChatMode {
  name: string;
  description: string;
  active: boolean;
  promptText?: string | (() => string);
}

export interface CommandResult {
  handled: boolean;
  contents?: string;
}

export interface ChatCommand {
  name: string;
  description: string;
  handler: (args: string[], chatService?: ChatService) => Promise<void | CommandResult>;
  modes?: string[]; // Commands can specify which modes they're available in
}

export interface InputMethod {
  name: string;
  description: string;
  getInput: (prompt?: string, initialValue?: string) => Promise<string>;
}

export interface ChatService {
  getContext(): ChatContext;
  getTools(): ToolsService | undefined;
  setContext(context: Partial<ChatContext>): void;
  setInputMethod(method: InputMethod): void;
  resetInputMethod(): void;
  registerCommand(command: ChatCommand): void;
  registerMode(mode: ChatMode): void;
  getCommands(): ChatCommand[];
  getCommandsForMode(mode: string): ChatCommand[];
  setMode(mode: string): void;
  getModes(): ChatMode[];
  getMode(name: string): ChatMode | undefined;
  enableMode(name: string): void;
  disableMode(name: string): void;
  processInput(input: string): Promise<boolean>;
  formatChatInput(
    input: string,
    plugins: string[],
    chatHistory: ChatInteraction[],
    options?: FormatChatInputOptions
  );
  /** Record a finished chat interaction in the persistent history index. */
  recordChatInteraction?(interaction: RecordedChatInteraction): Promise<void>;
  getInput(
    prompt?: string,
    options?: string[],
    chatHistory?: any[],
    /** Text prefilled in the input line; the user can edit or erase it. */
    initialValue?: string
  ): Promise<string>;
}

export interface FormatChatInputOptions {
  /**
   * Use the persistent history window (recent + relevant interactions from
   * the embedding index) instead of every interaction of this process.
   * Only the interactive chat sets this; spawned agents keep the old shape.
   */
  persistentHistory?: boolean;
}

export interface RecordedChatInteraction {
  taskId: string;
  input: string;
  output: string;
  agentName?: string;
  model?: string;
  startTime?: number;
  endTime?: number;
  totalCost?: number;
  knowhowTaskId?: string;
}

// Enhanced task management types
export interface TaskInfo {
  taskId: string;
  knowhowMessageId?: string;
  knowhowTaskId?: string;
  chatSessionId?: string;
  agentName: string;
  agent: BaseAgent;
  initialInput: string;
  formattedPrompt: string;
  status: "running" | "paused" | "completed" | "failed";
  startTime: number;
  endTime?: number;
  totalCost: number;
  sessionFile?: string;
  /** taskId of the agent that spawned this task (child tasks only). */
  parentTaskId?: string;
  // Model/provider/reasoning actually used for this run, so a resume can
  // restore the exact configuration instead of falling back to agent defaults.
  model?: string;
  provider?: string;
  reasoningEffort?: ReasoningEffort;
  summarizeReasoning?: boolean;
  enabledTools?: string[];
}

export interface ChatSession {
  knowhowMessageId?: string;
  knowhowTaskId?: string;
  chatSessionId?: string;
  sessionId: string;
  taskId: string;
  agentName: string;
  initialInput: string;
  startTime: number;
  endTime?: number;
  status: "running" | "paused" | "completed" | "failed";
  totalCost: number;
  threads: any[][];
  currentThread: number;
  lastUpdated: number;
  /** taskId of the agent that spawned this task (child tasks only). */
  parentTaskId?: string;
  // Persisted run configuration for exact resume restoration.
  model?: string;
  provider?: string;
  reasoningEffort?: ReasoningEffort;
  summarizeReasoning?: boolean;
  enabledTools?: string[];
}

export interface ChatHistory {
  inputs: string[];
}

export interface ChatModule {
  name: string;
  description: string;
  commands: ChatCommand[];
  modes: ChatMode[];

  initialize(service: ChatService): Promise<void>;
  handleInput(input: string, context: ChatContext): Promise<boolean>;
  cleanup(): Promise<void>;
}
