import {
  buildChatGptResponsesBody,
  CHATGPT_FORBIDDEN_FIELDS,
  ChatGptPlanClient,
  parseSseEvents,
} from "../../../src/clients/chatgptPlan";
import { CompletionOptions } from "../../../src/clients/types";

const sse = (events: any[]) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

function streamResponse(text: string, status = 200) {
  return new Response(text, { status, headers: { "content-type": "text/event-stream" } });
}

const tools: CompletionOptions["tools"] = [
  {
    type: "function",
    function: {
      name: "readFile",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
];

const completedEvents = [
  { type: "response.output_text.delta", delta: "Hel" },
  { type: "response.output_text.delta", delta: "lo" },
  {
    type: "response.completed",
    response: {
      id: "resp_1",
      output: [
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "think" }], encrypted_content: "enc" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello" }] },
        { type: "function_call", call_id: "call_1", name: "readFile", namespace: "knowhow", arguments: '{"path":"a"}' },
      ],
      usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } },
    },
  },
];

function client(responses: Response[], calls: any[] = []) {
  return new ChatGptPlanClient({
    fetch: (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return responses.shift()!;
    }) as any,
    getAccessToken: async () => "tok",
    forceRefresh: async () => undefined,
  });
}

describe("buildChatGptResponsesBody", () => {
  const body = buildChatGptResponsesBody({
    model: "gpt-5.5",
    max_tokens: 1000,
    reasoning_effort: "high",
    store: true,
    previous_response_id: "resp_x",
    tools,
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "readFile", arguments: "{}" } }],
        _reasoning_details: { provider: "chatgpt", items: [{ type: "reasoning", id: "rs_1" }] },
      } as any,
      { role: "tool", tool_call_id: "call_1", content: "file body" },
    ],
  });

  it("always sends store:false and stream:true with no forbidden fields", () => {
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    for (const f of CHATGPT_FORBIDDEN_FIELDS) expect(body).not.toHaveProperty(f);
  });

  it("folds system messages into instructions", () => {
    expect(body.instructions).toBe("You are helpful.");
    expect(body.input.some((i: any) => i.role === "system")).toBe(false);
  });

  it("groups tools in the knowhow namespace and round-trips function calls with it", () => {
    expect(body.tools).toEqual([
      expect.objectContaining({
        type: "namespace",
        name: "knowhow",
        tools: [expect.objectContaining({ type: "function", name: "readFile" })],
      }),
    ]);
    const fc = body.input.find((i: any) => i.type === "function_call");
    expect(fc).toMatchObject({ call_id: "call_1", name: "readFile", namespace: "knowhow" });
    expect(body.input.find((i: any) => i.type === "function_call_output")).toMatchObject({
      call_id: "call_1",
      output: "file body",
    });
    // reasoning item re-injected before the call
    expect(body.input.findIndex((i: any) => i.type === "reasoning")).toBeLessThan(
      body.input.indexOf(fc)
    );
  });

  it("requests reasoning effort and encrypted reasoning", () => {
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
  });

  it("drops reasoning items produced by other providers", () => {
    const b = buildChatGptResponsesBody({
      model: "m",
      messages: [
        { role: "assistant", content: "x", _reasoning_details: { provider: "openai", items: [{ type: "reasoning" }] } } as any,
      ],
    });
    expect(b.input).toEqual([{ role: "assistant", content: "x" }]);
  });
});

describe("parseSseEvents", () => {
  it("handles events split across chunks", async () => {
    const text = sse(completedEvents);
    async function* chunks() {
      for (let i = 0; i < text.length; i += 7) yield new TextEncoder().encode(text.slice(i, i + 7));
    }
    const out: any[] = [];
    for await (const e of parseSseEvents(chunks())) out.push(e);
    expect(out.map((e) => e.type)).toEqual(completedEvents.map((e) => e.type));
  });
});

describe("ChatGptPlanClient", () => {
  it("parses a completed stream into text, tool calls, reasoning and usage", async () => {
    const calls: any[] = [];
    const c = client([streamResponse(sse(completedEvents))], calls);
    const res = await c.createChatCompletion({ model: "gpt-5.5", messages: [{ role: "user", content: "hi" }], tools });
    const msg = res.choices[0].message;
    expect(msg.content).toBe("Hello");
    expect(msg.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "readFile", arguments: '{"path":"a"}' } },
    ]);
    expect(msg.reasoning_summary).toBe("think");
    expect(msg._reasoning_details?.provider).toBe("chatgpt");
    expect(res.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } });
    expect(res.usd_cost).toBe(0);
    expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0].init.headers.accept).toBe("text/event-stream");
    expect(calls[0].init.headers.authorization).toBe("Bearer tok");
  });

  it("streams deltas then a done chunk", async () => {
    const c = client([streamResponse(sse(completedEvents))]);
    const chunks: any[] = [];
    for await (const ch of c.createChatCompletionStream!({ model: "m", messages: [{ role: "user", content: "hi" }] })) {
      chunks.push(ch);
    }
    expect(chunks.filter((c) => c.delta).map((c) => c.delta).join("")).toBe("Hello");
    expect(chunks[chunks.length - 1]).toMatchObject({ done: true, usd_cost: 0 });
  });

  it("treats failed / incomplete / interrupted streams as errors", async () => {
    const opts = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };
    await expect(
      client([
        streamResponse(sse([{ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }])),
      ]).createChatCompletion(opts)
    ).rejects.toThrow(/chatgpt.com\/settings\/usage/);
    await expect(
      client([streamResponse(sse([{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }]))]).createChatCompletion(opts)
    ).rejects.toThrow(/incomplete/);
    await expect(
      client([streamResponse(sse([{ type: "response.output_text.delta", delta: "x" }]))]).createChatCompletion(opts)
    ).rejects.toThrow(/ended before completion/);
  });

  it("maps pre-stream HTTP errors (detail bodies and error codes)", async () => {
    const opts = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };
    await expect(
      client([new Response(JSON.stringify({ error: { code: "subscription_sharing_user_not_eligible" } }), { status: 403 })]).createChatCompletion(opts)
    ).rejects.toThrow(/not eligible/);
    await expect(
      client([new Response(JSON.stringify({ detail: "Service unavailable" }), { status: 503 })]).createChatCompletion(opts)
    ).rejects.toThrow(/Service unavailable/);
  });

  it("refreshes once on 401 and retries", async () => {
    const refresh = jest.fn(async () => undefined);
    const calls: any[] = [];
    const responses = [new Response("{}", { status: 401 }), streamResponse(sse(completedEvents))];
    const c = new ChatGptPlanClient({
      fetch: (async (url: any, init: any) => {
        calls.push(init);
        return responses.shift()!;
      }) as any,
      getAccessToken: async () => "tok",
      forceRefresh: refresh,
    });
    const res = await c.createChatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] });
    expect(res.choices[0].message.content).toBe("Hello");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });

  it("does not retry 429s", async () => {
    const calls: any[] = [];
    const c = client([new Response(JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }), { status: 429 })], calls);
    await expect(c.createChatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/Manage usage/);
    expect(calls).toHaveLength(1);
  });

  it("lists only visible plan models for completion, nothing for other modalities", async () => {
    const c = client([
      new Response(
        JSON.stringify({
          models: [
            { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list" },
            { slug: "hidden", visibility: "hide" },
          ],
        }),
        { status: 200 }
      ),
    ]);
    expect(await c.getModels("embedding")).toEqual([]);
    expect(await c.getModels("completion")).toEqual([{ id: "gpt-5.5" }]);
    expect(await c.getModels()).toEqual([{ id: "gpt-5.5" }]); // cached
    await expect(c.createEmbedding({ input: "x" })).rejects.toThrow(/Embeddings/);
  });
});
