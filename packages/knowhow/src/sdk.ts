/**
 * @tyvm/knowhow/sdk — the public, stable surface for knowhow modules.
 *
 * Modules (voice-control, computer-use, ...) should import from here rather
 * than from `@tyvm/knowhow/ts_build/src/...`.
 *
 * Inside a module hook prefer `params.context` (handed to `register(params)` /
 * `init(params)`: `Extensions`, `Tools`, `Events`, `Agents`, `Program`, ...)
 * over calling `services()`; use `services()` / `createModuleRuntime()` only for
 * processes you start yourself.
 *
 * Load-order safety: the *function* helpers below (`services`, `getConfig`,
 * `setupServices`, `voiceToText`, ...) are thin lazy wrappers that `require`
 * their implementation on first call, so importing the sdk never pulls the
 * whole service graph for code that only needs types or a few helpers, and
 * can't trigger a load-order cycle. Types are `export type` (erased).
 */

// ── lazy function helpers ───────────────────────────────────────────────────

/** The process-wide service singletons (Tools, Events, Agents, Mcp, Extensions, ...). */
export function services(): ReturnType<typeof import("./services").services> {
  return require("./services").services();
}

/** Local config merged with global (async). */
export function getConfig(): ReturnType<typeof import("./config").getConfig> {
  return require("./config").getConfig();
}
/** Same as getConfig(), synchronous. */
export function getConfigSync(): ReturnType<typeof import("./config").getConfigSync> {
  return require("./config").getConfigSync();
}
/** The global (~/.knowhow) config only. */
export function getGlobalConfig(): ReturnType<typeof import("./config").getGlobalConfig> {
  return require("./config").getGlobalConfig();
}

/**
 * Full CLI service setup (agents registered, tools defined, MCP attached).
 * Returns `{ Agents, Clients, Tools, ... }`.
 */
export function setupServices(): ReturnType<typeof import("./commands/services").setupServices> {
  return require("./commands/services").setupServices();
}

/** Record from the default microphone and transcribe. */
export function voiceToText(): ReturnType<typeof import("./microphone").voiceToText> {
  return require("./microphone").voiceToText();
}
/** Resolve (prompting if needed) and return the default microphone. */
export function ensureDefaultMic(): ReturnType<typeof import("./microphone").ensureDefaultMic> {
  return require("./microphone").ensureDefaultMic();
}

/** Fresh instance of a built-in agent (Patcher, Developer, ...) by name. */
export function createAgent(
  ...args: Parameters<typeof import("./agents").createAgent>
): ReturnType<typeof import("./agents").createAgent> {
  return require("./agents").createAgent(...args);
}
/** Whether `name` is a built-in agent class (see createAgent). */
export function isBuiltinAgent(name: string): boolean {
  return Boolean((require("./agents").agentConstructors as Record<string, unknown>)[name]);
}
/** Attach the default message processors (CLI chat behavior) to an agent. */
export function applyDefaultMessageProcessors(
  ...args: Parameters<typeof import("./processors/defaultProcessors").applyDefaultMessageProcessors>
): void {
  require("./processors/defaultProcessors").applyDefaultMessageProcessors(...args);
}
/**
 * For commands whose stdout is a protocol channel (stdio JSON-RPC / MCP):
 * route console + logger output to stderr; returns a writer for real stdout.
 */
export function redirectStdoutToStderr(): ReturnType<
  typeof import("./logger").logger.redirectStdoutToStderr
> {
  return require("./logger").logger.redirectStdoutToStderr();
}
/** The installed @tyvm/knowhow version. */
export function knowhowVersion(): string {
  return require("../package.json").version;
}

// ── external runtimes (agents whose loop runs in another program) ───────────

/** Register a factory for a knowhow.json agent `runtime` name. Returns an unregister fn. */
export function registerExternalRuntime(
  ...args: Parameters<typeof import("./agents/external").registerExternalRuntime>
): () => void {
  return require("./agents/external").registerExternalRuntime(...args);
}
export function unregisterExternalRuntime(name: string): boolean {
  return require("./agents/external").unregisterExternalRuntime(name);
}
export function listExternalRuntimes(): string[] {
  return require("./agents/external").listExternalRuntimes();
}
/** Build the agent for a knowhow.json `agents[]` entry with an external `runtime` (undefined for normal agents). */
export function createExternalAgent(
  ...args: Parameters<typeof import("./agents/external").createExternalAgent>
): ReturnType<typeof import("./agents/external").createExternalAgent> {
  return require("./agents/external").createExternalAgent(...args);
}
/** `{command, args}` that launches this knowhow CLI (for `knowhow mcp serve` bridges). */
export function resolveKnowhowCommand(): ReturnType<
  typeof import("./agents/external/ClaudeCodeAgent").resolveKnowhowCommand
> {
  return require("./agents/external/ClaudeCodeAgent").resolveKnowhowCommand();
}
/** Claude-style `mcpServers` config exposing Knowhow's MCP bridge plus extra servers. */
export function buildClaudeMcpConfig(
  ...args: Parameters<typeof import("./agents/external/ClaudeCodeAgent").buildClaudeMcpConfig>
): ReturnType<typeof import("./agents/external/ClaudeCodeAgent").buildClaudeMcpConfig> {
  return require("./agents/external/ClaudeCodeAgent").buildClaudeMcpConfig(...args);
}
export function toToolCall(
  ...args: Parameters<typeof import("./agents/external/claudeStream").toToolCall>
): ReturnType<typeof import("./agents/external/claudeStream").toToolCall> {
  return require("./agents/external/claudeStream").toToolCall(...args);
}
export function historyAsContext(
  ...args: Parameters<typeof import("./agents/external/claudeStream").historyAsContext>
): string {
  return require("./agents/external/claudeStream").historyAsContext(...args);
}

// ── classes / values ────────────────────────────────────────────────────────

export { ExtensionsService } from "./services/ExtensionsService";
export { SecretsService } from "./services/secrets/SecretsService";
export { VaultProvider, EnvProvider, FileProvider, MissingSecretError } from "./services/secrets";
export type { CredentialProvider, SecretRef, ResolveOptions, PassphraseSource, GroupMeta } from "./services/secrets";
export { ToolsService } from "./services/Tools";
export { BaseAgent } from "./agents/base/base";
export {
  AGENT_CONTROL_TOOLS,
  ToolAllowlistDeniedError,
  isToolNameAllowed,
  normalizeToolAllowlist,
  runWithToolAllowlist,
  runDetachedFromToolAllowlist,
} from "./services/toolAllowlist";
export { AgentTaskService, agentTasks, getAgentTaskService } from "./services/AgentTaskService";
export type {
  AgentTaskStatus,
  AgentTaskLocation,
  LiveAgent as AgentTaskLiveAgent,
  RegisterOptions as AgentTaskRegisterOptions,
  StatusPatch as AgentTaskStatusPatch,
  StatusListener as AgentTaskStatusListener,
} from "./services/AgentTaskService";
export { BaseInteractiveAgentHandle, isInteractiveAgent } from "./services/InteractiveAgentRuntime";
export { ExternalCliAgent, EXTERNAL_AGENT_EVENT_TYPES } from "./agents/external/ExternalCliAgent";
export type { ExternalCliAgentBaseOptions } from "./agents/external/ExternalCliAgent";
export type {
  ExternalRuntimeOptions,
  ExternalRuntimeFactory,
} from "./agents/external";
export type { ExternalRuntimeEvent, ExternalUsage, ExternalRateLimit } from "./agents/external/claudeStream";
export type { ExternalUsageSummary, ExternalRuntimeMetadata } from "./agents/external/ExternalCliAgent";
export {
  buildSafeEnv,
  assertSafeAcpArgs,
  assertSafeAcpPolicy,
  assertSafeClaudeExtraArgs,
  assertSafeClaudePermissionMode,
} from "./agents/external/safeRuntime";
export type { IAgent } from "./agents/interface";

// ── new primitives ──────────────────────────────────────────────────────────

export { withFallback, FallbackError, BackendTimeoutError } from "./utils/fallback";
export type { Backend, WithFallbackOptions, FallbackFailure } from "./utils/fallback";

export { createModuleRuntime } from "./services/modules/runtime";
export type { ModuleRuntime } from "./services/modules/runtime";

export { normalizeCommandAction, parseCommandActionArgs } from "./utils/commandAction";
export type { NormalizedCommandHandler } from "./utils/commandAction";

// ── types ───────────────────────────────────────────────────────────────────

export type {
  KnowhowModule,
  InitParams,
  ModuleContext,
  ModuleTool,
  ModuleChatCommand,
  ModuleAgent,
  ModulePlugin,
  ModuleClient,
} from "./services/modules/types";
export type {
  ModuleExtension,
  RegisteredExtension,
  ExtensionPoint,
  ExtensionPointOptions,
  OnRegisterOptions,
} from "./services/ExtensionsService";
export type { AgentService } from "./services/AgentService";
export type { EventService } from "./services/EventService";
export type { McpService } from "./services/Mcp";
export type { ToolCallContext } from "./services/Tools";
export type {
  AgentInput,
  InteractiveAgentHandle,
  InteractiveAgent,
  InteractiveAgentResult,
  AgentRuntimeEvent,
  StartInteractiveAgentOptions,
} from "./services/InteractiveAgentRuntime";
export type { AgentContext } from "./agents/base/base";
export type { Message, Tool, ToolCall } from "./clients/types";
export type { AIClient } from "./clients";
export type { Config } from "./types";
export type { ChatService } from "./chat/types";

// ── stateful processes (services/stateful) ──────────────────────────────────

export * from "./services/stateful";
