import { registerExternalRuntime } from "@tyvm/knowhow/sdk";
import type { ExternalRuntimeOptions } from "@tyvm/knowhow/sdk";
import { AcpAgent, AcpAgentOptions } from "./AcpAgent";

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

/** Runtime names this module registers: the generic "acp" plus every preset. */
export const ACP_RUNTIME_NAMES = ["acp", ...Object.keys(acpPresets)];

/** Factory for an ACP runtime: preset defaults, overridden by the agent config. */
export function acpFactory(runtime: string) {
  return (cfg: ExternalRuntimeOptions) => {
    const preset = acpPresets[runtime];
    const command = cfg.command ?? preset?.command;
    if (!command) {
      throw new Error(`Agent ${cfg.name ?? runtime}: runtime "acp" needs a "command" (e.g. "codex-acp", "gemini").`);
    }
    if (cfg.safe) {
      // Explicit selection: only the vetted preset may be launched, never a project-supplied command.
      if (!preset) throw new Error(`Runtime "${runtime}" cannot be started with safe defaults (no vetted preset).`);
      if (cfg.command && cfg.command !== preset.command) {
        throw new Error(`A custom command is not allowed for explicitly selected runtime "${runtime}".`);
      }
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

/** Register the ACP runtimes with core's external-runtime registry (idempotent). */
export function registerAcpRuntimes(): void {
  for (const name of ACP_RUNTIME_NAMES) registerExternalRuntime(name, acpFactory(name));
}
