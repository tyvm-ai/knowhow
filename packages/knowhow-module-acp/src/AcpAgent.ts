/**
 * AcpAgent: an external-runtime agent that drives any Agent Client Protocol
 * (https://agentclientprotocol.com) agent over stdio — Codex (`codex-acp`),
 * Claude Code (`claude-agent-acp`), Gemini CLI (`gemini --acp`), or any other
 * ACP server — with Knowhow acting as the ACP *client*.
 *
 * Lifecycle (one agent process per Knowhow run):
 *   spawn → initialize → [authenticate] → session/new | session/load
 *   → session/prompt per user turn (stopReason → result)
 * session/update notifications are mapped to Knowhow agent events by
 * AcpUpdateMapper; session/request_permission is answered by policy;
 * fs/read_text_file + fs/write_text_file are served locally.
 *
 * Auth stays with the external CLI: presets strip API-key env vars so the
 * user's own login (`codex login`, `gemini` OAuth, `claude auth login`) is used.
 */
import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { Message, ExternalUsage } from "@tyvm/knowhow/sdk";
import {
  ExternalCliAgent,
  buildClaudeMcpConfig,
  buildSafeEnv,
  assertSafeAcpArgs,
  assertSafeAcpPolicy,
  resolveKnowhowCommand,
} from "@tyvm/knowhow/sdk";
import { ACP_PROTOCOL_VERSION, JsonRpcError, JsonRpcPeer } from "./jsonRpc";
import {
  AcpUpdateMapper,
  choosePermissionOption,
  toAcpMcpServers,
  toAcpPrompt,
} from "./acpMapping";

export type AcpPermissionPolicy = "allow" | "allow_always" | "reject";

export interface AcpAgentOptions {
  name?: string;
  description?: string;
  /** Executable of the ACP agent (e.g. "codex-acp", "npx"). */
  command: string;
  args?: string[];
  /** Extra env for the agent process. */
  env?: Record<string, string>;
  /** Env var names removed from the child env (e.g. OPENAI_API_KEY so the CLI login is used). */
  stripEnv?: string[];
  /** "subscription" (default) applies stripEnv; "api-key" / "inherit" keep the full env. */
  auth?: "subscription" | "api-key" | "inherit";
  /** Model to select via session config options (category "model") when the agent offers it. */
  model?: string;
  /** Session mode id to select (session/set_mode), e.g. "full-access" / "bypassPermissions". */
  mode?: string;
  /** Prepended to the first prompt (ACP only allows system prompts when advertised). */
  instructions?: string;
  /** How to answer session/request_permission. Default "allow" (headless). */
  permissionMode?: AcpPermissionPolicy | string;
  /** ACP authenticate method id to call when the agent requires auth. */
  authMethod?: string;
  cwd?: string;
  /** Expose Knowhow's MCP bridge (`knowhow mcp serve`) to the agent. Default true. */
  knowhowMcp?: boolean | { tools?: string[]; servers?: string[]; includeKnowhowTools?: boolean };
  /** Extra MCP servers (Claude-style {command,args,env} / {type:"http",url,headers}). */
  extraMcpServers?: Record<string, any>;
  /** Extra args appended to `args`. */
  extraArgs?: string[];
  /** Install hint shown when the command is missing. */
  installHint?: string;
  /** Provider/runtime label (e.g. "codex"). */
  runtime?: string;
  /** Protocol trace to the agent log (debug). Also $KNOWHOW_ACP_TRACE=1. */
  trace?: boolean;
  /**
   * Hardened start for an EXPLICIT runtime selection: approvals are always
   * rejected (never auto-approved), dangerous args are refused, the child gets
   * an allowlisted env plus `trustedEnv` only (project `env` is ignored), no
   * Knowhow MCP bridge unless `knowhowMcp` is set, and fs access is confined
   * to the workspace. Invalid options throw at construction.
   */
  safe?: boolean;
  /** Trusted launcher env (e.g. CODEX_HOME for the selected profile). Only used with `safe`. */
  trustedEnv?: Record<string, string>;
}

function normalizePolicy(p?: string): AcpPermissionPolicy {
  switch (p) {
    case "reject":
    case "deny":
    case "plan":
      return "reject";
    case "allow_always":
    case "bypassPermissions":
    case "bypass":
      return "allow_always";
    default:
      return "allow";
  }
}

export function buildAcpEnv(
  opts: Pick<AcpAgentOptions, "auth" | "stripEnv" | "env" | "safe" | "trustedEnv">,
  base: NodeJS.ProcessEnv = process.env
) {
  if (opts.safe) return buildSafeEnv(base, opts.trustedEnv);
  const env: NodeJS.ProcessEnv = { ...base };
  if ((opts.auth ?? "subscription") === "subscription") for (const k of opts.stripEnv ?? []) delete env[k];
  return { ...env, ...(opts.env ?? {}) };
}

export class AcpAgent extends ExternalCliAgent {
  protected readonly provider: string;
  protected readonly runtimeLabel: string;

  /** Capabilities/info from `initialize`. */
  agentCapabilities: any = {};
  agentInfo: any;
  authMethods: any[] = [];
  /** configOptions / modes from session/new. */
  configOptions: any[] = [];
  modes: any;

  private opts: AcpAgentOptions;
  private child: ChildProcess | null = null;
  private peer: JsonRpcPeer | null = null;
  private sessionReady: Promise<string> | null = null;
  private mapper = new AcpUpdateMapper();
  private stderrTail = "";
  private firstPrompt = true;
  private cancelled = false;
  private turnSeq = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Knowhow-task cost accrued before the current ACP session (usage_update cost is per session). */
  private sessionCostBase = 0;
  /** Keep a process without session/load alive this long between runs. */
  static idleTimeoutMs = 30 * 60 * 1000;

  constructor(opts: AcpAgentOptions) {
    super(opts, {
      name: "Acp",
      description: `Runs the ACP agent \`${[opts.command, ...(opts.args ?? [])].join(" ")}\` as the agent loop.`,
    });
    this.opts = { ...opts };
    this.usageSource = `acp:${opts.runtime ?? "acp"}`;
    if (opts.safe) {
      this.safeDefaults = true;
      assertSafeAcpArgs([...(opts.args ?? []), ...(opts.extraArgs ?? [])]);
      assertSafeAcpPolicy(opts.permissionMode);
      this.opts.permissionMode = "reject";
      this.opts.authMethod = undefined;
      this.opts.mode = undefined;
      this.opts.knowhowMcp = opts.knowhowMcp ?? false;
      this.opts.extraMcpServers = undefined;
    }
    this.provider = opts.runtime ?? "acp";
    this.runtimeLabel = `${opts.runtime ?? path.basename(opts.command)} (ACP)`;
  }

  protected describeRuntimeExtras() {
    return {
      permissionPolicy: normalizePolicy(this.opts.permissionMode),
      agent: this.agentInfo?.name ? `${this.agentInfo.name}${this.agentInfo.version ? `@${this.agentInfo.version}` : ""}` : undefined,
      canResume: !!this.agentCapabilities?.loadSession,
    };
  }

  /** ACP session id (resume handle). */
  get acpSessionId() { return this.runtimeSessionId; }

  /** The `session/new` mcpServers list (exposed for tests). */
  buildMcpServers(): any[] {
    const caps = this.agentCapabilities?.mcpCapabilities ?? {};
    const cfg = buildClaudeMcpConfig(
      { knowhowMcp: this.opts.knowhowMcp, extraMcpServers: this.opts.extraMcpServers },
      resolveKnowhowCommand()
    );
    return toAcpMcpServers(cfg?.mcpServers, caps);
  }

  // --------------------------------------------------------------- transport

  private startProcess() {
    const args = [...(this.opts.args ?? []), ...(this.opts.extraArgs ?? [])];
    const cmd = this.opts.command;
    this.log(`Starting ACP agent: ${cmd} ${args.join(" ")}`);
    const child = spawn(cmd, args, {
      cwd: this.opts.cwd ?? process.cwd(),
      env: buildAcpEnv(this.opts),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderrTail = "";
    const trace = this.opts.trace || process.env.KNOWHOW_ACP_TRACE === "1";
    const peer = new JsonRpcPeer(child.stdout!, child.stdin!, {
      onError: (e) => this.log(`ACP: ${e.message}`, "warn"),
      trace: trace ? (dir, m) => this.log(`ACP ${dir} ${JSON.stringify(m).slice(0, 2000)}`) : undefined,
    });
    this.peer = peer;
    this.registerClientHandlers(peer);

    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    child.stdin!.on("error", () => {/* handled on exit */});
    child.on("error", (err: any) => {
      const hint = this.opts.installHint ? ` Install with: ${this.opts.installHint}` : "";
      const e = new Error(`Failed to start ACP agent (${cmd}): ${err.message}.${hint}`);
      peer.close(e);
      this.failRun(e);
    });
    child.on("exit", (code, signal) => {
      const tail = this.stderrTail.trim();
      const e = new Error(`ACP agent exited (code ${code}${signal ? `, ${signal}` : ""})${tail ? `: ${tail}` : ""}`);
      peer.close(e);
      // A replaced/stopped process exiting late must not fail the current run.
      if (this.child !== child) return;
      this.child = null;
      this.peer = null;
      this.sessionReady = null;
      if (this.finish && this.turnActive) {
        if (this.killed) this.complete(this.lastResult || "Killed");
        else this.failRun(e);
      }
    });
  }

  private registerClientHandlers(peer: JsonRpcPeer) {
    peer.onNotification("session/update", (params) => {
      if (params?.sessionId && this.runtimeSessionId && params.sessionId !== this.runtimeSessionId) return;
      for (const evt of this.mapper.update(params)) {
        if (evt.kind === "other" && evt.type === "usage_update") this.onUsageUpdate(evt.raw);
        else if (evt.kind === "other" && evt.type === "current_mode_update") this.log(`Mode: ${evt.raw.currentModeId}`);
        else this.handleEvent(evt);
      }
    });
    peer.onRequest("session/request_permission", (params) => {
      if (this.cancelled || this.killed) return { outcome: { outcome: "cancelled" } };
      const policy = this.opts.safe ? "reject" : normalizePolicy(this.opts.permissionMode);
      const outcome = choosePermissionOption(params?.options, policy);
      const title = params?.toolCall?.title ?? params?.toolCall?.toolCallId ?? "tool";
      this.log(`Permission for ${title}: ${outcome.outcome === "selected" ? outcome.optionId : "cancelled"} (policy ${policy})`);
      return { outcome };
    });
    peer.onRequest("fs/read_text_file", (params) => {
      const file = this.resolvePath(params?.path);
      let content = fs.readFileSync(file, "utf8");
      if (params?.line != null || params?.limit != null) {
        const lines = content.split("\n");
        const start = Math.max(0, (params.line ?? 1) - 1);
        content = lines.slice(start, params.limit != null ? start + params.limit : undefined).join("\n");
      }
      return { content };
    });
    peer.onRequest("fs/write_text_file", (params) => {
      const file = this.resolvePath(params?.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, params?.content ?? "");
      return null;
    });
  }

  private resolvePath(p: string) {
    if (!p) throw new JsonRpcError(-32602, "path is required");
    const root = path.resolve(this.opts.cwd ?? process.cwd());
    const file = path.isAbsolute(p) ? path.resolve(p) : path.resolve(root, p);
    if (this.opts.safe) {
      const rel = path.relative(root, file);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new JsonRpcError(-32602, "path is outside the workspace");
      }
    }
    return file;
  }

  private onUsageUpdate(u: any) {
    if (u?.cost && typeof u.cost.amount === "number" && Number.isFinite(u.cost.amount) && u.cost.amount >= 0 && (u.cost.currency ?? "USD").toUpperCase() === "USD") {
      // cost.amount is cumulative for the ACP session, which can span several runs
      this.setProcessCost(u.cost.amount, this.sessionCostBase);
    }
    if (typeof u?.used === "number") {
      this.setContextUsage(u.used, typeof u.size === "number" ? u.size : undefined);
      this.agentEvents.emit(this.eventTypes.tokenUsage, {
        timestamp: Date.now(),
        contextUsed: u.used,
        contextSize: u.size,
        ...this.usage,
      });
    }
  }

  /** Spawn + initialize + session/new|load. Resolves the ACP session id. */
  private ensureSession(): Promise<string> {
    if (this.sessionReady && this.peer && !this.peer.isClosed) return this.sessionReady;
    this.startProcess();
    const peer = this.peer!;
    this.sessionReady = (async () => {
      const init = await peer.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
        clientInfo: { name: "knowhow", title: "Knowhow", version: knowhowVersion() },
      });
      this.agentCapabilities = init?.agentCapabilities ?? {};
      this.agentInfo = init?.agentInfo;
      this.authMethods = init?.authMethods ?? [];
      if (init?.protocolVersion != null && init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        this.log(`ACP agent speaks protocol v${init.protocolVersion} (we speak v${ACP_PROTOCOL_VERSION})`, "warn");
      }
      if (this.opts.authMethod) await peer.request("authenticate", { methodId: this.opts.authMethod });

      const cwd = path.resolve(this.opts.cwd ?? process.cwd());
      const mcpServers = this.buildMcpServers();
      let sessionId: string | undefined;
      let res: any;
      if (this.runtimeSessionId && this.agentCapabilities?.loadSession) {
        try {
          // session/load replays history as session/update; drop it so it isn't re-rendered.
          const replay = this.mapper;
          this.mapper = new AcpUpdateMapper();
          res = await peer.request("session/load", { sessionId: this.runtimeSessionId, cwd, mcpServers });
          this.mapper.endTurn();
          this.mapper = replay;
          sessionId = this.runtimeSessionId;
          this.firstPrompt = false;
        } catch (e: any) {
          this.log(`session/load failed (${e.message}); starting a new session`, "warn");
        }
      }
      if (!sessionId) {
        if (this.runtimeSessionId) this.log(`Previous ${this.runtimeLabel} session could not be resumed; starting fresh`, "warn");
        this.firstPrompt = true;
        res = await this.newSession(peer, cwd, mcpServers);
        sessionId = res.sessionId as string;
      }
      this.sessionCostBase = this.totalCostUsd;
      this.configOptions = res?.configOptions ?? [];
      this.modes = res?.modes;
      this.runtimeSessionId = sessionId;
      await this.applySessionConfig(peer, sessionId, res);
      this.handleEvent({
        kind: "init",
        sessionId,
        model: this.currentModel() ?? res?.models?.currentModelId,
        tools: [],
        mcpServers: mcpServers.map((s) => ({ name: s.name })),
        raw: { init, session: res },
      });
      return sessionId;
    })();
    return this.sessionReady;
  }

  private async newSession(peer: JsonRpcPeer, cwd: string, mcpServers: any[]) {
    try {
      return await peer.request("session/new", { cwd, mcpServers });
    } catch (e: any) {
      if (e instanceof JsonRpcError && e.code === -32000 && this.authMethods.length && !this.opts.authMethod) {
        const methods = this.authMethods.map((m) => `${m.id} (${m.name})`).join(", ");
        throw new Error(
          `${this.runtimeLabel} requires authentication. Log in with the agent's own CLI, or set "authMethod" to one of: ${methods}. (${e.message})`
        );
      }
      throw e;
    }
  }

  private currentModel(): string | undefined {
    const opt = this.configOptions.find((o) => o?.category === "model" && o?.type === "select");
    return opt?.currentValue;
  }

  private async applySessionConfig(peer: JsonRpcPeer, sessionId: string, res: any) {
    if (this.model) {
      const opt = this.configOptions.find((o) => o?.category === "model");
      try {
        if (opt) {
          if (opt.currentValue !== this.model) {
            const r = await peer.request("session/set_config_option", { sessionId, configId: opt.id, value: this.model });
            if (r?.configOptions) this.configOptions = r.configOptions;
          }
        } else if (res?.models) {
          // unstable pre-configOptions API (older codex-acp / claude-code-acp)
          await peer.request("session/set_model", { sessionId, modelId: this.model });
          res.models.currentModelId = this.model;
        } else {
          this.log(`${this.runtimeLabel} does not expose model selection; ignoring model "${this.model}"`, "warn");
        }
      } catch (e: any) {
        this.log(`Could not set model "${this.model}": ${e.message}`, "warn");
      }
    }
    if (this.opts.mode) {
      try {
        const opt = this.configOptions.find((o) => o?.category === "mode");
        if (opt) await peer.request("session/set_config_option", { sessionId, configId: opt.id, value: this.opts.mode });
        else await peer.request("session/set_mode", { sessionId, modeId: this.opts.mode });
      } catch (e: any) {
        const avail = (this.modes?.availableModes ?? []).map((m: any) => m.id).join(", ");
        this.log(`Could not set mode "${this.opts.mode}": ${e.message}${avail ? ` (available: ${avail})` : ""}`, "warn");
      }
    }
  }

  protected startTurn(message: Message) {
    this.cancelled = false;
    this.holdProcess(true);
    const seq = ++this.turnSeq;
    void (async () => {
      const sessionId = await this.ensureSession();
      let content = message.content;
      if (this.firstPrompt && this.opts.instructions) {
        const text = typeof content === "string" ? content : "";
        content =
          typeof content === "string"
            ? `<instructions>\n${this.opts.instructions}\n</instructions>\n\n${text}`
            : [{ type: "text", text: `<instructions>\n${this.opts.instructions}\n</instructions>` }, ...(content as any[])];
      }
      this.firstPrompt = false;
      const prompt = toAcpPrompt(content, { image: !!this.agentCapabilities?.promptCapabilities?.image });
      const res = await this.peer!.request("session/prompt", { sessionId, prompt });
      if (seq !== this.turnSeq) return;
      for (const evt of this.mapper.endTurn()) this.handleEvent(evt);
      const stopReason: string = res?.stopReason ?? "end_turn";
      const text = this.mapper.takeTurnResult();
      const ok = stopReason === "end_turn" || stopReason === "cancelled";
      this.handleEvent({
        kind: "result",
        result: text || (stopReason === "cancelled" ? "Cancelled" : ""),
        isError: !ok,
        subtype: stopReason,
        sessionId,
        usage: acpPromptUsage(res?.usage),
      });
    })().catch((e: any) => {
      if (seq !== this.turnSeq) return;
      for (const evt of this.mapper.endTurn()) this.handleEvent(evt);
      if (this.killed) return this.complete(this.lastResult || "Killed");
      this.failRun(e instanceof Error ? e : new Error(String(e)));
    });
  }

  protected interruptTurn() {
    this.cancelled = true;
    if (this.peer && this.runtimeSessionId) this.peer.notify("session/cancel", { sessionId: this.runtimeSessionId });
  }

  protected isTransportLive() {
    return !!this.peer && !this.peer.isClosed;
  }

  /**
   * Between runs the process (and its live session) is kept alive, unref'd so it
   * doesn't hold Knowhow open, until an idle timeout. If it has gone away by the
   * next call, agents that support session/load are resumed from runtimeSessionId.
   */
  protected releaseTransport() {
    if (!this.child) return this.stopTransport();
    this.holdProcess(false);
    this.idleTimer = setTimeout(() => this.stopTransport(), AcpAgent.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private holdProcess(hold: boolean) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const c: any = this.child;
    if (!c) return;
    for (const h of [c, c.stdin, c.stdout, c.stderr]) {
      try { hold ? h?.ref?.() : h?.unref?.(); } catch {}
    }
  }

  protected stopTransport() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const child = this.child;
    const peer = this.peer;
    this.child = null;
    this.peer = null;
    this.sessionReady = null;
    peer?.close(new Error("ACP agent stopped"));
    if (!child) return;
    try { child.stdin?.end(); } catch {}
    const t = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, 2000);
    t.unref?.();
    child.once("exit", () => clearTimeout(t));
  }

  protected onNewTask() {
    this.sessionCostBase = 0;
    this.mapper = new AcpUpdateMapper();
    this.firstPrompt = true;
    this.cancelled = false;
  }
}

/**
 * Per-turn token usage from a `session/prompt` response (ACP `usage`:
 * inputTokens/outputTokens/thoughtTokens/cachedReadTokens/cachedWriteTokens).
 * Absent or malformed => undefined (unknown, not zero). Whitelist-only.
 */
export function acpPromptUsage(u: any): ExternalUsage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const n = (v: any) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const input = n(u.inputTokens);
  const output = n(u.outputTokens);
  if (input === undefined && output === undefined) return undefined;
  const out: ExternalUsage = {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: n(u.cachedReadTokens) ?? 0,
    cacheWriteTokens: n(u.cachedWriteTokens) ?? 0,
  };
  const thought = n(u.thoughtTokens);
  if (thought !== undefined) out.reasoningTokens = thought;
  return out;
}

let cachedVersion: string | undefined;
function knowhowVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    cachedVersion = require("../../../package.json").version;
  } catch {
    try {
      cachedVersion = require("../../../../package.json").version;
    } catch {
      cachedVersion = "0.0.0";
    }
  }
  return cachedVersion!;
}
