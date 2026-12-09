/**
 * Knowhow as an ACP (Agent Client Protocol) agent over a JsonRpcPeer.
 *
 * The server owns protocol concerns only (sessions, prompt -> agent input,
 * agent events -> `session/update`). Creating real agents and connecting
 * client-provided MCP servers is injected via `AcpServerDeps`, so the server
 * is unit-testable with a fake agent.
 */
import {
  ACP_PROTOCOL_VERSION,
  JSONRPC_ERRORS,
  JsonRpcError,
  JsonRpcPeer,
} from "./jsonRpc";

/** Minimal agent surface used by the server (BaseAgent satisfies it). */
export interface AcpAgentLike {
  agentEvents: {
    on(event: string, fn: (...args: any[]) => void): any;
    removeListener(event: string, fn: (...args: any[]) => void): any;
  };
  eventTypes: Record<string, string>;
  call(input: any, messages?: any[]): Promise<string>;
  addPendingUserMessage(message: { role: "user"; content: any }): void;
  interrupt(message?: string): void;
  kill(): Promise<void> | void;
  getThreads(): any[][];
  getTotalCostUsd(): number;
  /** Reset per-task state (needed to run a follow-up prompt on the same agent). */
  newTask?(taskId?: string): void;
}

export interface AcpMcpServer {
  type?: "http" | "sse" | "stdio";
  name: string;
  command?: string;
  args?: string[];
  env?: { name: string; value: string }[];
  url?: string;
  headers?: { name: string; value: string }[];
}

export interface AcpServerDeps {
  /** Create a fresh agent for a new session (should call newTask(sessionId)). */
  createAgent(info: { sessionId: string; cwd?: string }): Promise<AcpAgentLike> | AcpAgentLike;
  /** Connect client-provided MCP servers so the agent can use their tools. Errors are logged. */
  connectMcpServers?(servers: AcpMcpServer[], agent: AcpAgentLike): Promise<void>;
  /** Context window size in tokens for usage_update (0 = unknown). */
  contextSize?(agent: AcpAgentLike): number;
  /** Called when a session is dropped / the server closes. */
  disposeAgent?(agent: AcpAgentLike): Promise<void> | void;
  version?: string;
  log?(message: string): void;
}

export type AcpStopReason = "end_turn" | "cancelled" | "max_turn_requests" | "refusal";

const MAX_TOOL_OUTPUT = 20_000;
const LIMIT_PREFIX = "Task terminated due to limits reached";

export function toolKind(name: string): string {
  const n = name.toLowerCase();
  if (n === "execcommand" || n.includes("execute") || n === "runcommand") return "execute";
  if (n === "readfile" || n === "readblocks" || n === "readfiles") return "read";
  if (n === "patchfile" || n === "writefilechunk" || n === "writefile" || n === "stringreplace") return "edit";
  if (n.endsWith("search") || n === "grep") return "search";
  if (n === "fetch" || n === "curl" || n.includes("fetch")) return "fetch";
  return "other";
}

function shortArgs(args: any): string {
  if (!args || typeof args !== "object") return "";
  const first = Object.values(args).find((v) => typeof v === "string") as string | undefined;
  if (!first) return "";
  const line = first.split("\n")[0];
  return line.length > 80 ? line.slice(0, 77) + "..." : line;
}

function truncate(text: string, max = MAX_TOOL_OUTPUT): string {
  return text.length > max ? text.slice(0, max) + `\n… [truncated ${text.length - max} chars]` : text;
}

function stringify(v: any): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
}

/** Convert ACP prompt content blocks into agent input (string, or parts when images are present). */
export function promptToInput(blocks: any[]): string | any[] {
  const texts: string[] = [];
  const images: any[] = [];
  for (const b of blocks ?? []) {
    switch (b?.type) {
      case "text":
        texts.push(String(b.text ?? ""));
        break;
      case "resource": {
        const r = b.resource ?? {};
        if (typeof r.text === "string") texts.push(`<file ${r.uri}>\n${r.text}\n</file>`);
        else texts.push(`[Embedded binary resource: ${r.uri ?? "unknown"}${r.mimeType ? ` (${r.mimeType})` : ""}]`);
        break;
      }
      case "resource_link":
        texts.push(`[Referenced resource: ${b.name ? b.name + " " : ""}${b.uri}]`);
        break;
      case "image":
        if (b.data && b.mimeType) {
          images.push({ type: "image_url", image_url: { url: `data:${b.mimeType};base64,${b.data}` } });
        } else if (b.uri) {
          texts.push(`[Image: ${b.uri}]`);
        }
        break;
      case "audio":
        texts.push("[Audio attachment omitted: audio is not supported]");
        break;
      default:
        if (b) texts.push(`[Unsupported content block: ${b.type}]`);
    }
  }
  const text = texts.join("\n\n");
  if (!images.length) return text;
  return [...(text ? [{ type: "text", text }] : []), ...images];
}

interface Session {
  id: string;
  cwd?: string;
  agent: AcpAgentLike;
  turns: number;
  baseCost: number;
  /** Resolves when the agent's current run has fully stopped. */
  running?: Promise<unknown>;
  turn?: { cancelled: boolean; promise: Promise<{ stopReason: AcpStopReason }>; cancel: () => void };
}


export class KnowhowAcpServer {
  private sessions = new Map<string, Session>();
  private counter = 0;

  constructor(private peer: JsonRpcPeer, private deps: AcpServerDeps) {
    peer.onRequest("initialize", () => this.initialize());
    peer.onRequest("authenticate", () => ({}));
    peer.onRequest("session/new", (p) => this.newSession(p));
    peer.onRequest("session/prompt", (p) => this.prompt(p));
    peer.onNotification("session/cancel", (p) => this.cancel(p));
    peer.on("close", () => {
      void this.dispose();
    });
  }

  private log(msg: string) {
    (this.deps.log ?? ((m) => process.stderr.write(m + "\n")))(msg);
  }

  private initialize() {
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
      },
      authMethods: [],
      agentInfo: {
        name: "knowhow",
        title: "Knowhow",
        version: this.deps.version ?? "0.0.0",
      },
    };
  }

  private async newSession(params: any) {
    if (!params || typeof params !== "object" || (params.cwd !== undefined && typeof params.cwd !== "string")) {
      throw new JsonRpcError(JSONRPC_ERRORS.invalidParams, "session/new requires params {cwd, mcpServers}");
    }
    if (params.mcpServers !== undefined && !Array.isArray(params.mcpServers)) {
      throw new JsonRpcError(JSONRPC_ERRORS.invalidParams, "mcpServers must be an array");
    }
    const sessionId = `acp-${Date.now()}-${++this.counter}`;
    let agent: AcpAgentLike;
    try {
      agent = await this.deps.createAgent({ sessionId, cwd: params.cwd });
    } catch (e: any) {
      throw new JsonRpcError(JSONRPC_ERRORS.internal, `Failed to create agent: ${e?.message ?? e}`);
    }
    const servers: AcpMcpServer[] = params.mcpServers ?? [];
    if (servers.length && this.deps.connectMcpServers) {
      try {
        await this.deps.connectMcpServers(servers, agent);
      } catch (e: any) {
        this.log(`[acp] failed to connect MCP servers: ${e?.message ?? e}`);
      }
    }
    this.sessions.set(sessionId, { id: sessionId, cwd: params.cwd, agent, turns: 0, baseCost: 0 });
    return { sessionId };
  }

  private getSession(params: any): Session {
    const id = params?.sessionId;
    if (typeof id !== "string") {
      throw new JsonRpcError(JSONRPC_ERRORS.invalidParams, "sessionId is required");
    }
    const s = this.sessions.get(id);
    if (!s) throw new JsonRpcError(JSONRPC_ERRORS.invalidParams, `Unknown session: ${id}`);
    return s;
  }

  private update(sessionId: string, update: any) {
    this.peer.notify("session/update", { sessionId, update });
  }

  /**
   * session/prompt. A prompt received while another is still running for the
   * same session is rejected with invalidRequest (clients should wait for the
   * previous stopReason or send session/cancel first).
   */
  private async prompt(params: any) {
    const s = this.getSession(params);
    if (!Array.isArray(params.prompt)) {
      throw new JsonRpcError(JSONRPC_ERRORS.invalidParams, "prompt must be an array of content blocks");
    }
    if (s.turn) {
      throw new JsonRpcError(JSONRPC_ERRORS.invalidRequest, "A prompt is already running for this session");
    }
    // A cancelled run may still be winding down; let it finish before reusing the agent.
    if (s.running) await s.running.catch(() => undefined);

    const input = promptToInput(params.prompt);
    const agent = s.agent;
    const ev = agent.eventTypes;
    const sessionId = s.id;

    let cancel!: () => void;
    const cancelPromise = new Promise<{ stopReason: AcpStopReason }>((resolve) => {
      cancel = () => resolve({ stopReason: "cancelled" });
    });
    const turn = { cancelled: false, promise: cancelPromise, cancel };
    s.turn = turn;

    const said: string[] = [];
    let finalAnswer: string | undefined;
    const skipped = new Set<string>();
    const listeners: [string, (...a: any[]) => void][] = [];
    const listen = (event: string | undefined, fn: (...a: any[]) => void) => {
      if (!event) return;
      agent.agentEvents.on(event, fn);
      listeners.push([event, fn]);
    };

    listen(ev.agentSay, (e: any) => {
      const message = typeof e === "string" ? e : e?.message;
      if (!message || turn.cancelled) return;
      said.push(message);
      this.update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: message },
      });
    });

    listen(ev.toolCall, (e: any) => {
      const tc = e?.toolCall;
      if (!tc || turn.cancelled) return;
      const name: string = tc.function?.name ?? "tool";
      let args: any = tc.function?.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          /* keep raw string */
        }
      }
      if (name === "finalAnswer") {
        skipped.add(tc.id);
        if (args && typeof args === "object" && typeof args.answer === "string") finalAnswer = args.answer;
        return;
      }
      const summary = shortArgs(args);
      this.update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: tc.id,
        title: summary ? `${name}: ${summary}` : name,
        kind: toolKind(name),
        status: "in_progress",
        rawInput: args,
      });
    });

    listen(ev.toolUsed, (e: any) => {
      const tc = e?.toolCall;
      if (!tc || skipped.has(tc.id) || tc.function?.name === "finalAnswer") return;
      if (turn.cancelled) return;
      const text = truncate(stringify(e.functionResp));
      this.update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: tc.id,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text } }],
      });
    });

    let usedTokens = 0;
    listen(ev.tokenUsage, (e: any) => {
      if (!e || turn.cancelled) return;
      try {
        usedTokens = Number(e.inputTokens ?? 0) + Number(e.outputTokens ?? 0) || usedTokens;
        this.update(sessionId, {
          sessionUpdate: "usage_update",
          used: Math.max(0, Math.round(usedTokens)),
          size: Math.max(0, Math.round(this.deps.contextSize?.(agent) ?? 0)),
          cost: { amount: Number(agent.getTotalCostUsd?.() ?? 0), currency: "USD" },
        });
      } catch (err: any) {
        this.log(`[acp] usage_update failed: ${err?.message ?? err}`);
      }
    });

    try {
      let callPromise: Promise<string>;
      if (s.turns === 0) {
        callPromise = agent.call(input);
      } else {
        const threads = agent.getThreads?.() ?? [];
        const last = threads.length ? threads[threads.length - 1] : [];
        callPromise = agent.call(input, [...last, { role: "user", content: input }]);
      }
      s.turns++;
      s.running = callPromise.catch(() => undefined);

      const result = await Promise.race([
        callPromise.then((text) => ({ text })),
        turn.promise,
      ]);

      if ("stopReason" in result) {
        return { stopReason: result.stopReason };
      }
      const text = result.text;
      const answer = finalAnswer ?? text;
      if (answer && !said.some((m) => m.includes(answer) || answer.includes(m))) {
        this.update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answer },
        });
      }
      const stopReason: AcpStopReason =
        typeof text === "string" && text.startsWith(LIMIT_PREFIX) ? "max_turn_requests" : "end_turn";
      return { stopReason };
    } catch (e: any) {
      if (turn.cancelled) return { stopReason: "cancelled" as AcpStopReason };
      throw new JsonRpcError(JSONRPC_ERRORS.internal, e?.message ?? String(e));
    } finally {
      for (const [event, fn] of listeners) agent.agentEvents.removeListener(event, fn);
      s.turn = undefined;
    }
  }

  /** session/cancel notification. No-op when idle. */
  private cancel(params: any) {
    const s = this.sessions.get(params?.sessionId);
    if (!s || !s.turn || s.turn.cancelled) return;
    s.turn.cancelled = true;
    try {
      s.agent.interrupt();
    } catch (e: any) {
      this.log(`[acp] interrupt failed: ${e?.message ?? e}`);
    }
    Promise.resolve()
      .then(() => s.agent.kill())
      .catch((e: any) => this.log(`[acp] kill failed: ${e?.message ?? e}`));
    s.turn.cancel();
  }

  /** Stop all running agents (called automatically when the peer closes). */
  async dispose() {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of sessions) {
      try {
        if (s.turn) {
          s.turn.cancelled = true;
          s.agent.interrupt();
          await s.agent.kill();
          s.turn.cancel();
        }
        await this.deps.disposeAgent?.(s.agent);
      } catch (e: any) {
        this.log(`[acp] dispose failed: ${e?.message ?? e}`);
      }
    }
  }
}
