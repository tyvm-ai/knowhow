/**
 * `chatgpt` provider: OpenAI Responses API billed to the user's ChatGPT plan
 * via "Sign in with ChatGPT" (see ../auth/chatgptPlan.ts).
 *
 * Plan-usage rules (developers.openai.com/siwc):
 *  - POST /v1/responses with store:false and stream:true, full history in
 *    `input` (no previous_response_id), no system-role items (instructions).
 *  - Function tools must be grouped in a namespace; returned function_call
 *    items carry `namespace` and must be round-tripped with it.
 *  - Several request fields are forbidden (temperature, max_output_tokens, ...).
 *  - No hosted tools, embeddings, audio or Files API. Don't retry 429s.
 */
import {
  CompletionOptions,
  CompletionResponse,
  EmbeddingOptions,
  EmbeddingResponse,
  GenericClient,
  Message,
  ModelModality,
  StreamChunk,
  ToolCall,
} from "./types";
import { flattenToolChanges } from "./toolChanges";
import { emitResponseMetadata } from "./responseMetadata";
import { ContextLimits } from "./contextLimits";
import {
  CHATGPT_API_BASE,
  CHATGPT_MANAGE_USAGE_URL,
  ChatGptPlanError,
  getValidChatGptAccessToken,
  refreshChatGptProfile,
} from "../auth/chatgptPlan";

export const CHATGPT_TOOL_NAMESPACE = "knowhow";
export const CHATGPT_PROVIDER_ID = "chatgpt";

/** Request fields plan usage rejects; stripped defensively from every body. */
export const CHATGPT_FORBIDDEN_FIELDS = [
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
  "previous_response_id",
];

const MAX_TOOL_OUTPUT = 10_485_000;

function toResponseContent(content: Message["content"]): any {
  if (!Array.isArray(content)) return content || "";
  return content.map((part) => {
    if (part.type === "text") return { type: "input_text", text: part.text };
    if (part.type === "image_url") {
      return {
        type: "input_image",
        image_url: part.image_url.url,
        detail: part.image_url.detail || "auto",
      };
    }
    throw new ChatGptPlanError(
      "subscription_sharing_unsupported_capability",
      `${part.type} content is not supported with ChatGPT plan usage`
    );
  });
}

function reasoningItemsOf(msg: any): any[] {
  const d = msg?._reasoning_details;
  if (d && d.provider === CHATGPT_PROVIDER_ID && Array.isArray(d.items)) return d.items;
  return [];
}

function mapEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  if (effort === "max") return "xhigh";
  return effort;
}

export interface BuildBodyOptions {
  /** Ask for encrypted reasoning items to round-trip (default true). */
  includeReasoning?: boolean;
}

/** Shape a Knowhow completion request into a plan-usage Responses body. */
export function buildChatGptResponsesBody(
  options: CompletionOptions,
  build: BuildBodyOptions = {}
): Record<string, any> {
  const opts = flattenToolChanges(options);
  const instructions =
    opts.messages
      .filter((m) => m.role === "system")
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : (m.content ?? [])
              .filter((p: any) => p.type === "text")
              .map((p: any) => p.text)
              .join("\n")
      )
      .join("\n")
      .trim() || undefined;

  const input: any[] = [];
  for (const msg of opts.messages) {
    if (msg.role === "system") continue;
    if (msg.role === "tool") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const images = parts.filter((p) => p.type === "image_url");
      const text =
        typeof msg.content === "string"
          ? msg.content
          : parts
              .filter((p) => p.type === "text")
              .map((p: any) => p.text)
              .join("\n") || "Image output attached in the following user message.";
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output:
          text.length > MAX_TOOL_OUTPUT
            ? text.slice(0, MAX_TOOL_OUTPUT) + "\n\n[TRUNCATED: output exceeded 10MB API limit]"
            : text,
      });
      if (images.length) input.push({ role: "user", content: toResponseContent(images) });
      continue;
    }
    if (msg.role === "assistant") {
      input.push(...reasoningItemsOf(msg));
      const hasText =
        typeof msg.content === "string" ? !!msg.content : !!msg.content?.length;
      if (hasText) input.push({ role: "assistant", content: toResponseContent(msg.content) });
      for (const tc of msg.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.function.name,
          namespace: CHATGPT_TOOL_NAMESPACE,
          arguments: tc.function.arguments,
        });
      }
      continue;
    }
    input.push({ role: msg.role, content: toResponseContent(msg.content) });
  }

  const functions = (opts.tools ?? []).map((t) => ({
    type: "function",
    name: t.function.name,
    description: t.function.description ?? "",
    parameters: t.function.parameters,
    strict: false,
  }));

  const effort = mapEffort(opts.reasoning_effort);
  const reasoningOff = effort === "none";
  const includeReasoning = build.includeReasoning !== false && !reasoningOff;

  const body: Record<string, any> = {
    model: opts.model,
    input,
    store: false,
    stream: true,
    ...(instructions && { instructions }),
    ...(opts.cache_key && { prompt_cache_key: opts.cache_key }),
    ...((effort || opts.reasoning_summary) && {
      reasoning: {
        ...(effort && { effort }),
        ...(opts.reasoning_summary && !reasoningOff && { summary: "auto" }),
      },
    }),
    ...(includeReasoning && { include: ["reasoning.encrypted_content"] }),
    ...(functions.length && {
      tools: [
        {
          type: "namespace",
          name: CHATGPT_TOOL_NAMESPACE,
          description: "Knowhow agent tools",
          tools: functions,
        },
      ],
      tool_choice: opts.tool_choice ?? "auto",
    }),
  };
  for (const field of CHATGPT_FORBIDDEN_FIELDS) delete body[field];
  return body;
}


// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

/** Parse a text/event-stream body into JSON events. */
export async function* parseSseEvents(
  body: AsyncIterable<Uint8Array | string>
): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buf = "";
  const flush = function* (block: string) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data || data === "[DONE]") return;
    try {
      yield JSON.parse(data);
    } catch {
      // ignore keep-alives / malformed frames
    }
  };
  for await (const chunk of body) {
    buf += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(buf[idx] === "\r" ? idx + 4 : idx + 2);
      yield* flush(block);
    }
  }
  if (buf.trim()) yield* flush(buf);
}

function errorFromPayload(err: any, status?: number): ChatGptPlanError {
  const code = err?.code ?? err?.type ?? "chatgpt_error";
  return new ChatGptPlanError(String(code), err?.message, status, err?.param);
}

/** Accumulates stream events into a final Responses `response` object. */
export class ResponsesStreamAccumulator {
  text = "";
  items: any[] = [];
  completed?: any;

  /** Returns a text delta to surface, if any. Throws on failure events. */
  push(event: any): string | undefined {
    switch (event?.type) {
      case "response.output_text.delta":
        this.text += event.delta ?? "";
        return event.delta || undefined;
      case "response.output_item.done":
        if (event.item) this.items.push(event.item);
        return undefined;
      case "response.completed":
        this.completed = event.response ?? {};
        return undefined;
      case "response.failed":
        throw errorFromPayload(event.response?.error ?? { code: "response_failed" });
      case "response.incomplete": {
        const reason = event.response?.incomplete_details?.reason ?? "unknown";
        throw new ChatGptPlanError("response_incomplete", `ChatGPT response was incomplete (${reason}).`);
      }
      case "error":
        throw errorFromPayload(event.error ?? event);
      default:
        return undefined;
    }
  }

  /** Final output items; throws if the stream ended without `response.completed`. */
  finish(): { output: any[]; usage?: any; id?: string } {
    if (!this.completed) {
      throw new ChatGptPlanError(
        "stream_interrupted",
        "The ChatGPT response stream ended before completion."
      );
    }
    const output =
      Array.isArray(this.completed.output) && this.completed.output.length
        ? this.completed.output
        : this.items;
    return { output, usage: this.completed.usage, id: this.completed.id };
  }
}

/** Map a completed Responses output into Knowhow's CompletionResponse. */
export function toCompletionResponse(
  model: string,
  final: { output: any[]; usage?: any; id?: string }
): CompletionResponse {
  let text: string | null = null;
  let summary: string | undefined;
  const toolCalls: ToolCall[] = [];
  const reasoning: any[] = [];
  for (const item of final.output) {
    if (item?.type === "message") {
      for (const part of item.content ?? []) {
        if (part?.type === "output_text") text = (text ?? "") + part.text;
      }
    } else if (item?.type === "reasoning") {
      reasoning.push(item);
      for (const part of item.summary ?? []) {
        const t = typeof part === "string" ? part : part?.text;
        if (t) summary = (summary ?? "") + t;
      }
    } else if (item?.type === "function_call") {
      toolCalls.push({
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: item.arguments ?? "{}" },
      });
    }
  }
  const u = final.usage;
  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: text,
          ...(toolCalls.length && { tool_calls: toolCalls }),
          ...(summary && { reasoning_summary: summary }),
          ...(reasoning.length && {
            _reasoning_details: { provider: CHATGPT_PROVIDER_ID, items: reasoning },
          }),
        },
      },
    ],
    model,
    usage: u
      ? {
          prompt_tokens: u.input_tokens ?? 0,
          completion_tokens: u.output_tokens ?? 0,
          total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
          prompt_tokens_details: {
            cached_tokens: u.input_tokens_details?.cached_tokens ?? 0,
          },
          ...(u.output_tokens_details?.reasoning_tokens != null && {
            output_tokens_details: {
              reasoning_tokens: u.output_tokens_details.reasoning_tokens,
            },
          }),
        }
      : undefined,
    // Billed to the ChatGPT plan, not per token.
    usd_cost: 0,
    response_id: final.id,
  };
}

/** Turn a non-2xx HTTP body into a ChatGptPlanError. */
export function errorFromHttp(status: number, bodyText: string): ChatGptPlanError {
  let body: any;
  try {
    body = JSON.parse(bodyText);
  } catch {
    body = undefined;
  }
  const err = body?.error ?? (typeof body?.detail === "object" ? body.detail : undefined);
  if (err && typeof err === "object") return errorFromPayload(err, status);
  const detail =
    typeof body?.detail === "string" ? body.detail : bodyText.slice(0, 500) || `HTTP ${status}`;
  const code =
    status === 429
      ? "subscription_sharing_usage_limit_exceeded"
      : status === 401
      ? "subscription_sharing_invalid_user"
      : `http_${status}`;
  return new ChatGptPlanError(code, detail, status);
}


// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

type FetchLike = typeof fetch;

export interface ChatGptPlanClientOptions {
  fetch?: FetchLike;
  getAccessToken?: () => Promise<string>;
  forceRefresh?: () => Promise<unknown>;
  baseUrl?: string;
}

export class ChatGptPlanClient implements GenericClient {
  private fetchImpl: FetchLike;
  private getToken: () => Promise<string>;
  private forceRefresh: () => Promise<unknown>;
  private baseUrl: string;
  private modelCache?: Promise<{ id: string; name?: string }[]>;

  static readonly manageUsageUrl = CHATGPT_MANAGE_USAGE_URL;

  constructor(opts: ChatGptPlanClientOptions = {}) {
    this.fetchImpl = opts.fetch ?? ((input: any, init?: any) => fetch(input, init));
    this.getToken = opts.getAccessToken ?? getValidChatGptAccessToken;
    this.forceRefresh = opts.forceRefresh ?? (() => refreshChatGptProfile(true));
    this.baseUrl = opts.baseUrl ?? CHATGPT_API_BASE;
  }

  /** Plan usage authenticates with Sign in with ChatGPT, not API keys. */
  setKey(_key: string) {}

  /** Authenticated request; refreshes once and retries on 401. Never retries 429. */
  private async request(
    path: string,
    init: RequestInit,
    options?: Pick<CompletionOptions, "onResponseMetadata">
  ): Promise<Response> {
    let refreshed = false;
    for (;;) {
      const token = await this.getToken();
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        redirect: "manual",
        headers: { ...(init.headers as any), authorization: `Bearer ${token}` },
      });
      emitResponseMetadata(options, {
        statusCode: res.status,
        headers: res.headers,
        requestId: res.headers?.get?.("x-request-id"),
      });
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        await res.text().catch(() => "");
        await this.forceRefresh();
        continue;
      }
      if (res.status >= 300) {
        throw errorFromHttp(res.status, await res.text().catch(() => ""));
      }
      return res;
    }
  }

  private async *streamEvents(options: CompletionOptions): AsyncGenerator<any> {
    const body = buildChatGptResponsesBody(options);
    const res = await this.request(
      "/v1/responses",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        signal: options.signal,
      },
      options
    );
    if (!res.body) throw new ChatGptPlanError("stream_interrupted", "Empty response body.");
    yield* parseSseEvents(res.body as any);
  }

  async createChatCompletion(options: CompletionOptions): Promise<CompletionResponse> {
    const acc = new ResponsesStreamAccumulator();
    for await (const event of this.streamEvents(options)) acc.push(event);
    return toCompletionResponse(options.model, acc.finish());
  }

  async *createChatCompletionStream(options: CompletionOptions): AsyncGenerator<StreamChunk> {
    const acc = new ResponsesStreamAccumulator();
    for await (const event of this.streamEvents(options)) {
      const delta = acc.push(event);
      if (delta) yield { delta, done: false };
    }
    const result = toCompletionResponse(options.model, acc.finish());
    yield { done: true, usage: result.usage, usd_cost: 0 };
  }

  async createEmbedding(_options: EmbeddingOptions): Promise<EmbeddingResponse> {
    throw new ChatGptPlanError(
      "subscription_sharing_unsupported_capability",
      "Embeddings are not available with ChatGPT plan usage"
    );
  }

  /** Models available to the signed-in plan (`GET /v1/models` → `.models`). */
  async listPlanModels(): Promise<{ id: string; name?: string }[]> {
    if (!this.modelCache) {
      this.modelCache = (async () => {
        const res = await this.request("/v1/models", {
          method: "GET",
          headers: { accept: "application/json" },
        });
        const body: any = await res.json();
        const list: any[] = Array.isArray(body?.models)
          ? body.models
          : Array.isArray(body?.data)
          ? body.data
          : [];
        return list
          .filter((m) => m && (m.visibility === undefined || m.visibility === "list"))
          .map((m) => ({ id: m.slug ?? m.id, name: m.display_name }))
          .filter((m) => typeof m.id === "string" && m.id);
      })().catch((err) => {
        this.modelCache = undefined;
        throw err;
      });
    }
    return this.modelCache;
  }

  async getModels(modality?: ModelModality): Promise<{ id: string }[]> {
    if (modality && modality !== "completion") return [];
    return (await this.listPlanModels()).map(({ id }) => ({ id }));
  }

  getContextLimit(model: string): { contextLimit: number; threshold: number } | undefined {
    const contextLimit = ContextLimits[model];
    return contextLimit === undefined ? undefined : { contextLimit, threshold: contextLimit };
  }
}
