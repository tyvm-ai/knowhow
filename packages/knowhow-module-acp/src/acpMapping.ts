/**
 * Pure helpers mapping the Agent Client Protocol (client side) onto Knowhow's
 * runtime-neutral ExternalRuntimeEvents, so AcpAgent can reuse the shared
 * ExternalCliAgent event plumbing.
 *
 *   session/update agent_message_chunk  → buffered → text
 *   session/update agent_thought_chunk  → buffered → thinking
 *   session/update tool_call(_update)   → tool_use, then tool_result on completed/failed
 *   session/update usage_update         → other("usage_update") (cost handled by AcpAgent)
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { ExternalRuntimeEvent, Message } from "@tyvm/knowhow/sdk";
import { toToolCall } from "@tyvm/knowhow/sdk";

const MAX_TOOL_OUTPUT = 50_000;

/** Text of one ACP ContentBlock. */
export function acpContentBlockText(block: any): string {
  if (!block) return "";
  switch (block.type) {
    case "text":
      return block.text ?? "";
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    case "resource_link":
      return `[${block.name ?? block.title ?? "resource"}](${block.uri})`;
    case "resource": {
      const r = block.resource ?? {};
      return r.text != null ? `<resource uri="${r.uri}">\n${r.text}\n</resource>` : `[resource ${r.uri}]`;
    }
    default:
      return typeof block === "string" ? block : JSON.stringify(block);
  }
}

/** Text of ACP ToolCallContent[] (content blocks, diffs, terminals). */
export function acpToolContentText(content: any[] | undefined | null): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      if (c?.type === "content") return acpContentBlockText(c.content);
      if (c?.type === "diff") {
        const oldLines = c.oldText == null ? 0 : String(c.oldText).split("\n").length;
        const newLines = String(c.newText ?? "").split("\n").length;
        const verb = c.oldText == null ? "created" : "edited";
        return `[diff] ${verb} ${c.path} (${oldLines} → ${newLines} lines)`;
      }
      if (c?.type === "terminal") return `[terminal ${c.terminalId}]`;
      return JSON.stringify(c);
    })
    .filter(Boolean)
    .join("\n");
}

function rawOutputText(raw: any): string {
  if (raw == null) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw?.output === "string") return raw.output;
  if (typeof raw?.stdout === "string") return [raw.stdout, raw.stderr].filter(Boolean).join("\n");
  return JSON.stringify(raw);
}

interface ToolState {
  id: string;
  title?: string;
  name?: string;
  kind?: string;
  rawInput?: any;
  locations?: any[];
  status?: string;
  content?: any[];
  rawOutput?: any;
  started: boolean;
  finished: boolean;
  /** The ToolCall object handed out in tool_use; its arguments are refreshed as input streams in. */
  toolCall?: ReturnType<typeof toToolCall>;
}

function hasInput(raw: any) {
  if (raw == null) return false;
  if (typeof raw === "object") return Object.keys(raw).length > 0;
  return raw !== "";
}

/**
 * Stateful mapper for one ACP session. Feed every `session/update` params
 * object to `update()`, and call `endTurn()` when `session/prompt` resolves.
 */
export class AcpUpdateMapper {
  private text = "";
  private textMessageId: string | undefined;
  private thought = "";
  private tools = new Map<string, ToolState>();
  /** Text segments emitted during the current turn. */
  turnTexts: string[] = [];

  update(params: any): ExternalRuntimeEvent[] {
    const u = params?.update ?? params;
    const out: ExternalRuntimeEvent[] = [];
    switch (u?.sessionUpdate) {
      case "agent_message_chunk": {
        const t = acpContentBlockText(u.content);
        if (u.messageId && this.textMessageId && u.messageId !== this.textMessageId) out.push(...this.flushText());
        if (u.messageId) this.textMessageId = u.messageId;
        out.push(...this.flushThought());
        this.text += t;
        break;
      }
      case "agent_thought_chunk":
        this.thought += acpContentBlockText(u.content);
        break;
      case "tool_call":
      case "tool_call_update":
        out.push(...this.flushThought(), ...this.flushText(), ...this.tool(u));
        break;
      case "usage_update":
        out.push({ kind: "other", type: "usage_update", raw: u });
        break;
      case "user_message_chunk":
        break;
      default:
        if (u?.sessionUpdate) out.push({ kind: "other", type: u.sessionUpdate, raw: u });
    }
    return out;
  }

  /** Flush buffers at the end of a prompt turn. Returns pending events; resets turn state. */
  endTurn(): ExternalRuntimeEvent[] {
    const out = [...this.flushThought(), ...this.flushText()];
    // Tools the agent never finished (e.g. cancelled): close them so the UI isn't left hanging.
    for (const t of this.tools.values()) {
      if (!t.started) {
        t.started = true;
        out.push({ kind: "tool_use", toolCall: toToolCall({ id: t.id, name: acpToolName(t), input: acpToolInput(t) }) });
      }
      if (!t.finished) {
        t.finished = true;
        out.push({ kind: "tool_result", toolCallId: t.id, content: "(no result: turn ended)", isError: true });
      }
    }
    this.tools.clear();
    return out;
  }

  /** The turn's final answer: the last text segment (falls back to all text). */
  takeTurnResult(): string {
    const texts = this.turnTexts;
    this.turnTexts = [];
    return texts.length ? texts[texts.length - 1] : "";
  }

  private flushText(): ExternalRuntimeEvent[] {
    const text = this.text;
    const messageId = this.textMessageId;
    this.text = "";
    this.textMessageId = undefined;
    if (!text.trim()) return [];
    this.turnTexts.push(text);
    return [{ kind: "text", text, messageId }];
  }

  private flushThought(): ExternalRuntimeEvent[] {
    const text = this.thought;
    this.thought = "";
    return text.trim() ? [{ kind: "thinking", text }] : [];
  }

  private tool(u: any): ExternalRuntimeEvent[] {
    const id = String(u.toolCallId ?? "");
    if (!id) return [];
    let t = this.tools.get(id);
    if (!t) {
      t = { id, started: false, finished: false };
      this.tools.set(id, t);
    }
    for (const k of ["title", "name", "kind", "rawInput", "locations", "status", "content", "rawOutput"] as const) {
      if (u[k] !== undefined && u[k] !== null) (t as any)[k] = u[k];
    }
    const out: ExternalRuntimeEvent[] = [];
    const done = t.status === "completed" || t.status === "failed";
    // Some agents announce a tool before its input is known (rawInput {}), then
    // stream it via tool_call_update: wait for input (or progress) before tool_use.
    if (!t.started && (hasInput(t.rawInput) || t.status === "in_progress" || done)) {
      t.started = true;
      t.toolCall = toToolCall({ id, name: acpToolName(t), input: acpToolInput(t) });
      out.push({ kind: "tool_use", toolCall: t.toolCall });
    } else if (t.toolCall) {
      t.toolCall.function.arguments = JSON.stringify(acpToolInput(t));
    }
    if (t.started && !t.finished && (t.status === "completed" || t.status === "failed")) {
      t.finished = true;
      let content = acpToolContentText(t.content) || rawOutputText(t.rawOutput);
      if (content.length > MAX_TOOL_OUTPUT) content = content.slice(0, MAX_TOOL_OUTPUT) + "\n…(truncated)";
      out.push({ kind: "tool_result", toolCallId: id, content, isError: t.status === "failed" });
    }
    return out;
  }
}

/** Tool name shown in Knowhow's renderer: explicit name, else the ACP kind (read/edit/execute/...). */
export function acpToolName(t: { name?: string; kind?: string; title?: string }): string {
  if (t.name) return t.name;
  if (t.kind && t.kind !== "other") return t.kind;
  return t.title?.split(/\s/)[0] || "tool";
}

function acpToolInput(t: ToolState): any {
  const input: any = {};
  if (t.title) input.title = t.title;
  if (t.rawInput && typeof t.rawInput === "object" && !Array.isArray(t.rawInput)) Object.assign(input, t.rawInput);
  else if (t.rawInput !== undefined) input.input = t.rawInput;
  if (t.locations?.length && !input.path) input.locations = t.locations.map((l: any) => l.path + (l.line ? `:${l.line}` : ""));
  return input;
}

/**
 * Knowhow message content → ACP prompt ContentBlock[].
 * Images become image blocks only when the agent advertised promptCapabilities.image.
 */
export function toAcpPrompt(content: Message["content"], opts: { image?: boolean } = {}): any[] {
  if (content == null) return [{ type: "text", text: "" }];
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [{ type: "text", text: JSON.stringify(content) }];
  const blocks: any[] = [];
  for (const part of content as any[]) {
    if (typeof part === "string") blocks.push({ type: "text", text: part });
    else if (part?.type === "text") blocks.push({ type: "text", text: part.text ?? "" });
    else if (part?.type === "image_url") {
      const url: string = part.image_url?.url ?? "";
      const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
      if (opts.image && m) blocks.push({ type: "image", mimeType: m[1], data: m[2] });
      else if (opts.image && url) blocks.push({ type: "resource_link", uri: url, name: "image" });
      else blocks.push({ type: "text", text: `[image omitted: ${m ? "inline data" : url}]` });
    } else blocks.push({ type: "text", text: JSON.stringify(part) });
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}

/** Resolve a command to an absolute path (ACP requires absolute MCP commands). */
export function resolveAbsoluteCommand(command: string): string {
  if (path.isAbsolute(command)) return command;
  if (command.includes("/")) return path.resolve(command);
  try {
    const which = process.platform === "win32" ? "where" : "which";
    const found = execFileSync(which, [command], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)[0]
      .trim();
    if (found && fs.existsSync(found)) return found;
  } catch {}
  return command;
}

/**
 * Convert Claude-style `mcpServers` entries ({command,args,env:{}} | {type:"http",url,headers})
 * into ACP `session/new` McpServer[] entries.
 */
export function toAcpMcpServers(
  servers: Record<string, any> | undefined,
  caps: { http?: boolean; sse?: boolean } = {}
): any[] {
  const out: any[] = [];
  for (const [name, s] of Object.entries(servers ?? {})) {
    if (!s) continue;
    const kv = (o: Record<string, string> | undefined) =>
      Object.entries(o ?? {}).map(([k, v]) => ({ name: k, value: String(v) }));
    if (s.command) {
      out.push({ name, command: resolveAbsoluteCommand(s.command), args: s.args ?? [], env: kv(s.env) });
    } else if (s.url) {
      const type = s.type === "sse" ? "sse" : "http";
      if (!caps[type]) continue; // agent can't use it
      out.push({ type, name, url: s.url, headers: kv(s.headers) });
    }
  }
  return out;
}

/** Pick a permission option per policy. */
export function choosePermissionOption(
  options: { optionId: string; kind?: string }[] = [],
  policy: "allow" | "allow_always" | "reject" = "allow"
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  const byKind = (...kinds: string[]) => {
    for (const k of kinds) {
      const o = options.find((x) => x.kind === k);
      if (o) return o;
    }
    return undefined;
  };
  const pick =
    policy === "reject"
      ? byKind("reject_once", "reject_always")
      : policy === "allow_always"
      ? byKind("allow_always", "allow_once")
      : byKind("allow_once", "allow_always");
  if (pick) return { outcome: "selected", optionId: pick.optionId };
  return { outcome: "cancelled" };
}
