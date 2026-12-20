/**
 * AgentTaskService — one place that knows about agent *tasks*, wherever they live:
 *
 *  - in-memory: live agent handles registered by the runtime (`register`),
 *  - persisted: `.knowhow/processes/agents/<taskId>/` (metadata.json / input.txt),
 *  - remote: backend-synced tasks (`remote:<uuid>` or a bare UUID with no local dir).
 *
 * It owns the routing behind the standard orchestration tools (sendAgentMessage,
 * replyToParent, waitForAgentCompleted, listAgents) and a cheap status lookup
 * (`getStatus` / `subscribe`) used by observation tools. The tool files are thin
 * wrappers around the exported `agentTasks` singleton.
 *
 * Import hygiene: this module only statically imports leaf-ish modules
 * (agentTaskIndex, inputStream, RemoteTaskLink). RemoteWorkers (which itself
 * imports a helper from the tools) is always loaded lazily.
 */
import * as fs from "fs";
import * as path from "path";
import { appendInput, readInputBatch } from "./stateful/channels/inputStream";
import { readLocalRemoteTaskId } from "./RemoteTaskLink";
import {
  AgentTaskSummary,
  ListAgentTasksOptions,
  TERMINAL_STATUSES as INDEX_TERMINAL,
  formatElapsed,
  getAgentStatus,
  listAgentTasks,
  loadAgentMeta,
} from "./agentTaskIndex";

/** Resolve the agents dir lazily so tests (and cwd changes) are respected. */
function agentsDir(): string {
  return path.join(process.cwd(), ".knowhow", "processes", "agents");
}

const TERMINAL = new Set<string>(INDEX_TERMINAL);

/** Child statuses meaning "blocked, probably needs the parent's attention". */
const ATTENTION = new Set([
  "waiting",
  "paused",
  "pausing",
  "needs-approval",
  "needs_approval",
  "needsApproval",
  "awaiting-approval",
  "awaiting_approval",
  "awaiting-input",
  "awaiting_input",
  "input-required",
  "input_required",
]);

/** How long a terminal snapshot is remembered after `unregister`. */
const SNAPSHOT_TTL_MS = 10 * 60 * 1000;

export type WaitReason =
  | "completed"
  | "timeout"
  | "pending_message"
  | "child_status"
  | "user_interrupt";

export type AgentTaskLocation = "memory" | "disk" | "remote" | "unknown";

export interface AgentTaskStatus {
  taskId: string;
  status: string;
  terminal: boolean;
  /** Blocked/waiting: the observer probably wants to look at it. */
  attention: boolean;
  location: AgentTaskLocation;
  /** True when a live in-memory handle is registered for the task. */
  live: boolean;
  agentName?: string;
  parentTaskId?: string;
  costUsd: number;
  finalAnswer?: string;
  artifacts?: string[];
  error?: string;
  lastUpdate?: string;
}

/** The slice of an agent the service uses. BaseAgent / interactive handles satisfy it. */
export interface LiveAgent {
  name?: string;
  parentTaskId?: string | null;
  getParentTaskId?(): string | null | undefined;
  addPendingUserMessage?(message: { role: "user"; content: any }): void;
  interrupt?(message?: string): void;
  hasPendingMessages?(): boolean;
  peekPendingMessages?(): any[];
  [key: string]: any;
}

export interface RegisterOptions {
  parentTaskId?: string;
  agentName?: string;
  status?: string;
}

export interface StatusPatch {
  costUsd?: number;
  finalAnswer?: string;
  error?: string;
  artifacts?: string[];
}

interface LiveEntry {
  taskId: string;
  agent: LiveAgent;
  parentTaskId?: string;
  agentName?: string;
  status: string;
  startTime: string;
  lastUpdate: string;
  costUsd: number;
  finalAnswer?: string;
  error?: string;
  artifacts?: string[];
}

export type StatusListener = (status: AgentTaskStatus) => void;

/** Caller context threaded in by ToolsService.callTool (loosely typed on purpose). */
export type TaskCallContext = {
  taskId?: string;
  parentTaskId?: string;
  caller?: any;
  signal?: AbortSignal;
  [key: string]: any;
};

export interface SendMessageParams {
  taskId: string;
  message: string;
  from?: string;
  poke?: boolean;
  _ctx?: TaskCallContext;
}

export interface WaitForCompletedParams {
  taskId?: string;
  taskIds?: string[];
  interruptOnMessages?: boolean;
  interruptOnChildStatus?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  remote?: boolean;
  dirGraceMs?: number;
  _ctx?: TaskCallContext;
}

export interface ListParams {
  all?: boolean;
  parentTaskId?: string;
  siblings?: boolean;
  status?: string;
  limit?: number;
  _ctx?: TaskCallContext;
}

export interface AgentTaskResult {
  taskId: string;
  taskIds?: string[];
  statuses?: Record<string, string>;
  reason?: WaitReason;
  interrupted?: boolean;
  hint?: string;
  status: string;
  costUsd: number;
  finalAnswer?: string;
  artifacts?: string[];
  elapsedMs?: number;
  timedOut?: boolean;
  error?: string;
  remote?: boolean;
}

/** Extract the last assistant message from a thread as a fallback finalAnswer. */
export function lastAssistantText(threads: any): string | undefined {
  if (!threads) return undefined;
  let messages: any[] = [];
  if (Array.isArray(threads)) {
    if (threads.length && Array.isArray(threads[0])) {
      messages = threads.flat();
    } else {
      messages = threads;
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant") {
      if (typeof msg.content === "string" && msg.content.trim()) {
        return msg.content.trim();
      }
      if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((c: any) => c?.type === "text")
          .map((c: any) => c.text)
          .join("\n")
          .trim();
        if (text) return text;
      }
    }
  }
  return undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

function metaPid(meta: any | null): number | undefined {
  const pid = meta?.pid ?? meta?.processId;
  return typeof pid === "number" ? pid : undefined;
}

/** Sleep that wakes immediately when the abort signal fires. */
function sleepOrAbort(ms: number, signal?: AbortSignal, wake?: Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    wake?.then(done, done);
  });
}

const INTERRUPT_HINTS: Record<string, string> = {
  pending_message:
    "You have a new incoming message (see your next turn). Handle it, then call waitForAgentCompleted again if you still need to wait for the child.",
  child_status:
    "A child is waiting/paused and may need your attention (e.g. sendAgentMessage to it). Handle it, then call waitForAgentCompleted again (pass interruptOnChildStatus:false to keep waiting through a waiting/paused child).",
  user_interrupt:
    "The wait was interrupted by the user. Call waitForAgentCompleted again if you still need to wait for the child.",
};

function callerTaskId(ctx?: TaskCallContext): string | undefined {
  return ctx?.taskId ?? ctx?.caller?.currentTaskId ?? undefined;
}


function readMeta(taskId: string): any | null {
  try {
    const metaPath = path.join(agentsDir(), taskId, "metadata.json");
    if (!fs.existsSync(metaPath)) return null;
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}

function readStatusFile(taskId: string): string | null {
  try {
    const statusPath = path.join(agentsDir(), taskId, "status.txt");
    if (!fs.existsSync(statusPath)) return null;
    return fs.readFileSync(statusPath, "utf8").trim();
  } catch {
    return null;
  }
}

/** metadata.status is canonical; status.txt a fallback; inProgress:false => completed. */
function resolveDiskStatus(meta: any | null, statusFile: string | null): string {
  if (meta?.status) return meta.status;
  if (statusFile) return statusFile;
  if (meta && meta.inProgress === false) return "completed";
  return "unknown";
}

async function remoteMod() {
  return import("./RemoteWorkers");
}

export class AgentTaskService {
  private live = new Map<string, LiveEntry>();
  private snapshots = new Map<string, { status: AgentTaskStatus; expires: number }>();
  private listeners = new Map<string, Set<StatusListener>>();
  private anyListeners = new Set<StatusListener>();

  // ── status helpers ───────────────────────────────────────────────────────

  isTerminal(status: string | undefined): boolean {
    return !!status && TERMINAL.has(status);
  }

  isAttention(status: string | undefined): boolean {
    return !!status && ATTENTION.has(status);
  }

  // ── live registry ────────────────────────────────────────────────────────

  /**
   * Register a live in-memory agent for `taskId`. Returns an unregister function.
   * Re-registering the same taskId replaces the handle but keeps prior status/cost.
   */
  register(taskId: string, agent: LiveAgent, opts: RegisterOptions = {}): () => void {
    if (!taskId) return () => undefined;
    const now = new Date().toISOString();
    const prev = this.live.get(taskId);
    const parentTaskId =
      opts.parentTaskId ??
      prev?.parentTaskId ??
      agent?.getParentTaskId?.() ??
      agent?.parentTaskId ??
      undefined;
    const entry: LiveEntry = {
      taskId,
      agent,
      parentTaskId: parentTaskId || undefined,
      agentName: opts.agentName ?? prev?.agentName ?? agent?.name,
      status: opts.status ?? prev?.status ?? "running",
      startTime: prev?.startTime ?? now,
      lastUpdate: now,
      costUsd: prev?.costUsd ?? 0,
      finalAnswer: prev?.finalAnswer,
      error: prev?.error,
      artifacts: prev?.artifacts,
    };
    this.live.set(taskId, entry);
    this.snapshots.delete(taskId);
    this.emit(taskId);
    return () => {
      // only unregister if the handle is still ours (a newer registration wins)
      if (this.live.get(taskId)?.agent === agent) this.unregister(taskId);
    };
  }

  /**
   * Drop the live handle. A terminal status already recorded is PRESERVED (kept as
   * a snapshot for ~10 min so waiters/observers still resolve). `finalStatus` is only
   * applied when the entry has no terminal status yet; with neither, the persisted
   * record (disk/remote) becomes the source of truth.
   */
  unregister(taskId: string, finalStatus?: string, patch: StatusPatch = {}): void {
    const entry = this.live.get(taskId);
    if (!entry) return;
    if (!this.isTerminal(entry.status) && finalStatus) {
      this.applyStatus(entry, finalStatus, patch);
    } else if (Object.keys(patch).length) {
      this.applyPatch(entry, patch);
    }
    const terminal = this.isTerminal(entry.status);
    this.live.delete(taskId);
    if (terminal) {
      this.pruneSnapshots();
      // Bound churn as well as age. Map iteration is oldest insertion first.
      if (this.snapshots.size >= 1024) {
        this.snapshots.delete(this.snapshots.keys().next().value!);
      }
      this.snapshots.set(taskId, {
        status: { ...this.toStatus(entry, false), live: false },
        expires: Date.now() + SNAPSHOT_TTL_MS,
      });
    }
    this.emit(taskId);
  }

  /** Update a registered task's status (and optionally cost/answer/error). */
  updateStatus(taskId: string, status: string, patch: StatusPatch = {}): void {
    const entry = this.live.get(taskId);
    if (!entry) {
      // Allow late terminal updates after unregister (keeps the snapshot current).
      const snap = this.snapshots.get(taskId);
      if (snap && !this.isTerminal(snap.status.status)) return;
      if (snap) {
        snap.status = { ...snap.status, ...this.cleanPatch(patch), lastUpdate: new Date().toISOString() };
        this.emit(taskId);
      }
      return;
    }
    this.applyStatus(entry, status, patch);
    this.emit(taskId);
  }

  getLive(taskId: string): { taskId: string; agent: LiveAgent; status: string; parentTaskId?: string; agentName?: string } | undefined {
    const e = this.live.get(taskId);
    return e
      ? { taskId, agent: e.agent, status: e.status, parentTaskId: e.parentTaskId, agentName: e.agentName }
      : undefined;
  }

  listLive(): AgentTaskStatus[] {
    return Array.from(this.live.values()).map((e) => this.toStatus(e, true));
  }

  /** Test helper: forget everything. */
  clear(): void {
    this.live.clear();
    this.snapshots.clear();
    this.listeners.clear();
    this.anyListeners.clear();
  }

  private cleanPatch(patch: StatusPatch): StatusPatch {
    const out: StatusPatch = {};
    if (typeof patch.costUsd === "number") out.costUsd = patch.costUsd;
    if (patch.finalAnswer !== undefined) out.finalAnswer = patch.finalAnswer;
    if (patch.error !== undefined) out.error = patch.error;
    if (patch.artifacts !== undefined) out.artifacts = patch.artifacts;
    return out;
  }

  private applyPatch(entry: LiveEntry, patch: StatusPatch) {
    Object.assign(entry, this.cleanPatch(patch));
    entry.lastUpdate = new Date().toISOString();
  }

  private applyStatus(entry: LiveEntry, status: string, patch: StatusPatch) {
    // A terminal status is sticky: late "running"/"paused" updates must not revive it.
    if (!(this.isTerminal(entry.status) && !this.isTerminal(status))) {
      entry.status = status;
    }
    this.applyPatch(entry, patch);
  }

  private pruneSnapshots() {
    const now = Date.now();
    for (const [id, s] of this.snapshots) {
      if (s.expires <= now) this.snapshots.delete(id);
    }
  }

  private toStatus(e: LiveEntry, live: boolean): AgentTaskStatus {
    return {
      taskId: e.taskId,
      status: e.status,
      terminal: this.isTerminal(e.status),
      attention: this.isAttention(e.status),
      location: "memory",
      live,
      agentName: e.agentName,
      parentTaskId: e.parentTaskId,
      costUsd: e.costUsd,
      finalAnswer: e.finalAnswer,
      artifacts: e.artifacts,
      error: e.error,
      lastUpdate: e.lastUpdate,
    };
  }

  // ── observation ──────────────────────────────────────────────────────────

  /** Snapshot of live status (memory first, then persisted). Sync, local only, never throws. */
  getStatus(taskId: string): AgentTaskStatus {
    try {
      if (!isSafeTaskId(taskId)) throw new Error("invalid taskId");
      const e = this.live.get(taskId);
      if (e) return this.toStatus(e, true);
      this.pruneSnapshots();
      const snap = this.snapshots.get(taskId);
      if (snap) return { ...snap.status };
      return this.getDiskStatus(taskId);
    } catch {
      return {
        taskId,
        status: "unknown",
        terminal: false,
        attention: false,
        location: "unknown",
        live: false,
        costUsd: 0,
      };
    }
  }

  private getDiskStatus(taskId: string): AgentTaskStatus {
    const dir = agentsDir();
    const meta = loadAgentMeta(taskId, dir);
    if (!meta && !fs.existsSync(path.join(dir, taskId))) {
      return {
        taskId,
        status: "unknown",
        terminal: false,
        attention: false,
        location: looksRemote(taskId) ? "remote" : "unknown",
        live: false,
        costUsd: 0,
      };
    }
    const status = getAgentStatus(taskId, meta, dir);
    return {
      taskId,
      status,
      terminal: this.isTerminal(status),
      attention: this.isAttention(status),
      location: "disk",
      live: false,
      agentName: meta?.agentName,
      parentTaskId: meta?.parentTaskId,
      costUsd: typeof meta?.totalCostUsd === "number" ? meta.totalCostUsd : 0,
      finalAnswer: meta?.result ?? lastAssistantText(meta?.threads),
      artifacts: meta?.artifacts,
      error: meta?.error,
      lastUpdate: meta?.lastUpdate,
    };
  }

  /** Like getStatus, but also resolves remote tasks via the backend. */
  async getStatusAsync(taskId: string): Promise<AgentTaskStatus> {
    const local = this.getStatus(taskId);
    if (local.location !== "remote") return local;
    try {
      const mod = await remoteMod();
      const d: any = await mod.getRemoteTaskStatus(mod.stripRemotePrefix(taskId));
      const status: string =
        d?.status && d.status !== "pending"
          ? d.status
          : d?.inProgress === false && d?.status !== "pending"
          ? "completed"
          : d?.status || "unknown";
      return {
        taskId,
        status,
        terminal: this.isTerminal(status),
        attention: this.isAttention(status),
        location: "remote",
        live: false,
        agentName: d?.agentName,
        costUsd: d?.totalUsdCost ?? 0,
        finalAnswer: d?.result,
        error: d?.error,
        lastUpdate: d?.updatedAt ?? d?.lastUpdate,
      };
    } catch (e: any) {
      return { ...local, error: e?.message ?? String(e) };
    }
  }

  /**
   * Subscribe to live (in-memory) status changes of one task. Persisted/remote tasks
   * are not pushed — poll getStatus / getStatusAsync. Returns an unsubscribe fn.
   * `taskId === "*"` subscribes to every task.
   */
  subscribe(taskId: string, listener: StatusListener): () => void {
    if (taskId === "*") {
      this.anyListeners.add(listener);
      return () => this.anyListeners.delete(listener);
    }
    let set = this.listeners.get(taskId);
    if (!set) this.listeners.set(taskId, (set = new Set()));
    set.add(listener);
    return () => {
      const s = this.listeners.get(taskId);
      if (!s) return;
      s.delete(listener);
      if (!s.size) this.listeners.delete(taskId);
    };
  }

  private emit(taskId: string) {
    const set = this.listeners.get(taskId);
    if (!set?.size && !this.anyListeners.size) return;
    const status = this.getStatus(taskId);
    for (const l of [...(set ?? []), ...this.anyListeners]) {
      try {
        l(status);
      } catch {
        /* listener errors never break the runtime */
      }
    }
  }


  // ── message routing ──────────────────────────────────────────────────────

  /**
   * Route a message to a task: live in-memory handle → persisted input.txt → remote.
   * Output strings match the historical sendAgentMessage tool.
   */
  async sendMessage(params: SendMessageParams): Promise<string> {
    const { taskId, message, from, poke = false, _ctx } = params;
    if (!taskId) return "sendAgentMessage: taskId is required.";
    if (!message || !message.trim()) return "sendAgentMessage: message is required.";
    if (!isSafeTaskId(taskId)) return `sendAgentMessage: invalid taskId: ${taskId}`;

    const fromId = from ?? callerTaskId(_ctx) ?? "unknown";
    const fromAgent = _ctx?.caller?.name;
    const fromLabel = fromAgent ? `${fromId}/${fromAgent}` : fromId;

    // 1. live in-memory handle
    const live = this.live.get(taskId);
    if (live && !this.isTerminal(live.status)) {
      const agent = live.agent;
      const envelope = `[from:${fromLabel}] ${message}`;
      try {
        if (poke && typeof agent.interrupt === "function") {
          // interrupt(message) queues the text as a pending user message AND interrupts.
          agent.interrupt(envelope);
          return `Sent message to task ${taskId} (as /poke).`;
        }
        if (typeof agent.addPendingUserMessage === "function") {
          agent.addPendingUserMessage({ role: "user", content: envelope });
          return `Sent message to task ${taskId}${poke ? " (as /poke)" : ""}.`;
        }
      } catch {
        /* fall through to the persisted/remote routes */
      }
    }

    const mod = await remoteMod();
    const targetDir = path.join(agentsDir(), mod.stripRemotePrefix(taskId));
    const inputPath = path.join(targetDir, "input.txt");

    // A task we only know from memory (finished, snapshot kept) must never fall through
    // to the remote backend just because its id looks like a UUID.
    if (this.isMemoryOnlyTerminal(taskId) && !fs.existsSync(targetDir)) {
      return `sendAgentMessage: task ${taskId} has already finished; message not delivered.`;
    }

    // 3. remote (explicit prefix, or a bare UUID with no local dir)
    const isRemote =
      /^remote:/i.test(taskId) || (mod.isRemoteTaskId(taskId) && !fs.existsSync(targetDir));
    if (isRemote) {
      try {
        const id = mod.stripRemotePrefix(taskId);
        await mod.sendRemoteTaskMessage(id, poke ? `/poke ${message}` : `[from:${fromLabel}] ${message}`);
        return `Message queued for remote task ${id}${
          poke ? " (poke is delivered as a normal queued message for remote tasks)" : ""
        }`;
      } catch (e: any) {
        return `sendAgentMessage: failed to send to remote task ${taskId}: ${e?.message ?? String(e)}`;
      }
    }

    // 2. persisted input.txt
    if (!fs.existsSync(targetDir)) {
      return `sendAgentMessage: target task directory not found: ${targetDir}`;
    }
    try {
      appendInput(inputPath, {
        text: poke ? `/poke [from:${fromLabel}] ${message}` : `[from:${fromLabel}] ${message}`,
      });
    } catch (e: any) {
      return `sendAgentMessage: failed to write to ${inputPath}: ${e?.message ?? String(e)}`;
    }
    return `Sent message to task ${taskId}${poke ? " (as /poke)" : ""}.`;
  }

  /** Known only from memory and already finished (live-terminal or remembered snapshot). */
  private isMemoryOnlyTerminal(taskId: string): boolean {
    this.pruneSnapshots();
    const live = this.live.get(taskId);
    if (live) return this.isTerminal(live.status);
    return this.snapshots.has(taskId);
  }

  /** Resolve the parent taskId of the calling agent (ctx → caller → registry → metadata.json). */
  resolveParentTaskId(ctx?: TaskCallContext): string | undefined {
    if (!ctx) return undefined;
    if (ctx.parentTaskId) return ctx.parentTaskId as string;
    const callerParent = ctx.caller?.parentTaskId;
    if (callerParent) return callerParent as string;
    const own = callerTaskId(ctx);
    if (!own) return undefined;
    const reg = this.live.get(own)?.parentTaskId;
    if (reg) return reg;
    try {
      const metaPath = path.join(agentsDir(), own, "metadata.json");
      if (fs.existsSync(metaPath)) {
        return JSON.parse(fs.readFileSync(metaPath, "utf8")).parentTaskId;
      }
    } catch {
      /* no parent metadata */
    }
    return undefined;
  }

  /** Send a message from the calling agent to the agent that spawned it. */
  async replyToParent(message: string, _ctx?: TaskCallContext): Promise<string> {
    if (!message || !message.trim()) return "No message provided to replyToParent.";

    const parentTaskId = this.resolveParentTaskId(_ctx);
    if (!parentTaskId) {
      return (
        "No parent task found — this agent was not spawned with a parent taskId, " +
        "so there is no one to reply to."
      );
    }

    if (!isSafeTaskId(parentTaskId)) return `Invalid parent taskId: ${parentTaskId}`;

    const mod = await remoteMod();
    const fromTaskId = callerTaskId(_ctx) ?? "unknown";
    const fromAgent = _ctx?.caller?.name ?? "child";

    // live in-memory parent (same process)
    const live = this.live.get(parentTaskId);
    if (live && !this.isTerminal(live.status) && typeof live.agent.addPendingUserMessage === "function") {
      try {
        live.agent.addPendingUserMessage({
          role: "user",
          content: `[from:${fromTaskId}] [agent:${fromAgent}] ${message}`,
        });
        return `Sent message to parent task ${parentTaskId}.`;
      } catch {
        /* fall through */
      }
    }

    const parentDir = path.join(agentsDir(), mod.stripRemotePrefix(parentTaskId));
    const parentInputPath = path.join(parentDir, "input.txt");
    if (this.isMemoryOnlyTerminal(parentTaskId) && !fs.existsSync(parentDir)) {
      return `Parent task ${parentTaskId} has already finished; message not delivered.`;
    }
    let remoteParentId: string | undefined;
    if (/^remote:/i.test(parentTaskId)) {
      remoteParentId = mod.stripRemotePrefix(parentTaskId);
    } else if (mod.isRemoteTaskId(parentTaskId) && !fs.existsSync(parentDir)) {
      remoteParentId = parentTaskId;
    } else if (!fs.existsSync(parentDir)) {
      remoteParentId = readLocalRemoteTaskId(parentTaskId);
    }
    if (remoteParentId) {
      try {
        await mod.sendRemoteTaskMessage(remoteParentId, `[from:${fromTaskId}/${fromAgent}] ${message}`);
        return `Sent message to remote parent task ${remoteParentId}.`;
      } catch (e: any) {
        return `Failed to send to remote parent task ${remoteParentId}: ${e?.message ?? String(e)}`;
      }
    }

    if (!fs.existsSync(parentDir)) return `Parent task directory not found: ${parentDir}`;

    try {
      appendInput(parentInputPath, {
        text: `[from:${fromTaskId}] [agent:${fromAgent}] ${message}`,
      });
    } catch (e: any) {
      return `Failed to write to parent input.txt: ${e?.message ?? String(e)}`;
    }
    return `Sent message to parent task ${parentTaskId}.`;
  }

  // ── listing ──────────────────────────────────────────────────────────────

  /** Persisted summaries merged with live in-memory tasks (live wins on conflicts). */
  listTasks(opts: ListAgentTasksOptions = {}): AgentTaskSummary[] {
    const rows = new Map<string, AgentTaskSummary>();
    for (const r of listAgentTasks(opts)) rows.set(r.taskId, r);
    for (const e of this.live.values()) {
      if (opts.parentTaskId && e.parentTaskId !== opts.parentTaskId) continue;
      if (opts.status && e.status !== opts.status) continue;
      const terminal = this.isTerminal(e.status);
      if (terminal && !opts.all && Date.now() - new Date(e.lastUpdate).getTime() > 3_600_000) continue;
      const prev = rows.get(e.taskId);
      rows.set(e.taskId, {
        taskId: e.taskId,
        agentName: e.agentName ?? prev?.agentName ?? "?",
        status: e.status,
        ...(e.parentTaskId ? { parentTaskId: e.parentTaskId } : {}),
        costUsd: e.costUsd || prev?.costUsd || null,
        elapsed: formatElapsed(e.startTime, terminal ? e.lastUpdate : undefined),
        startTime: prev?.startTime ?? e.startTime,
        lastUpdate: e.lastUpdate,
        model: prev?.model,
        lastMessage: prev?.lastMessage ?? "",
        reportPath: prev?.reportPath,
        prompt: prev?.prompt ?? "",
      });
    }
    return Array.from(rows.values());
  }

  /** The listAgents tool body (returns the JSON string the tool has always returned). */
  async list(params: ListParams = {}): Promise<string> {
    const { all = false, status, limit = 50, siblings = false, _ctx } = params;
    const self = callerTaskId(_ctx);
    const callerParent = (): string | undefined =>
      _ctx?.parentTaskId ??
      _ctx?.caller?.parentTaskId ??
      _ctx?.caller?.getParentTaskId?.() ??
      (self ? this.live.get(self)?.parentTaskId : undefined);

    let parentTaskId = params.parentTaskId;
    if (parentTaskId === "self") parentTaskId = self;
    if (siblings) parentTaskId = callerParent() ?? parentTaskId;

    let rows = this.listTasks({ all, status, parentTaskId });
    if (siblings) rows = rows.filter((r) => r.taskId !== self);
    rows.sort((a, b) => String(b.lastUpdate ?? "").localeCompare(String(a.lastUpdate ?? "")));
    const total = rows.length;
    rows = rows.slice(0, Math.max(1, limit));

    return JSON.stringify({
      you: self,
      yourParent: callerParent(),
      total,
      agents: rows.map((r) => ({ ...r, isYou: r.taskId === self })),
    });
  }


  // ── waiting ──────────────────────────────────────────────────────────────

  /**
   * Has the calling agent got an incoming message it has not handled yet?
   * Live callers expose hasPendingMessages(); without one we peek at the caller's
   * own input.txt. Nothing is ever consumed.
   */
  private async callerHasPendingMessage(ctx: TaskCallContext | undefined): Promise<boolean> {
    const caller = ctx?.caller;
    if (caller && typeof caller.hasPendingMessages === "function") {
      try {
        return !!caller.hasPendingMessages();
      } catch {
        return false;
      }
    }
    const own = callerTaskId(ctx);
    if (!own) return false;
    try {
      const inputPath = path.join(agentsDir(), own, "input.txt");
      if (!fs.existsSync(inputPath)) return false;
      const batch = await readInputBatch(inputPath, undefined, { includePartial: true });
      return batch.items.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Block until a task reaches a terminal status (or the wait is interrupted by a
   * message / child status / abort). Resolves with the JSON string the
   * waitForAgentCompleted tool has always returned. Live in-memory tasks wake
   * immediately on status changes; persisted tasks are polled; remote tasks use
   * the backend poller.
   */
  async waitForCompleted(params: WaitForCompletedParams): Promise<string> {
    const {
      timeoutMs = 30 * 60 * 1000,
      pollIntervalMs = 2000,
      interruptOnMessages = true,
      interruptOnChildStatus = true,
      _ctx,
    } = params;

    const ids = Array.from(
      new Set(
        [params.taskId, ...(Array.isArray(params.taskIds) ? params.taskIds : [])].filter(
          (t): t is string => typeof t === "string" && t.length > 0
        )
      )
    );
    const taskId = ids[0];
    const multi = Array.isArray(params.taskIds) && ids.length > 1;

    if (!taskId) {
      return JSON.stringify({
        taskId: params.taskId,
        status: "error",
        costUsd: 0,
        error: "taskId is required for waitForAgentCompleted",
      } as AgentTaskResult);
    }

    const badId = ids.find((id) => !isSafeTaskId(id));
    if (badId !== undefined) {
      return JSON.stringify({
        taskId: badId,
        status: "error",
        costUsd: 0,
        error: `Invalid taskId: ${badId}`,
      } as AgentTaskResult);
    }

    const mod = await remoteMod();
    const isRemoteId = (id: string) =>
      params.remote === true ||
      (mod.isRemoteTaskId(id) &&
        !this.live.has(id) &&
        !this.snapshots.has(id) &&
        !fs.existsSync(path.join(agentsDir(), mod.stripRemotePrefix(id))));

    if (multi && ids.some(isRemoteId)) {
      return JSON.stringify({
        taskId,
        taskIds: ids,
        status: "error",
        costUsd: 0,
        error: "taskIds only supports local agent tasks; wait for remote tasks one at a time with taskId",
      } as AgentTaskResult);
    }

    const signal: AbortSignal | undefined = _ctx?.signal;

    const interruptedResult = (
      reason: WaitReason,
      status: string,
      start: number,
      statuses: Record<string, string>,
      costUsd = 0
    ): AgentTaskResult => ({
      taskId,
      ...(multi ? { taskIds: ids } : {}),
      status,
      statuses,
      interrupted: true,
      reason,
      hint: INTERRUPT_HINTS[reason],
      costUsd,
      elapsedMs: Date.now() - start,
    });

    if (isRemoteId(taskId)) {
      const remoteStart = Date.now();
      try {
        let interruptReason: WaitReason | undefined;
        const r = await mod.waitForRemoteTask(mod.stripRemotePrefix(taskId), {
          timeoutMs,
          pollIntervalMs,
          interruptCheck: async () => {
            if (signal?.aborted) return (interruptReason = "user_interrupt");
            if (interruptOnMessages && (await this.callerHasPendingMessage(_ctx))) {
              return (interruptReason = "pending_message");
            }
            return undefined;
          },
        });
        if ((r as any).interrupted && interruptReason) {
          return JSON.stringify({
            ...interruptedResult(interruptReason, r.status, remoteStart, { [taskId]: r.status }),
            costUsd: r.costUsd,
            remote: true,
          });
        }
        return JSON.stringify({
          taskId,
          status: r.status,
          reason: r.timedOut ? "timeout" : "completed",
          costUsd: r.costUsd,
          finalAnswer: r.finalAnswer,
          elapsedMs: r.elapsedMs,
          timedOut: r.timedOut,
          error: r.error,
          remote: true,
        } as AgentTaskResult);
      } catch (e: any) {
        return JSON.stringify({
          taskId,
          status: "error",
          costUsd: 0,
          error: `Remote wait failed: ${e?.message ?? String(e)}`,
          remote: true,
        } as AgentTaskResult);
      }
    }

    // A freshly spawned task creates its directory a moment after startAgentTask returns;
    // give it a grace period (live in-memory tasks need no directory).
    const known = (id: string) =>
      this.live.has(id) || this.snapshots.has(id) || fs.existsSync(path.join(agentsDir(), id));
    const dirGraceMs = Math.max(0, params.dirGraceMs ?? 20000);
    const graceStart = Date.now();
    for (const id of ids) {
      while (!known(id)) {
        if (Date.now() - graceStart >= dirGraceMs || signal?.aborted) {
          return JSON.stringify({
            taskId: id,
            status: "error",
            costUsd: 0,
            error: `No agent task directory found for taskId: ${id}`,
          } as AgentTaskResult);
        }
        await sleepOrAbort(250, signal);
      }
    }

    // Wake promise: resolves when any waited live task changes status.
    let wakeResolve: (() => void) | undefined;
    let woken = false;
    let wake = new Promise<void>((r) => (wakeResolve = r));
    const unsubs = ids.map((id) =>
      this.subscribe(id, () => {
        woken = true;
        wakeResolve?.();
      })
    );

    const start = Date.now();
    const interval = Math.max(250, pollIntervalMs);
    const tick = Math.min(interval, 250);
    const missingProcessPolls: Record<string, number> = {};
    const statuses: Record<string, string> = {};
    let lastPoll = 0;

    const terminalResult = (
      id: string,
      status: string,
      info: { cost?: number; answer?: string; artifacts?: any },
      extra: Partial<AgentTaskResult> = {}
    ): string =>
      JSON.stringify({
        taskId: id,
        status,
        reason: "completed",
        costUsd: info.cost ?? 0,
        finalAnswer: info.answer,
        artifacts: info.artifacts,
        elapsedMs: Date.now() - start,
        ...(multi ? { taskIds: ids } : {}),
        ...extra,
      } as AgentTaskResult);

    try {
      while (true) {
        const now = Date.now();
        const pollDue = lastPoll === 0 || now - lastPoll >= interval;

        if (pollDue) {
          lastPoll = now;
          let first: { status: string; cost: number; meta: any | null } = {
            status: "unknown",
            cost: 0,
            meta: null,
          };
          let attention: { id: string; status: string } | undefined;

          for (const id of ids) {
            const entry = this.live.get(id);
            const snap = this.snapshots.get(id)?.status;
            const meta = readMeta(id);
            const diskStatus = resolveDiskStatus(meta, readStatusFile(id));
            let status: string;
            let cost: number;
            let answer: string | undefined;
            let artifacts: any;
            let error: string | undefined;
            if (entry && !(this.isTerminal(diskStatus) && !this.isTerminal(entry.status))) {
              status = entry.status;
              cost = entry.costUsd || meta?.totalCostUsd || 0;
              answer = entry.finalAnswer ?? meta?.result ?? lastAssistantText(meta?.threads);
              artifacts = entry.artifacts ?? meta?.artifacts;
              error = entry.error;
            } else if (snap && !meta) {
              status = snap.status;
              cost = snap.costUsd;
              answer = snap.finalAnswer;
              artifacts = snap.artifacts;
              error = snap.error;
            } else {
              status = diskStatus;
              cost = meta?.totalCostUsd ?? 0;
              answer = meta?.result ?? lastAssistantText(meta?.threads);
              artifacts = meta?.artifacts;
            }
            statuses[id] = status;
            if (id === ids[0]) first = { status, cost, meta };

            if (this.isTerminal(status)) {
              return terminalResult(
                id,
                status,
                { cost, answer, artifacts },
                error && status !== "completed" ? { error } : {}
              );
            }

            // Liveness fallback for persisted tasks (not ones we hold in memory).
            const pid = entry ? undefined : metaPid(meta);
            if (pid !== undefined && !pidAlive(pid)) {
              missingProcessPolls[id] = (missingProcessPolls[id] ?? 0) + 1;
              if (missingProcessPolls[id] >= 2) {
                return terminalResult(
                  id,
                  meta?.result ? "completed" : "failed",
                  { cost, answer, artifacts },
                  {
                    error: meta?.result
                      ? undefined
                      : "Agent process exited without writing a terminal status",
                  }
                );
              }
            } else {
              missingProcessPolls[id] = 0;
            }

            if (!attention && this.isAttention(status)) attention = { id, status };
          }

          if (interruptOnMessages && (await this.callerHasPendingMessage(_ctx))) {
            return JSON.stringify(
              interruptedResult("pending_message", first.status, start, statuses, first.cost)
            );
          }

          if (interruptOnChildStatus && attention) {
            return JSON.stringify({
              ...interruptedResult(
                "child_status",
                attention.status,
                start,
                statuses,
                readMeta(attention.id)?.totalCostUsd ?? this.live.get(attention.id)?.costUsd ?? 0
              ),
              taskId: attention.id,
            });
          }

          if (Date.now() - start >= timeoutMs) {
            return JSON.stringify({
              taskId,
              ...(multi ? { taskIds: ids } : {}),
              status: first.status,
              reason: "timeout",
              costUsd: first.cost,
              finalAnswer:
                this.live.get(taskId)?.finalAnswer ??
                first.meta?.result ??
                lastAssistantText(first.meta?.threads),
              artifacts: first.meta?.artifacts,
              elapsedMs: Date.now() - start,
              timedOut: true,
            } as AgentTaskResult);
          }
        } else if (interruptOnMessages && (await this.callerHasPendingMessage(_ctx))) {
          return JSON.stringify(
            interruptedResult(
              "pending_message",
              statuses[ids[0]] ?? "unknown",
              start,
              statuses,
              readMeta(ids[0])?.totalCostUsd ?? 0
            )
          );
        }

        if (signal?.aborted) {
          return JSON.stringify(
            interruptedResult("user_interrupt", statuses[ids[0]] ?? "unknown", start, statuses)
          );
        }

        // A live status change re-polls immediately instead of waiting out the tick.
        await sleepOrAbort(tick, signal, wake);
        const wasWoken = woken;
        woken = false;
        wake = new Promise<void>((r) => (wakeResolve = r));
        if (wasWoken) lastPoll = 0;
        if (signal?.aborted) {
          return JSON.stringify(
            interruptedResult("user_interrupt", statuses[ids[0]] ?? "unknown", start, statuses)
          );
        }
      }
    } finally {
      for (const u of unsubs) u();
    }
  }
}

/** A taskId must be a single path segment (no separators / traversal) once any remote: prefix is dropped. */
function isSafeTaskId(taskId: unknown): taskId is string {
  if (typeof taskId !== "string") return false;
  const id = taskId.replace(/^remote:/i, "");
  return (
    id.length > 0 &&
    id !== "." &&
    id !== ".." &&
    !/[\\/\0]/.test(id) &&
    !id.includes("..") &&
    path.basename(id) === id
  );
}

function looksRemote(taskId: string): boolean {
  return /^remote:/i.test(taskId) || /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId);
}

/** Process-wide singleton. */
export const agentTasks = new AgentTaskService();

/** Same singleton, as a getter (for modules that load this lazily/optionally). */
export function getAgentTaskService(): AgentTaskService {
  return agentTasks;
}


export type { TaskCallContext as AgentTaskCallContext };
