/**
 * ExternalCliAgent: shared base for "external runtime" agents — agents whose
 * loop runs in another program (Claude Code over stream-json, Codex / Gemini /
 * any ACP agent over the Agent Client Protocol, ...).
 *
 * It implements the duck-typed IAgent surface AgentSession / AgentModule use
 * (agentEvents + eventTypes, call/newTask/pause/kill/interrupt,
 * addPendingUserMessage, getThreads/getTotalCostUsd/...) and maps normalized
 * ExternalRuntimeEvents onto Knowhow agent events, so the CLI renderer, fs/web
 * channels, task registry and `knowhow agent --agent-name X` work unchanged.
 *
 * Subclasses only implement the transport:
 *   - startTurn(message)    send one user turn (start the process if needed)
 *   - interruptTurn()       ask the runtime to stop the current turn
 *   - stopTransport()       shut the process down
 *   - isTransportLive()     whether interruptTurn can reach the runtime
 * and feed events back through handleEvent(). A turn ends with a `result`
 * event; transport failures call this.failRun(err).
 */
import { EventService } from "../../services/EventService";
import { MessageProcessor } from "../../services/MessageProcessor";
import { ToolsService } from "../../services/Tools";
import { Message, ToolCall } from "../../clients/types";
import { IAgent } from "../interface";
import { ExternalRateLimit, ExternalRuntimeEvent, ExternalUsage, historyAsContext } from "./claudeStream";

export const EXTERNAL_AGENT_EVENT_TYPES = {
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
  /** Payload: ExternalUsageSummary (cumulative; unknown fields omitted). */
  externalUsage: "agent:externalUsage",
};
const EVENT_TYPES = EXTERNAL_AGENT_EVENT_TYPES;

export interface ExternalCliAgentBaseOptions {
  name?: string;
  description?: string;
  model?: string;
}

/**
 * Cumulative usage/metadata snapshot for one external-runtime task. Unknown
 * fields are OMITTED (unknown != zero). Token counts for a running turn are
 * assistant-event estimates ("partial"); a turn's result usage replaces its
 * estimate ("final"). `reasoningTokens` is a subset of outputTokens and
 * `cacheReadTokens`/`cacheWriteTokens` are separate from inputTokens, so
 * consumers must not add them to each other.
 */
export interface ExternalUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** Context window occupancy (not billed tokens). */
  contextUsed?: number;
  contextSize?: number;
  /** Provider-reported cumulative cost for this task, USD only. */
  costUsd?: number;
  /** Where the numbers come from, e.g. "claude-code:stream-json", "acp:usage_update". */
  source: string;
  completeness: "none" | "partial" | "final";
  /** Sanitized latest rate-limit observation per bucket (only when the runtime emits them). */
  rateLimits?: ExternalRateLimit[];
}

/** Non-secret description of how/what actually ran. */
export interface ExternalRuntimeMetadata {
  runtime: string;
  label: string;
  adapter: string;
  model?: string;
  sessionId?: string;
  permissionMode?: string;
  /** true when started with hardened defaults (explicit runtime selection). */
  safeDefaults: boolean;
  /** adapter-specific non-secret extras, e.g. agentInfo name/version */
  [extra: string]: unknown;
}

export abstract class ExternalCliAgent implements IAgent {
  name: string;
  description: string;
  eventTypes = { ...EVENT_TYPES };
  agentEvents = new EventService();
  /** Stub tool surface so setupAgent's askHuman override etc. still work. */
  tools = new ToolsService();
  messageProcessor = new MessageProcessor();
  /** Runtime session id (resume handle), set from `init` / `result` events. */
  runtimeSessionId: string | undefined;
  /** Tools / MCP servers reported by the runtime at init. */
  runtimeTools: string[] = [];
  mcpServers: { name: string; status?: string }[] = [];

  // Configured model aliases are not confirmation from the running harness.
  private reportedModel?: string;
  getReportedModel() { return this.reportedModel; }
  protected model: string;
  protected abstract readonly provider: string;
  /** Human label for logs, e.g. "Claude Code" / "Codex (ACP)". */
  protected abstract readonly runtimeLabel: string;

  protected threads: Message[][] = [[]];
  protected totalCostUsd = 0;
  /** Cost of previous runtime processes in this task (result costs are per-process cumulative). */
  protected baseCostUsd = 0;
  protected usage = { totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0 };
  protected seenUsageIds = new Set<string>();
  /** Reasoning tokens; undefined until a runtime reports them (unknown != 0). */
  protected reasoningTokens: number | undefined;
  /** Assistant-event usage accrued in the current turn, replaced by result usage. */
  private turnEstimate = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: undefined as number | undefined };
  private usageSeen = false;
  private turnFinal = false;
  protected costSeen = false;
  protected contextUsed: number | undefined;
  protected contextSize: number | undefined;
  protected rateLimits = new Map<string, ExternalRateLimit>();
  /** Short source label for usage numbers; subclasses set it. */
  protected usageSource = "unknown";
  protected safeDefaults = false;
  protected pending: Message[] = [];
  protected paused = false;
  protected killed = false;
  protected turnActive = false;
  protected taskId: string | undefined;
  protected parentTaskId: string | null = null;
  protected status: string = EVENT_TYPES.notStarted;
  protected maxSpendUsd: number | null = null;
  protected maxRunTimeMs: number | null = null;
  protected runTimer: NodeJS.Timeout | null = null;
  protected pendingToolCalls = new Map<string, ToolCall>();
  protected lastResult = "";
  protected finish: ((r: string) => void) | null = null;
  protected fail: ((e: Error) => void) | null = null;

  constructor(opts: ExternalCliAgentBaseOptions, defaults: { name: string; description: string }) {
    this.name = opts.name ?? defaults.name;
    this.description = opts.description ?? defaults.description;
    this.model = opts.model ?? "";
    this.agentEvents.setMaxListeners?.(100);
  }

  // --------------------------------------------------------- transport hooks

  /** Send one user turn to the runtime, starting it if needed. May throw. */
  protected abstract startTurn(message: Message): void;
  /** Ask the runtime to end the current turn (it should still emit a result). */
  protected abstract interruptTurn(): void;
  /** Stop the runtime process / connection. Must be idempotent. */
  protected abstract stopTransport(): void;
  /** Whether interruptTurn() can currently reach the runtime. */
  protected abstract isTransportLive(): boolean;
  /**
   * Called when a run completes successfully. Default: stop the transport
   * (runtimes that can resume a session by id restart on the next call).
   */
  protected releaseTransport(): void { this.stopTransport(); }
  /** Called when a run completes (after releaseTransport); clean temp files etc. */
  protected onRunComplete(): void {}
  /** Called from newTask() to reset subclass state. */
  protected onNewTask(): void {}

  // ---------------------------------------------------------------- config API

  getModel() { return this.model; }
  setModel(model: string) { if (model) this.model = model; }
  getProvider() { return this.provider; }
  setProvider(_provider: string) { /* fixed by the runtime */ }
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
    // External runtimes compact themselves; forward as a slash command on the next turn.
    this.addPendingUserMessage({ role: "user", content: "/compact" });
  }

  getThreads() { return this.threads; }
  getTotalCostUsd() { return this.totalCostUsd; }
  getTokenUsage() { return { ...this.usage }; }
  /** Cumulative usage snapshot for sync/UI; unknown fields omitted. */
  getExternalUsage(): ExternalUsageSummary {
    const s: ExternalUsageSummary = {
      source: this.usageSource,
      completeness: !this.usageSeen && !this.costSeen ? "none" : this.turnFinal && !this.turnActive ? "final" : "partial",
    };
    if (this.usageSeen) {
      s.inputTokens = this.usage.totalInputTokens;
      s.outputTokens = this.usage.totalOutputTokens;
      s.cacheReadTokens = this.usage.totalCacheReadTokens;
      s.cacheWriteTokens = this.usage.totalCacheWriteTokens;
      if (this.reasoningTokens !== undefined) s.reasoningTokens = this.reasoningTokens;
    }
    if (this.contextUsed !== undefined) s.contextUsed = this.contextUsed;
    if (this.contextSize !== undefined) s.contextSize = this.contextSize;
    if (this.costSeen) s.costUsd = this.totalCostUsd;
    if (this.rateLimits.size) s.rateLimits = [...this.rateLimits.values()];
    return s;
  }

  /** Extra non-secret fields for getRuntimeMetadata(); subclasses override. */
  protected describeRuntimeExtras(): Record<string, unknown> { return {}; }

  /** Non-secret facts about what actually ran (runtime/adapter/model/session). */
  getRuntimeMetadata(): ExternalRuntimeMetadata {
    return {
      runtime: this.provider,
      label: this.runtimeLabel,
      adapter: this.constructor.name,
      model: this.model || undefined,
      sessionId: this.runtimeSessionId,
      safeDefaults: this.safeDefaults,
      ...this.describeRuntimeExtras(),
    };
  }

  protected emitExternalUsage() {
    this.agentEvents.emit(this.eventTypes.externalUsage, this.getExternalUsage());
  }

  getPendingUserMessageCount() { return this.pending.length; }
  getStatus() { return this.status; }

  newTask(taskId?: string) {
    this.stopTransport();
    this.taskId = taskId;
    this.threads = [[]];
    this.totalCostUsd = 0;
    this.baseCostUsd = 0;
    this.usage = { totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0 };
    this.seenUsageIds.clear();
    this.reasoningTokens = undefined;
    this.turnEstimate = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: undefined };
    this.usageSeen = false;
    this.turnFinal = false;
    this.costSeen = false;
    this.contextUsed = undefined;
    this.contextSize = undefined;
    this.rateLimits.clear();
    this.pending = [];
    this.paused = false;
    this.killed = false;
    this.turnActive = false;
    this.pendingToolCalls.clear();
    this.lastResult = "";
    this.runtimeSessionId = undefined;
    this.status = EVENT_TYPES.notStarted;
    this.onNewTask();
    this.agentEvents.emit(this.eventTypes.agentNewTask, { taskId });
  }

  // ----------------------------------------------------------------- logging

  protected log(message: string, level: "info" | "warn" | "error" = "info") {
    this.agentEvents.emit(this.eventTypes.agentLog, {
      agentName: this.name,
      message,
      level,
      timestamp: Date.now(),
      taskId: this.taskId,
    });
  }

  protected pushMessage(m: Message) {
    this.threads[this.threads.length - 1].push(m);
    this.agentEvents.emit(this.eventTypes.threadUpdate, this.threads[this.threads.length - 1]);
  }

  protected sendUser(message: Message) {
    this.turnActive = true;
    this.turnFinal = false;
    this.turnEstimate = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: undefined };
    this.status = EVENT_TYPES.inProgress;
    this.pushMessage({ role: "user", content: message.content });
    this.startTurn(message);
  }

  // ------------------------------------------------------------- event mapping

  /** Map one normalized runtime event onto Knowhow agent events (public for tests). */
  handleEvent(evt: ExternalRuntimeEvent) {
    switch (evt.kind) {
      case "init": {
        if (evt.sessionId) this.runtimeSessionId = evt.sessionId;
        this.reportedModel = evt.model || undefined;
        if (evt.model) this.model = evt.model;
        if (evt.tools?.length) this.runtimeTools = evt.tools;
        if (evt.mcpServers?.length) this.mcpServers = evt.mcpServers;
        const mcp = (evt.mcpServers ?? []).map((s) => `${s.name}:${s.status ?? "?"}`).join(", ");
        this.log(
          `${this.runtimeLabel} session ${evt.sessionId}${evt.model ? ` (model ${evt.model})` : ""}; ${evt.tools?.length ?? 0} tools${mcp ? `; MCP ${mcp}` : ""}`
        );
        const failed = (evt.mcpServers ?? []).filter((s) => s.status && s.status !== "connected");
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
      case "rate_limit":
        this.rateLimits.set(evt.rateLimit.bucketId, evt.rateLimit);
        this.emitExternalUsage();
        break;
      case "result":
        this.onResult(evt);
        break;
      default:
        break;
    }
  }

  protected addUsage(u: ExternalUsage) {
    if (u.messageId) {
      if (this.seenUsageIds.has(u.messageId)) return;
      this.seenUsageIds.add(u.messageId);
    }
    this.usage.totalInputTokens += u.inputTokens;
    this.usage.totalOutputTokens += u.outputTokens;
    this.usage.totalCacheReadTokens += u.cacheReadTokens;
    this.usage.totalCacheWriteTokens += u.cacheWriteTokens;
    this.usageSeen = true;
    const te = this.turnEstimate;
    te.input += u.inputTokens;
    te.output += u.outputTokens;
    te.cacheRead += u.cacheReadTokens;
    te.cacheWrite += u.cacheWriteTokens;
    if (u.reasoningTokens !== undefined) {
      this.reasoningTokens = (this.reasoningTokens ?? 0) + u.reasoningTokens;
      te.reasoning = (te.reasoning ?? 0) + u.reasoningTokens;
    }
    this.agentEvents.emit(this.eventTypes.tokenUsage, {
      timestamp: Date.now(),
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheWriteTokens: u.cacheWriteTokens,
      ...this.usage,
    });
    this.emitExternalUsage();
  }

  /**
   * Replace this turn's assistant-event estimate with the runtime's
   * authoritative per-turn usage (e.g. Claude `result.usage`). Assistant events
   * carry partial output counts, so the final figure is authoritative.
   */
  protected applyFinalTurnUsage(u: ExternalUsage) {
    const te = this.turnEstimate;
    this.usage.totalInputTokens += u.inputTokens - te.input;
    this.usage.totalOutputTokens += u.outputTokens - te.output;
    this.usage.totalCacheReadTokens += u.cacheReadTokens - te.cacheRead;
    this.usage.totalCacheWriteTokens += u.cacheWriteTokens - te.cacheWrite;
    if (u.reasoningTokens !== undefined) {
      this.reasoningTokens = (this.reasoningTokens ?? 0) - (te.reasoning ?? 0) + u.reasoningTokens;
    }
    this.turnEstimate = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: undefined };
    this.usageSeen = true;
    this.turnFinal = true;
    this.agentEvents.emit(this.eventTypes.tokenUsage, { timestamp: Date.now(), ...this.usage });
  }

  /** Context-window occupancy reported by the runtime (not billed tokens). */
  protected setContextUsage(used?: number, size?: number) {
    if (typeof used === "number" && Number.isFinite(used) && used >= 0) this.contextUsed = used;
    if (typeof size === "number" && Number.isFinite(size) && size >= 0) this.contextSize = size;
    this.emitExternalUsage();
  }

  /** Update cumulative cost (cost is cumulative for the current runtime process). */
  protected setProcessCost(costUsd: number, baseUsd = this.baseCostUsd) {
    if (!Number.isFinite(costUsd) || costUsd < 0) return;
    this.costSeen = true;
    this.totalCostUsd = baseUsd + costUsd;
    this.agentEvents.emit(this.eventTypes.costUpdate, this.totalCostUsd);
    this.emitExternalUsage();
  }

  protected onResult(evt: Extract<ExternalRuntimeEvent, { kind: "result" }>) {
    this.turnActive = false;
    if (evt.sessionId) this.runtimeSessionId = evt.sessionId;
    if (evt.usage) this.applyFinalTurnUsage(evt.usage);
    if (typeof evt.costUsd === "number") this.setProcessCost(evt.costUsd);
    this.emitExternalUsage();
    this.lastResult = evt.result || (evt.isError ? `${this.runtimeLabel} error: ${evt.subtype ?? "unknown"}` : this.lastResult);
    if (evt.isError) this.log(`${this.runtimeLabel} turn ended with ${evt.subtype}: ${evt.result}`, "warn");
    this.agentEvents.emit(this.eventTypes.threadUpdate, this.threads[this.threads.length - 1]);
    void this.afterTurn();
  }

  protected async afterTurn() {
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
    if (next) {
      try {
        return this.sendUser(next);
      } catch (e: any) {
        return this.failRun(e);
      }
    }
    this.complete(this.lastResult);
  }

  protected complete(result: string) {
    if (!this.finish) return;
    const finish = this.finish;
    this.finish = null;
    this.fail = null;
    if (this.runTimer) clearTimeout(this.runTimer);
    this.runTimer = null;
    this.releaseTransport();
    this.baseCostUsd = this.totalCostUsd;
    this.onRunComplete();
    if (this.status !== EVENT_TYPES.kill) this.status = EVENT_TYPES.done;
    this.agentEvents.emit(this.eventTypes.done, result);
    finish(result);
  }

  /** Fail the current run (transport error). No-op when not running. */
  protected failRun(err: Error) {
    this.fail?.(err);
  }

  /** Whether a call() is in progress. */
  get running() {
    return !!this.finish;
  }

  // ------------------------------------------------------------------ run API

  /** Prefix the first prompt of a resumed/forked Knowhow task with prior history. */
  protected withHistory(userInput: any, messages: Message[]): Message["content"] {
    if (Array.isArray(messages) && messages.length && !this.runtimeSessionId) {
      const history = historyAsContext(messages.slice(0, -1));
      const text = typeof userInput === "string" ? userInput : JSON.stringify(userInput);
      if (history) return `<previous_conversation>\n${history}\n</previous_conversation>\n\n${text}`;
    }
    return userInput;
  }

  async call(userInput: string | any, messages: Message[] = []): Promise<string> {
    if (this.finish) throw new Error(`${this.name} is already running`);
    this.killed = false;
    const content = this.withHistory(userInput, messages);
    return new Promise<string>((resolve, reject) => {
      this.finish = resolve;
      this.fail = (err) => {
        this.finish = null;
        this.fail = null;
        if (this.runTimer) clearTimeout(this.runTimer);
        this.runTimer = null;
        this.turnActive = false;
        this.stopTransport();
        this.onRunComplete();
        this.log(err.message, "error");
        this.status = EVENT_TYPES.done;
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
        this.failRun(e);
      }
    });
  }

  addPendingUserMessage(message: Message) {
    if (this.pending.some((m) => m.content === message.content)) return;
    this.agentEvents.emit(this.eventTypes.userSay, message.content);
    // Between turns (or before start) with a live run: send right away.
    if (this.finish && !this.turnActive && !this.paused) {
      try {
        this.sendUser(message);
      } catch (e: any) {
        this.failRun(e);
      }
      return;
    }
    this.pending.push(message);
  }

  interrupt(message?: string) {
    if (message && message !== "User interrupted this action you were waiting on") {
      this.addPendingUserMessage({ role: "user", content: message });
    }
    if (this.turnActive && this.isTransportLive()) {
      this.log(`Interrupting ${this.runtimeLabel} turn`);
      this.interruptTurn();
    }
  }

  /** Pause holds queued input at the next turn boundary; the runtime itself cannot be paused mid-turn. */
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
    if (this.turnActive && this.isTransportLive()) {
      this.interruptTurn();
      // give it a moment to emit a result, then force it
      const t = setTimeout(() => this.complete(this.lastResult || "Killed"), 5000);
      t.unref?.();
    } else {
      this.complete(this.lastResult || "Killed");
    }
  }
}
