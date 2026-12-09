import type { Assistant } from "../../types";
import { ClaudeCodeAgent, ClaudeCodeAgentOptions } from "./ClaudeCodeAgent";

export * from "./ExternalCliAgent";
export * from "./ClaudeCodeAgent";
export * from "./claudeStream";

/**
 * External runtimes: agents whose loop runs in another program (Claude Code,
 * later Codex, ...). Each adapter spawns the program, maps its event stream
 * onto Knowhow's agent events, and gets Knowhow's MCPs via `knowhow mcp serve`.
 */
export const externalRuntimes = {
  "claude-code": (cfg: ClaudeCodeAgentOptions) => new ClaudeCodeAgent(cfg),
};

export type ExternalRuntimeName = keyof typeof externalRuntimes;

/** Build an external-runtime agent from a knowhow.json `agents[]` entry, or undefined for normal agents. */
export function createExternalAgent(agent: Assistant) {
  const runtime = agent.runtime as ExternalRuntimeName | undefined;
  if (!runtime || (runtime as string) === "knowhow") return undefined;
  const factory = externalRuntimes[runtime];
  if (!factory) {
    throw new Error(`Unknown agent runtime "${runtime}" for agent ${agent.name}. Known: ${Object.keys(externalRuntimes).join(", ")}`);
  }
  return factory({
    name: agent.name,
    description: agent.description,
    model: agent.model,
    instructions: agent.instructions,
    auth: agent.auth,
    permissionMode: agent.permissionMode,
    knowhowMcp: agent.knowhowMcp,
    extraMcpServers: agent.mcpServers,
    strictMcpConfig: agent.strictMcpConfig,
    extraArgs: agent.extraArgs,
  });
}

/** The default "ClaudeCode" agent registered in every Knowhow session. */
export function defaultClaudeCodeAgent() {
  return new ClaudeCodeAgent({
    name: "ClaudeCode",
    auth: (process.env.KNOWHOW_CLAUDE_AUTH as any) || "subscription",
  });
}
