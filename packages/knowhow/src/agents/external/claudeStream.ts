/**
 * Pure helpers for Claude Code's `--output-format stream-json` protocol.
 *
 * `claude -p --input-format stream-json --output-format stream-json --verbose`
 * prints one JSON object per line:
 *   - {type:"system", subtype:"init", session_id, model, tools, mcp_servers}
 *   - {type:"assistant", message:{id, content:[text | tool_use | thinking], usage}}
 *   - {type:"user", message:{content:[tool_result]}}            (tool outputs)
 *   - {type:"result", subtype, result, is_error, total_cost_usd, usage, session_id, num_turns}
 *
 * `parseClaudeStreamLine` turns a line into runtime-neutral events that the
 * ClaudeCodeAgent maps onto Knowhow's agent events. The same normalized event
 * shape is meant to be produced by other external runtimes (e.g. Codex), so the
 * adapter logic can be shared.
 */
import { Message, ToolCall } from "../../clients/types";

export interface ExternalUsage {
  /** id of the provider message this usage belongs to (dedupe across content-block events) */
  messageId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Reasoning/thinking tokens, a subset already counted in outputTokens. Undefined = unknown (not zero). */
  reasoningTokens?: number;
}

/**
 * Sanitized provider rate-limit observation (Claude `rate_limit_event`). Only
 * whitelisted, bounded fields are kept; unknown fields are dropped.
 */
export interface ExternalRateLimit {
  /** bucket id as reported, e.g. "five_hour" / "seven_day" */
  bucketId: string;
  status?: string;
  /** 0..1 or 0..100 exactly as reported by the provider */
  utilization?: number;
  /** epoch seconds */
  resetsAt?: number;
  isUsingOverage?: boolean;
}

export type ExternalRuntimeEvent =
  | {
      kind: "init";
      sessionId?: string;
      model?: string;
      tools: string[];
      mcpServers: { name: string; status?: string }[];
      raw: any;
    }
  | { kind: "text"; text: string; messageId?: string; parentToolUseId?: string | null }
  | { kind: "thinking"; text: string; messageId?: string }
  | { kind: "tool_use"; toolCall: ToolCall; messageId?: string; parentToolUseId?: string | null }
  | {
      kind: "tool_result";
      toolCallId: string;
      content: string;
      isError: boolean;
      parentToolUseId?: string | null;
    }
  | { kind: "usage"; usage: ExternalUsage }
  | { kind: "rate_limit"; rateLimit: ExternalRateLimit }
  | {
      kind: "result";
      result: string;
      isError: boolean;
      subtype?: string;
      costUsd?: number;
      sessionId?: string;
      numTurns?: number;
      usage?: ExternalUsage;
    }
  | { kind: "other"; type: string; raw: any };

export function toToolCall(block: { id: string; name: string; input?: any }): ToolCall {
  return {
    id: block.id,
    type: "function",
    function: {
      name: block.name,
      arguments: JSON.stringify(block.input ?? {}),
    },
  };
}

export function toolResultText(content: any): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text") return part.text ?? "";
        if (part?.type === "image") return "[image]";
        return JSON.stringify(part);
      })
      .join("\n");
  }
  return JSON.stringify(content);
}

export function toUsage(usage: any, messageId?: string): ExternalUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const out: ExternalUsage = {
    messageId,
    inputTokens: finiteOr0(usage.input_tokens),
    outputTokens: finiteOr0(usage.output_tokens),
    cacheReadTokens: finiteOr0(usage.cache_read_input_tokens),
    cacheWriteTokens: finiteOr0(usage.cache_creation_input_tokens),
  };
  const thinking = usage.output_tokens_details?.thinking_tokens;
  if (typeof thinking === "number" && Number.isFinite(thinking) && thinking >= 0) out.reasoningTokens = thinking;
  return out;
}

function finiteOr0(v: any): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** Whitelist-map a Claude `rate_limit_event` (SDK shape: rate_limit_info) to a sanitized observation. */
export function toRateLimit(evt: any): ExternalRateLimit | undefined {
  const info = evt?.rate_limit_info;
  if (!info || typeof info !== "object") return undefined;
  const bucket = info.rateLimitType ?? info.rate_limit_type;
  const bucketId = typeof bucket === "string" && /^[\w.:-]{1,64}$/.test(bucket) ? bucket : "unknown";
  const num = (v: any) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const rl: ExternalRateLimit = { bucketId };
  if (typeof info.status === "string" && /^[\w.-]{1,32}$/.test(info.status)) rl.status = info.status;
  const util = num(info.utilization);
  if (util !== undefined) rl.utilization = util;
  const reset = num(info.resetsAt ?? info.resets_at);
  if (reset !== undefined) rl.resetsAt = reset;
  if (typeof info.isUsingOverage === "boolean") rl.isUsingOverage = info.isUsingOverage;
  return rl;
}

/** Parse one stdout line. Returns [] for blank / non-JSON lines. */
export function parseClaudeStreamLine(line: string): ExternalRuntimeEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  let evt: any;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    return [];
  }
  return mapClaudeStreamEvent(evt);
}

export function mapClaudeStreamEvent(evt: any): ExternalRuntimeEvent[] {
  if (!evt || typeof evt !== "object") return [];
  const out: ExternalRuntimeEvent[] = [];
  const parentToolUseId = evt.parent_tool_use_id ?? null;

  switch (evt.type) {
    case "system":
      if (evt.subtype === "init") {
        out.push({
          kind: "init",
          sessionId: evt.session_id,
          model: evt.model,
          tools: Array.isArray(evt.tools) ? evt.tools : [],
          mcpServers: Array.isArray(evt.mcp_servers) ? evt.mcp_servers : [],
          raw: evt,
        });
      } else {
        out.push({ kind: "other", type: `system/${evt.subtype}`, raw: evt });
      }
      break;

    case "assistant": {
      const msg = evt.message ?? {};
      const messageId: string | undefined = msg.id;
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type === "text" && block.text) {
          out.push({ kind: "text", text: block.text, messageId, parentToolUseId });
        } else if (block?.type === "thinking" && block.thinking) {
          out.push({ kind: "thinking", text: block.thinking, messageId });
        } else if (block?.type === "tool_use") {
          out.push({ kind: "tool_use", toolCall: toToolCall(block), messageId, parentToolUseId });
        }
      }
      const usage = toUsage(msg.usage, messageId);
      if (usage) out.push({ kind: "usage", usage });
      break;
    }

    case "user": {
      const content = evt.message?.content;
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === "tool_result") {
          out.push({
            kind: "tool_result",
            toolCallId: block.tool_use_id,
            content: toolResultText(block.content),
            isError: Boolean(block.is_error),
            parentToolUseId,
          });
        }
      }
      break;
    }

    case "result":
      out.push({
        kind: "result",
        result: typeof evt.result === "string" ? evt.result : "",
        isError: Boolean(evt.is_error),
        subtype: evt.subtype,
        costUsd: typeof evt.total_cost_usd === "number" ? evt.total_cost_usd : undefined,
        sessionId: evt.session_id,
        numTurns: evt.num_turns,
        usage: toUsage(evt.usage),
      });
      break;

    case "rate_limit_event": {
      const rl = toRateLimit(evt);
      if (rl) out.push({ kind: "rate_limit", rateLimit: rl });
      break;
    }

    default:
      out.push({ kind: "other", type: String(evt.type), raw: evt });
  }
  return out;
}

/** A stdin line for `--input-format stream-json`. */
export function claudeUserLine(content: Message["content"]): string {
  const normalized =
    typeof content === "string" || content == null
      ? String(content ?? "")
      : (content as any[]).map((part: any) =>
          part?.type === "text" ? { type: "text", text: part.text } : part
        );
  return (
    JSON.stringify({
      type: "user",
      message: { role: "user", content: normalized },
    }) + "\n"
  );
}

/** A stdin control request asking Claude Code to interrupt the current turn. */
export function claudeInterruptLine(requestId: string): string {
  return (
    JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "interrupt" },
    }) + "\n"
  );
}

/**
 * Render prior Knowhow threads as plain text so a fresh Claude Code process can
 * pick up a resumed/forked Knowhow task that has no Claude session id.
 */
export function historyAsContext(messages: Message[] = []): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const text =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p: any) => (p?.type === "text" ? p.text : "")).join("")
          : "";
    if (m.role === "tool") {
      lines.push(`[tool result ${m.tool_call_id ?? ""}]: ${text.slice(0, 2000)}`);
    } else {
      const calls = (m.tool_calls ?? [])
        .map((c) => `[called ${c.function.name}(${c.function.arguments.slice(0, 500)})]`)
        .join(" ");
      if (text || calls) lines.push(`${m.role}: ${[text, calls].filter(Boolean).join(" ")}`);
    }
  }
  return lines.join("\n");
}
