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
import { EventService } from "../../services/EventService";
import { MessageProcessor } from "../../services/MessageProcessor";
import { ToolsService } from "../../services/Tools";
import { Message, ToolCall } from "../../clients/types";
import { IAgent } from "../interface";
import {
  ExternalRuntimeEvent,
  ExternalUsage,
  claudeInterruptLine,
  claudeUserLine,
  historyAsContext,
  parseClaudeStreamLine,
} from "./claudeStream";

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
}

const EVENT_TYPES = {
  newThread: "new_thread",
  threadUpdate: "thread_update",
  costUpdate: "cost_update",
  agentLog: "agent:log",
  toolCall: "tool:pre_call",
  toolUsed: "tool:post_call",
  agentStatus: "agent:status",
  notStarted: "not_started",
  inProgress: "in_progress",
  done: "done",
  pause: "pause",
  kill: "kill",
  unpause: "unpause",
  agentMsg: "agent:msg",
  userSay: "user:say",
  agentSay: "agent:say",
  agentNewTask: "agent:newTask",
  agentTaskComplete: "agent:taskComplete",
  tokenUsage: "agent:tokenUsage",
};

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

export class ClaudeCodeAgent implements IAgent {
  name: string;
  description: string;
  eventTypes = { ...EVENT_TYPES };
  agentEvents = new EventService();
  /** Stub tool surface so setupAgent's askHuman override etc. still work. */
  tools = new ToolsService();
  messageProcessor = new MessageProcessor();
  /** Claude Code session id (for --resume). */
  claudeSessionId: string | undefined;
  /** Tools/MCP servers reported by Claude Code at init. */
  runtimeTools: string[] = [];
  mcpServers: { name: string; status?: string }[] = [];

  private opts: ClaudeCodeAgentOptions;
  private model: string;
  private provider = "claude-code";
  private threads: Message[][] = [[]];
  private totalCostUsd = 0;
  private baseCostUsd = 0; // cost of previous processes in this task
  private usage = { totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0 };
  private seenUsageIds = new Set<string>();
  private pending: Message[] = [];
  private paused = false;
  private killed = false;
  private turnActive = false;
  private child: ChildProcess | null = null;
  private mcpConfigPath: string | null = null;
  private taskId: string | undefined;
  private parentTaskId: string | null = null;
  private status: string = EVENT_TYPES.notStarted;
  private maxSpendUsd: number | null = null;
  private maxRunTimeMs: number | null = null;
  private runTimer: NodeJS.Timeout | null = null;
  private pendingToolCalls = new Map<string, ToolCall>();
  private lastResult = "";
  private finish: ((r: string) => void) | null = null;
  private fail: ((e: Error) => void) | null = null;
  private stderrTail = "";

  constructor(opts: ClaudeCodeAgentOptions = {}) {
    this.opts = { ...opts };
    this.name = opts.name ?? "ClaudeCode";
    this.description =
      opts.description ??
      "Runs the Claude Code CLI (claude -p) as the agent loop, using the user's Claude subscription. Has the user's Knowhow MCP servers as mcp__knowhow__* tools.";
    this.model = opts.model ?? "";
    this.agentEvents.setMaxListeners?.(100);
  }

  // ---------------------------------------------------------------- config API

  getModel() { return this.model; }
  setModel(model: string) { if (model) this.model = model; }
  getProvider() { return this.provider; }
  setProvider(_provider: string) { /* always claude-code */ }
  setModelPreferences(prefs: { model?: string }[] = []) {
    const m = prefs.find((p) => p?.model)?.model;
    if (m) this.model = m;
  }
  getReasoningEffort(): undefined { return undefined; }
  setReasoningEffort(_v: any) {}
  getSummarizeReasoning() { return false; }
  setSummarizeReasoning(_v: boolean) {}
  restoreEnabledTools(_names: string[]) {}
  getEnabledToolNames(): string[] { return [...this.runtimeTools]; }
  setMaxTurns(_n: number | null) {}
  setMaxRunTime(ms: number | null) { this.maxRunTimeMs = ms; }
  setMaxSpend(usd: number | null) { this.maxSpendUsd = usd; }
  setParentTaskId(id: string | null) { this.parentTaskId = id; }
  requestCompact() {
    // Claude Code compacts itself; forward as a slash command on the next turn.
    this.addPendingUserMessage({ role: "user", content: "/compact" });
  }

  getThreads() { return this.threads; }
  getTotalCostUsd() { return this.totalCostUsd; }
  getTokenUsage() { return { ...this.usage }; }
  getPendingUserMessageCount() { return this.pending.length; }
  getStatus() { return this.status; }

  newTask(taskId?: string) {
    this.stopChild();
    this.taskId = taskId;
    this.threads = [[]];
    this.totalCostUsd = 0;
    this.baseCostUsd = 0;
    this.usage = { totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0 };
    this.seenUsageIds.clear();
    this.pending = [];
    this.paused = false;
    this.killed = false;
    this.turnActive = false;
    this.pendingToolCalls.clear();
    this.lastResult = "";
    this.claudeSessionId = undefined;
    this.status = EVENT_TYPES.notStarted;
    this.agentEvents.emit(this.eventTypes.agentNewTask, { taskId });
  }

  // ----------------------------------------------------------------- logging

  private log(message: string, level: "info" | "warn" | "error" = "info") {
    this.agentEvents.emit(this.eventTypes.agentLog, {
      agentName: this.name,
      message,
      level,
      timestamp: Date.now(),
      taskId: this.taskId,
    });
  }

  private pushMessage(m: Message) {
    this.threads[this.threads.length - 1].push(m);
    this.agentEvents.emit(this.eventTypes.threadUpdate, this.threads[this.threads.length - 1]);
  }


  // ------------------------------------------------------------- process args

  /** CLI args for the claude process (exposed for tests). */
  buildArgs(): string[] {
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", this.opts.permissionMode ?? "bypassPermissions",
    ];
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
      env: buildClaudeEnv(this.opts.auth ?? "subscription"),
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
      this.fail?.(new Error(`Failed to start Claude Code (${bin}): ${err.message}. Install with: npm i -g @anthropic-ai/claude-code`));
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
          this.fail?.(new Error(`Claude Code exited (code ${code}${signal ? `, ${signal}` : ""})${tail ? `: ${tail}` : ""}`));
        }
      }
    });
  }

  private write(line: string) {
    if (!this.child?.stdin?.writable) {
      this.startChild();
    }
    this.child!.stdin!.write(line);
  }

  private sendUser(message: Message) {
    this.turnActive = true;
    this.status = EVENT_TYPES.inProgress;
    this.pushMessage({ role: "user", content: message.content });
    this.write(claudeUserLine(message.content));
  }

  private stopChild() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin?.end(); } catch {}
    const t = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 3000);
    t.unref?.();
    child.once("exit", () => clearTimeout(t));
  }

  // ------------------------------------------------------------- event mapping

  /** Map one normalized runtime event onto Knowhow agent events (public for tests). */
  handleEvent(evt: ExternalRuntimeEvent) {
    switch (evt.kind) {
      case "init": {
        if (evt.sessionId) this.claudeSessionId = evt.sessionId;
        if (evt.model) this.model = evt.model;
        this.runtimeTools = evt.tools;
        this.mcpServers = evt.mcpServers;
        const mcp = evt.mcpServers.map((s) => `${s.name}:${s.status ?? "?"}`).join(", ");
        this.log(`Claude Code session ${evt.sessionId} (model ${evt.model}); ${evt.tools.length} tools${mcp ? `; MCP ${mcp}` : ""}`);
        const failed = evt.mcpServers.filter((s) => s.status && s.status !== "connected");
        if (failed.length) this.log(`MCP servers not connected: ${failed.map((s) => `${s.name} (${s.status})`).join(", ")}`, "warn");
        break;
      }
      case "text":
        this.pushMessage({ role: "assistant", content: evt.text });
        this.agentEvents.emit(this.eventTypes.agentSay, { message: evt.text });
        break;
      case "thinking":
        this.log(`💭 ${evt.text.slice(0, 500)}`);
        break;
      case "tool_use":
        this.pendingToolCalls.set(evt.toolCall.id, evt.toolCall);
        this.pushMessage({ role: "assistant", content: "", tool_calls: [evt.toolCall] });
        this.agentEvents.emit(this.eventTypes.toolCall, { toolCall: evt.toolCall });
        break;
      case "tool_result": {
        const toolCall =
          this.pendingToolCalls.get(evt.toolCallId) ??
          ({ id: evt.toolCallId, type: "function", function: { name: "unknown", arguments: "{}" } } as ToolCall);
        this.pendingToolCalls.delete(evt.toolCallId);
        const content = evt.isError ? `Error: ${evt.content}` : evt.content;
        this.pushMessage({ role: "tool", tool_call_id: evt.toolCallId, name: toolCall.function.name, content });
        this.agentEvents.emit(this.eventTypes.toolUsed, { toolCall, functionResp: content });
        break;
      }
      case "usage":
        this.addUsage(evt.usage);
        break;
      case "result":
        this.onResult(evt);
        break;
      default:
        break;
    }
  }

  private addUsage(u: ExternalUsage) {
    if (u.messageId) {
      if (this.seenUsageIds.has(u.messageId)) return;
      this.seenUsageIds.add(u.messageId);
    }
    this.usage.totalInputTokens += u.inputTokens;
    this.usage.totalOutputTokens += u.outputTokens;
    this.usage.totalCacheReadTokens += u.cacheReadTokens;
    this.usage.totalCacheWriteTokens += u.cacheWriteTokens;
    this.agentEvents.emit(this.eventTypes.tokenUsage, {
      timestamp: Date.now(),
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheWriteTokens: u.cacheWriteTokens,
      ...this.usage,
    });
  }

  private onResult(evt: Extract<ExternalRuntimeEvent, { kind: "result" }>) {
    this.turnActive = false;
    if (evt.sessionId) this.claudeSessionId = evt.sessionId;
    if (typeof evt.costUsd === "number") {
      // total_cost_usd is cumulative for the current claude process
      this.totalCostUsd = this.baseCostUsd + evt.costUsd;
      this.agentEvents.emit(this.eventTypes.costUpdate, this.totalCostUsd);
    }
    this.lastResult = evt.result || (evt.isError ? `Claude Code error: ${evt.subtype ?? "unknown"}` : this.lastResult);
    if (evt.isError) this.log(`Claude Code turn ended with ${evt.subtype}: ${evt.result}`, "warn");
    this.agentEvents.emit(this.eventTypes.threadUpdate, this.threads[this.threads.length - 1]);
    void this.afterTurn();
  }

  private async afterTurn() {
    if (this.killed) return this.complete(this.lastResult);
    if (this.maxSpendUsd != null && this.totalCostUsd >= this.maxSpendUsd) {
      this.log(`Spend limit $${this.maxSpendUsd} reached ($${this.totalCostUsd.toFixed(4)})`, "warn");
      return this.complete(this.lastResult);
    }
    while (this.paused && !this.killed) {
      await new Promise((r) => this.agentEvents.once(this.eventTypes.unpause, r));
    }
    if (this.killed) return this.complete(this.lastResult);
    const next = this.pending.shift();
    if (next) return this.sendUser(next);
    this.complete(this.lastResult);
  }

  private complete(result: string) {
    if (!this.finish) return;
    const finish = this.finish;
    this.finish = null;
    this.fail = null;
    if (this.runTimer) clearTimeout(this.runTimer);
    this.runTimer = null;
    this.stopChild();
    this.baseCostUsd = this.totalCostUsd;
    if (this.mcpConfigPath) {
      try { fs.unlinkSync(this.mcpConfigPath); } catch {}
      this.mcpConfigPath = null;
    }
    if (this.status !== EVENT_TYPES.kill) this.status = EVENT_TYPES.done;
    this.agentEvents.emit(this.eventTypes.done, result);
    finish(result);
  }

  // ------------------------------------------------------------------ run API

  async call(userInput: string | any, messages: Message[] = []): Promise<string> {
    if (this.finish) throw new Error(`${this.name} is already running`);
    this.killed = false;
    let content: Message["content"] = userInput;
    if (Array.isArray(messages) && messages.length && !this.claudeSessionId) {
      // resumed/forked Knowhow task: replay prior history as context
      const history = historyAsContext(messages.slice(0, -1));
      const text = typeof userInput === "string" ? userInput : JSON.stringify(userInput);
      if (history) content = `<previous_conversation>\n${history}\n</previous_conversation>\n\n${text}`;
    }
    return new Promise<string>((resolve, reject) => {
      this.finish = resolve;
      this.fail = (err) => {
        this.finish = null;
        this.fail = null;
        if (this.runTimer) clearTimeout(this.runTimer);
        this.stopChild();
        this.log(err.message, "error");
        this.status = EVENT_TYPES.done;
        this.agentEvents.emit(this.eventTypes.done, `Error: ${err.message}`);
        reject(err);
      };
      if (this.maxRunTimeMs) {
        this.runTimer = setTimeout(() => {
          this.log(`Max run time ${this.maxRunTimeMs}ms reached, stopping`, "warn");
          void this.kill();
        }, this.maxRunTimeMs);
        this.runTimer.unref?.();
      }
      try {
        this.sendUser({ role: "user", content });
      } catch (e: any) {
        this.fail(e);
      }
    });
  }

  addPendingUserMessage(message: Message) {
    if (this.pending.some((m) => m.content === message.content)) return;
    this.agentEvents.emit(this.eventTypes.userSay, message.content);
    // Between turns (or before start) with a live process: send right away.
    if (this.finish && !this.turnActive && !this.paused) {
      this.sendUser(message);
      return;
    }
    this.pending.push(message);
  }

  interrupt(message?: string) {
    if (message && message !== "User interrupted this action you were waiting on") {
      this.addPendingUserMessage({ role: "user", content: message });
    }
    if (this.turnActive && this.child?.stdin?.writable) {
      this.log("Interrupting Claude Code turn");
      this.child.stdin.write(claudeInterruptLine(randomUUID()));
    }
  }

  /** Pause holds queued input at the next turn boundary; Claude Code itself cannot be paused mid-turn. */
  pause() {
    this.paused = true;
    this.status = EVENT_TYPES.pause;
    this.agentEvents.emit(this.eventTypes.pause, this);
  }

  unpause() {
    this.paused = false;
    this.status = EVENT_TYPES.inProgress;
    this.agentEvents.emit(this.eventTypes.unpause, this);
  }

  async kill() {
    if (this.killed || this.status === EVENT_TYPES.done) return;
    this.killed = true;
    this.status = EVENT_TYPES.kill;
    this.agentEvents.emit(this.eventTypes.kill, this);
    if (this.paused) this.agentEvents.emit(this.eventTypes.unpause, this);
    if (this.turnActive && this.child?.stdin?.writable) {
      this.child.stdin.write(claudeInterruptLine(randomUUID()));
      // give it a moment to emit a result, then force it
      const t = setTimeout(() => this.complete(this.lastResult || "Killed"), 5000);
      t.unref?.();
    } else {
      this.complete(this.lastResult || "Killed");
    }
  }
}
