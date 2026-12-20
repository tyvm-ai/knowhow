import type { Assistant } from "../../types";
import type { IAgent } from "../interface";
import { ClaudeCodeAgent, ClaudeCodeAgentOptions } from "./ClaudeCodeAgent";

export * from "./ExternalCliAgent";
export * from "./ClaudeCodeAgent";
export * from "./claudeStream";
export * from "./safeRuntime";

/**
 * Options handed to an external-runtime factory (built from a knowhow.json
 * `agents[]` entry). The Claude options plus the generic process fields used
 * by other runtimes (e.g. the ACP runtimes from `@tyvm/knowhow-module-acp`).
 */
export type ExternalRuntimeOptions = ClaudeCodeAgentOptions & {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  mode?: string;
  authMethod?: string;
  stripEnv?: string[];
  installHint?: string;
  runtime?: string;
};

export type ExternalRuntimeFactory = (cfg: ExternalRuntimeOptions) => IAgent;

/**
 * External runtimes: agents whose loop runs in another program. Core ships
 * `claude-code` (Claude's stream-json); modules add more via
 * `registerExternalRuntime` (e.g. `@tyvm/knowhow-module-acp` registers
 * `acp`, `codex`, `claude-code-acp`, `gemini`). Each adapter maps the
 * runtime's events onto Knowhow's agent events.
 */
const externalRuntimes = new Map<string, ExternalRuntimeFactory>();

/** Register (or replace) the factory for an agent `runtime` name. Returns an unregister fn. */
export function registerExternalRuntime(name: string, factory: ExternalRuntimeFactory): () => void {
  if (!name || name === "knowhow") throw new Error(`Invalid external runtime name "${name}"`);
  externalRuntimes.set(name, factory);
  return () => {
    if (externalRuntimes.get(name) === factory) externalRuntimes.delete(name);
  };
}

export function unregisterExternalRuntime(name: string): boolean {
  return externalRuntimes.delete(name);
}

export function listExternalRuntimes(): string[] {
  return [...externalRuntimes.keys()];
}

export function getExternalRuntime(name: string): ExternalRuntimeFactory | undefined {
  return externalRuntimes.get(name);
}

registerExternalRuntime("claude-code", (cfg) => new ClaudeCodeAgent(cfg));

/** Runtimes provided by `@tyvm/knowhow-module-acp`, for a helpful error when it isn't loaded. */
const ACP_MODULE_RUNTIMES = ["acp", "codex", "claude-code-acp", "gemini"];

/** Build an external-runtime agent from a knowhow.json `agents[]` entry, or undefined for normal agents. */
export interface CreateExternalAgentOptions {
  /** Hardened start for an explicit runtime selection: ignores project-supplied command/args/env/extraArgs and never auto-approves. */
  safe?: boolean;
  /** Trusted launcher env (selected profile dirs etc.); only honored with `safe`. */
  trustedEnv?: Record<string, string>;
  cwd?: string;
}

export function createExternalAgent(agent: Assistant, opts: CreateExternalAgentOptions = {}) {
  const runtime = agent.runtime as string | undefined;
  if (!runtime || runtime === "knowhow") return undefined;
  const factory = externalRuntimes.get(runtime);
  if (!factory) {
    const hint = ACP_MODULE_RUNTIMES.includes(runtime)
      ? ` Runtime "${runtime}" is provided by @tyvm/knowhow-module-acp: run \`knowhow modules install @tyvm/knowhow-module-acp\` and add it to "modules" in knowhow.json.`
      : "";
    throw new Error(
      `Unknown agent runtime "${runtime}" for agent ${agent.name}. Known: knowhow, ${listExternalRuntimes().join(", ")}.${hint}`
    );
  }
  if (opts.safe) {
    // Explicit selection: do not trust project-supplied process config.
    return factory({
      name: agent.name,
      description: agent.description,
      model: agent.model,
      instructions: agent.instructions,
      auth: "subscription",
      permissionMode: agent.permissionMode,
      knowhowMcp: agent.knowhowMcp,
      runtime,
      cwd: opts.cwd,
      safe: true,
      trustedEnv: opts.trustedEnv,
    });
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
