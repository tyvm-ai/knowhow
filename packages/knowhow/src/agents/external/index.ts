import type { Assistant } from "../../types";
import { ClaudeCodeAgent, ClaudeCodeAgentOptions } from "./ClaudeCodeAgent";
import { AcpAgent, AcpAgentOptions } from "./AcpAgent";

export * from "./ExternalCliAgent";
export * from "./ClaudeCodeAgent";
export * from "./AcpAgent";
export * from "./acpMapping";
export * from "./claudeStream";

/** Options common to every external runtime (built from a knowhow.json agents[] entry). */
export type ExternalRuntimeOptions = ClaudeCodeAgentOptions &
  Partial<Omit<AcpAgentOptions, keyof ClaudeCodeAgentOptions>> & { command?: string };

/**
 * ACP presets: well-known ACP agents. Each runs the vendor's own CLI with the
 * user's own login (`stripEnv` keys are removed unless `auth: "api-key"`).
 */
export const acpPresets: Record<
  string,
  Pick<AcpAgentOptions, "command" | "args" | "stripEnv" | "installHint"> & { description: string }
> = {
  codex: {
    command: "codex-acp",
    args: [],
    stripEnv: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"],
    installHint: "npm i -g @agentclientprotocol/codex-acp  (then `codex login`, or use the ChatGPT login offered on first run)",
    description: "Runs OpenAI Codex (via codex-acp) as the agent loop, using the user's ChatGPT plan login.",
  },
  "claude-code-acp": {
    command: "claude-agent-acp",
    args: [],
    stripEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"],
    installHint: "npm i -g @agentclientprotocol/claude-agent-acp  (then `claude auth login`)",
    description: "Runs Claude Code via the ACP adapter (claude-agent-acp), using the user's Claude login.",
  },
  gemini: {
    command: "gemini",
    args: ["--acp"],
    stripEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI"],
    installHint: "npm i -g @google/gemini-cli  (then run `gemini` once to log in with Google)",
    description: "Runs Gemini CLI in ACP mode (gemini --acp), using the user's Google login.",
  },
};

function acpFactory(runtime: string) {
  return (cfg: ExternalRuntimeOptions) => {
    const preset = acpPresets[runtime];
    const command = cfg.command ?? preset?.command;
    if (!command) {
      throw new Error(`Agent ${cfg.name ?? runtime}: runtime "acp" needs a "command" (e.g. "codex-acp", "gemini").`);
    }
    return new AcpAgent({
      ...cfg,
      runtime,
      command,
      args: cfg.args ?? (cfg.command ? [] : preset?.args),
      stripEnv: cfg.stripEnv ?? preset?.stripEnv,
      installHint: cfg.installHint ?? preset?.installHint,
      description: cfg.description ?? preset?.description,
    });
  };
}

/**
 * External runtimes: agents whose loop runs in another program. ClaudeCode
 * speaks Claude's stream-json; the rest speak the Agent Client Protocol. Each
 * adapter maps the runtime's events onto Knowhow's agent events, and gets
 * Knowhow's MCPs via `knowhow mcp serve`.
 */
export const externalRuntimes: Record<string, (cfg: ExternalRuntimeOptions) => ClaudeCodeAgent | AcpAgent> = {
  "claude-code": (cfg) => new ClaudeCodeAgent(cfg),
  acp: acpFactory("acp"),
  codex: acpFactory("codex"),
  "claude-code-acp": acpFactory("claude-code-acp"),
  gemini: acpFactory("gemini"),
};

export type ExternalRuntimeName = "claude-code" | "acp" | "codex" | "claude-code-acp" | "gemini";

/** Build an external-runtime agent from a knowhow.json `agents[]` entry, or undefined for normal agents. */
export function createExternalAgent(agent: Assistant) {
  const runtime = agent.runtime as string | undefined;
  if (!runtime || runtime === "knowhow") return undefined;
  const factory = externalRuntimes[runtime];
  if (!factory) {
    throw new Error(`Unknown agent runtime "${runtime}" for agent ${agent.name}. Known: knowhow, ${Object.keys(externalRuntimes).join(", ")}`);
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
    command: agent.command,
    args: agent.args,
    env: agent.env,
    mode: agent.mode,
    authMethod: agent.authMethod,
  });
}

/** The default "ClaudeCode" agent registered in every Knowhow session. */
export function defaultClaudeCodeAgent() {
  return new ClaudeCodeAgent({
    name: "ClaudeCode",
    auth: (process.env.KNOWHOW_CLAUDE_AUTH as any) || "subscription",
  });
}
