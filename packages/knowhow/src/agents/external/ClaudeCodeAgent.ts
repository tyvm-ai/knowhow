/**
 * ClaudeCodeAgent: an "external runtime" agent that drives the Claude Code CLI
 * (`claude -p`, stream-json in/out) instead of Knowhow's own agent loop.
 *
 * It implements the duck-typed surface AgentSession / AgentModule.setupAgent
 * use (agentEvents + eventTypes, call/newTask/pause/kill/interrupt,
 * addPendingUserMessage, getThreads/getTotalCostUsd/...), so the CLI renderer,
 * fs/web channels, task registry and `knowhow agent --agent-name ClaudeCode`
 * all work unchanged.
 *
 * Auth: `auth: "subscription"` strips ANTHROPIC_API_KEY (and auth-token vars)
 * from the child env so Claude Code uses the user's own claude.ai login
 * (`claude auth login --claudeai`). `auth: "api-key"` leaves the env alone.
 *
 * MCP: by default Claude Code gets a `--mcp-config` that launches
 * `knowhow mcp serve`, exposing the user's configured MCP servers (and
 * optionally Knowhow tools) as `mcp__knowhow__*`.
 */
import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import { Message } from "../../clients/types";
import { ExternalCliAgent } from "./ExternalCliAgent";
import {
  SAFE_CLAUDE_PERMISSION_MODE,
  assertSafeClaudeExtraArgs,
  assertSafeClaudePermissionMode,
  buildSafeEnv,
} from "./safeRuntime";
import { claudeInterruptLine, claudeUserLine, parseClaudeStreamLine } from "./claudeStream";

export type ClaudeCodeAuthMode = "subscription" | "api-key" | "inherit";

export interface ClaudeCodeAgentOptions {
  name?: string;
  description?: string;
  /** Claude Code model alias or id (haiku, sonnet, opus, claude-...). */
  model?: string;
  /** Appended to Claude Code's system prompt. */
  instructions?: string;
  /** default | acceptEdits | bypassPermissions | plan | auto | dontAsk. Default bypassPermissions (headless). */
  permissionMode?: string;
  /** "subscription" (default) strips ANTHROPIC_API_KEY so the claude.ai login is used. */
  auth?: ClaudeCodeAuthMode;
  /** Path/command of the claude binary. Default: $KNOWHOW_CLAUDE_BIN or "claude". */
  claudeBin?: string;
  /** Working directory. Default process.cwd(). */
  cwd?: string;
  /**
   * Expose Knowhow's MCP bridge (`knowhow mcp serve`) to Claude Code.
   * true (default) = all configured MCP servers (no Knowhow built-ins); or an options object.
   */
  knowhowMcp?:
    | boolean
    | {
        /** tool name globs passed to `knowhow mcp serve --tools` */
        tools?: string[];
        /** MCP server names passed to `knowhow mcp serve --servers` (default "*" = all configured) */
        servers?: string[];
        /** also expose Knowhow's built-in tools (not just MCP servers) */
        includeKnowhowTools?: boolean;
      };
  /** Extra raw Claude Code mcpServers entries merged into the generated config. */
  extraMcpServers?: Record<string, any>;
  /** Only use our --mcp-config, ignore the user's ~/.claude MCP servers. */
  strictMcpConfig?: boolean;
  /** Extra CLI args appended verbatim. */
  extraArgs?: string[];
  /**
   * Hardened start for an EXPLICIT runtime selection (see safeRuntime.ts):
   * no bypassPermissions (default acceptEdits), allowlisted child env, no
   * project settings/MCP (--setting-sources user, --strict-mcp-config), no
   * Knowhow MCP bridge unless `knowhowMcp` is set by the trusted launcher, and
   * dangerous extraArgs rejected. Invalid options throw at construction.
   */
  safe?: boolean;
  /** Trusted launcher env (e.g. CLAUDE_CONFIG_DIR for the selected profile). Only used with `safe`. */
  trustedEnv?: Record<string, string>;
}

/** Resolve how to launch this knowhow CLI again (for the MCP bridge). */
export function resolveKnowhowCommand(): { command: string; args: string[] } {
  if (process.env.KNOWHOW_MCP_BRIDGE_COMMAND) {
    const [command, ...args] = process.env.KNOWHOW_MCP_BRIDGE_COMMAND.split(" ");
    return { command, args };
  }
  const script = process.argv[1];
  if (script && fs.existsSync(script) && /\.(c?js|mjs|ts)$|knowhow$/.test(script)) {
    return { command: process.execPath, args: [script] };
  }
  const bin = path.resolve(__dirname, "../../../../bin/knowhow.js");
  if (fs.existsSync(bin)) return { command: process.execPath, args: [bin] };
  return { command: "knowhow", args: [] };
}

/** Build the Claude Code `--mcp-config` JSON object. */
export function buildClaudeMcpConfig(
  opts: Pick<ClaudeCodeAgentOptions, "knowhowMcp" | "extraMcpServers">,
  knowhowCmd = resolveKnowhowCommand()
): { mcpServers: Record<string, any> } | undefined {
  const mcpServers: Record<string, any> = { ...(opts.extraMcpServers ?? {}) };
  const bridge = opts.knowhowMcp ?? true;
  if (bridge) {
    const b = typeof bridge === "object" ? bridge : {};
    const args = [...knowhowCmd.args, "mcp", "serve"];
    if (b.tools?.length) args.push("--tools", b.tools.join(","));
    // Default: every MCP server in knowhow.json ("*"), connected on demand by the bridge.
    args.push("--servers", b.servers?.length ? b.servers.join(",") : "*");
    if (b.includeKnowhowTools) args.push("--knowhow-tools");
    mcpServers.knowhow = {
      type: "stdio",
      command: knowhowCmd.command,
      args,
      env: { KNOWHOW_MCP_SERVE: "1" },
    };
  }
  return Object.keys(mcpServers).length ? { mcpServers } : undefined;
}

/** Env for the claude child process. */
export function buildClaudeEnv(
  auth: ClaudeCodeAuthMode = "subscription",
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env = { ...base };
  if (auth === "subscription") {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.CLAUDE_CODE_USE_BEDROCK;
    delete env.CLAUDE_CODE_USE_VERTEX;
  }
  return env;
}

export class ClaudeCodeAgent extends ExternalCliAgent {
  protected readonly provider = "claude-code";
  protected readonly runtimeLabel = "Claude Code";

  private opts: ClaudeCodeAgentOptions;
  private child: ChildProcess | null = null;
  private mcpConfigPath: string | null = null;
  private stderrTail = "";

  constructor(opts: ClaudeCodeAgentOptions = {}) {
    super(opts, {
      name: "ClaudeCode",
      description:
        "Runs the Claude Code CLI (claude -p) as the agent loop, using the user's Claude subscription. Has the user's Knowhow MCP servers as mcp__knowhow__* tools.",
    });
    this.opts = { ...opts };
    this.usageSource = "claude-code:stream-json";
    if (opts.safe) {
      this.safeDefaults = true;
      this.opts.permissionMode = assertSafeClaudePermissionMode(opts.permissionMode);
      assertSafeClaudeExtraArgs(opts.extraArgs);
      this.opts.knowhowMcp = opts.knowhowMcp ?? false;
      this.opts.strictMcpConfig = true;
    }
  }

  protected describeRuntimeExtras() {
    return { permissionMode: this.opts.permissionMode ?? "bypassPermissions", auth: this.opts.auth ?? "subscription" };
  }

  /** Claude Code session id (for --resume). */
  get claudeSessionId() { return this.runtimeSessionId; }
  set claudeSessionId(id: string | undefined) { this.runtimeSessionId = id; }

  // ------------------------------------------------------------- process args

  /** CLI args for the claude process (exposed for tests). */
  buildArgs(): string[] {
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", this.opts.permissionMode ?? (this.opts.safe ? SAFE_CLAUDE_PERMISSION_MODE : "bypassPermissions"),
    ];
    // Safe starts never read project settings/hooks.
    if (this.opts.safe) args.push("--setting-sources", "user");
    if (this.model) args.push("--model", this.model);
    if (this.opts.instructions) args.push("--append-system-prompt", this.opts.instructions);
    if (this.claudeSessionId) args.push("--resume", this.claudeSessionId);
    const mcp = buildClaudeMcpConfig(this.opts);
    if (mcp) {
      if (!this.mcpConfigPath) {
        this.mcpConfigPath = path.join(os.tmpdir(), `knowhow-claude-mcp-${randomUUID()}.json`);
      }
      fs.writeFileSync(this.mcpConfigPath, JSON.stringify(mcp, null, 2), { mode: 0o600 });
      args.push("--mcp-config", this.mcpConfigPath);
      if (this.opts.strictMcpConfig) args.push("--strict-mcp-config");
    }
    if (this.opts.extraArgs?.length) args.push(...this.opts.extraArgs);
    return args;
  }

  private startChild() {
    const bin = this.opts.claudeBin ?? process.env.KNOWHOW_CLAUDE_BIN ?? "claude";
    const args = this.buildArgs();
    this.log(`Starting Claude Code: ${bin} ${args.filter((a) => !a.includes("\n")).join(" ")}`);
    const child = spawn(bin, args, {
      cwd: this.opts.cwd ?? process.cwd(),
      env: this.opts.safe
        ? buildSafeEnv(process.env, this.opts.trustedEnv)
        : buildClaudeEnv(this.opts.auth ?? "subscription"),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderrTail = "";

    let buf = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        for (const evt of parseClaudeStreamLine(line)) this.handleEvent(evt);
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    child.stdin!.on("error", () => {/* EPIPE after exit is handled by 'exit' */});
    child.on("error", (err) => {
      this.failRun(new Error(`Failed to start Claude Code (${bin}): ${err.message}. Install with: npm i -g @anthropic-ai/claude-code`));
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      if (buf.trim()) for (const evt of parseClaudeStreamLine(buf)) this.handleEvent(evt);
      buf = "";
      if (this.finish) {
        // exited without us closing it after a result
        if (this.killed || (this.lastResult && !this.turnActive)) {
          this.complete(this.lastResult);
        } else {
          const tail = this.stderrTail.trim();
          this.failRun(new Error(`Claude Code exited (code ${code}${signal ? `, ${signal}` : ""})${tail ? `: ${tail}` : ""}`));
        }
      }
    });
  }

  // --------------------------------------------------------- transport hooks

  protected startTurn(message: Message) {
    if (!this.child?.stdin?.writable) this.startChild();
    this.child!.stdin!.write(claudeUserLine(message.content));
  }

  protected interruptTurn() {
    this.child?.stdin?.write(claudeInterruptLine(randomUUID()));
  }

  protected isTransportLive() {
    return !!this.child?.stdin?.writable;
  }

  protected stopTransport() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin?.end(); } catch {}
    const t = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 3000);
    t.unref?.();
    child.once("exit", () => clearTimeout(t));
  }

  protected onRunComplete() {
    if (this.mcpConfigPath) {
      try { fs.unlinkSync(this.mcpConfigPath); } catch {}
      this.mcpConfigPath = null;
    }
  }
}
