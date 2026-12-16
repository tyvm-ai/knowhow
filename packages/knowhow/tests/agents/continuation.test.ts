import {
  shouldNagForRequiredTool,
  buildRequiredToolNag,
  isFinalAnswerReuse,
  isFinalAnswerReuseCall,
  normalizePlainFinalAnswer,
  resolveFinalAnswerReuse,
  messageText,
  findReusableAssistantContent,
} from "../../src/agents/base/continuation";
import { finalAnswer } from "../../src/agents/tools/finalAnswer";
describe("plain final_answer", () => {
  const marker = { role: "assistant" as const, content: "final_answer" };
  const normalized = normalizePlainFinalAnswer(marker);
  const call = normalized.tool_calls![0];

  it("reuses the newest non-marker assistant text", () => {
    const answer = findReusableAssistantContent([
      { ...marker, content: "old" },
      { ...marker, content: "latest" },
      marker,
      normalized,
    ]);
    const resolved = resolveFinalAnswerReuse(call, answer);
    expect(JSON.parse(resolved.function.arguments)).toEqual({ answer: "latest" });
  });

  it("routes missing content to the unresolved-call guard", () => {
    expect(normalized.content).toBe("");
    const answer = findReusableAssistantContent([normalized]);
    expect(isFinalAnswerReuseCall(resolveFinalAnswerReuse(call, answer))).toBe(true);
  });

  it("leaves real calls and prose alone", () => {
    const prose = { ...marker, content: "Use final_answer here" };
    expect(normalizePlainFinalAnswer(prose)).toBe(prose);
    expect(normalizePlainFinalAnswer(normalized)).toBe(normalized);
  });
});


describe("shouldNagForRequiredTool", () => {
  it("does not nag after tool results", () => {
    expect(
      shouldNagForRequiredTool([
        { role: "user" },
        { role: "assistant", tool_calls: [{ id: "1" } as any] },
        { role: "tool" },
      ])
    ).toBe(false);
  });

  it("nags when the assistant ended with plain text", () => {
    expect(
      shouldNagForRequiredTool([{ role: "user" }, { role: "assistant" }])
    ).toBe(true);
    expect(
      shouldNagForRequiredTool([
        { role: "user" },
        { role: "assistant", tool_calls: [] },
      ])
    ).toBe(true);
  });

  it("does not nag when the last message is a user message or empty", () => {
    expect(shouldNagForRequiredTool([{ role: "user" }])).toBe(false);
    expect(shouldNagForRequiredTool([])).toBe(false);
  });

  it("does not nag for an assistant message that has tool calls", () => {
    expect(
      shouldNagForRequiredTool([
        { role: "assistant", tool_calls: [{ id: "1" } as any] },
      ])
    ).toBe(false);
  });

  it("builds a nag with required tools and status", () => {
    const text = buildRequiredToolNag(["finalAnswer"], "Task spend: $1");
    expect(text).toContain('["finalAnswer"]');
    expect(text).toContain("Task spend: $1");
    expect(text).not.toContain("Shortcut");
  });
});

describe("finalAnswer reuse sentinel", () => {
  const call = (args: any, name = "finalAnswer") => ({
    id: "1",
    type: "function",
    function: { name, arguments: args },
  });

  it("recognises sentinel variants", () => {
    for (const s of ["final_answer", "finalAnswer", '"final_answer"', "Final Answer", " final_answer. "]) {
      expect(isFinalAnswerReuse(s)).toBe(true);
    }
    expect(isFinalAnswerReuse("final answer is 42")).toBe(false);
    expect(isFinalAnswerReuse(undefined)).toBe(false);
  });

  it("substitutes previous content for the sentinel (JSON string args)", () => {
    const out = resolveFinalAnswerReuse(
      call(JSON.stringify({ answer: "final_answer" })),
      "The answer is 42"
    );
    expect(JSON.parse(out.function.arguments)).toEqual({ answer: "The answer is 42" });
  });

  it("handles object and positional args", () => {
    expect(
      resolveFinalAnswerReuse(call({ answer: "final_answer" }), "X").function.arguments
    ).toEqual({ answer: "X" });
    expect(
      JSON.parse(resolveFinalAnswerReuse(call('["final_answer"]'), "X").function.arguments)
    ).toEqual({ answer: "X" });
    expect(
      JSON.parse(resolveFinalAnswerReuse(call("final_answer"), "X").function.arguments)
    ).toEqual({ answer: "X" });
  });

  it("leaves real answers, other tools and missing content alone", () => {
    const real = call(JSON.stringify({ answer: "real" }));
    expect(resolveFinalAnswerReuse(real, "X")).toBe(real);
    const other = call(JSON.stringify({ answer: "final_answer" }), "execCommand");
    expect(resolveFinalAnswerReuse(other, "X")).toBe(other);
    const sentinel = call(JSON.stringify({ answer: "final_answer" }));
    expect(resolveFinalAnswerReuse(sentinel, null)).toBe(sentinel);
  });

  it("nag includes shortcut + preview only when there is prior content", () => {
    const text = buildRequiredToolNag(["finalAnswer"], "s", "Here is the answer");
    expect(text).toContain('"final_answer"');
    expect(text).toContain("<PreviousMessage>Here is the answer</PreviousMessage>");
    expect(buildRequiredToolNag(["replyToParent"], "s", "Here")).not.toContain("Shortcut");
  });

  it("extracts text from string and part content", () => {
    expect(messageText({ content: " hi " })).toBe("hi");
    expect(messageText({ content: [{ type: "text", text: "a" }, { type: "image_url" } as any, { type: "text", text: "b" }] as any })).toBe("ab");
    expect(messageText(undefined)).toBe("");
  });
});

describe("truncation detection vs finalAnswer reuse", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { BaseAgent } = require("../../src/agents/base/base");
  const detect = (toolCalls: any[], response: any) =>
    BaseAgent.prototype.detectTruncatedToolCalls.call(
      { log() {} },
      toolCalls,
      response,
      toolCalls
    );
  const fa = (answer: string) => ({
    id: "t",
    type: "function",
    function: { name: "finalAnswer", arguments: JSON.stringify({ answer }) },
  });

  it("does not flag finalAnswer('final_answer') after a long text block", () => {
    const longText = "x".repeat(9000);
    const response = {
      usage: { completion_tokens: 2346 },
      choices: [
        { message: { role: "assistant", content: longText } },
        { message: { role: "assistant", tool_calls: [fa("final_answer")] } },
      ],
    };
    expect(detect([fa("final_answer")], response)).toBeNull();
  });

  it("does not flag the sentinel even when text is not in the response", () => {
    const response = { usage: { completion_tokens: 2346 }, choices: [] };
    expect(detect([fa("final_answer")], response)).toBeNull();
  });

  it("still flags tiny args when output tokens were not spent on text", () => {
    const response = { usage: { completion_tokens: 3000 }, choices: [] };
    expect(detect([fa("short")], response)).not.toBeNull();
  });
});

describe("findReusableAssistantContent", () => {
  const faCall = (id: string, answer = "final_answer") => ({
    role: "assistant",
    content: "",
    tool_calls: [
      { id, type: "function", function: { name: "finalAnswer", arguments: JSON.stringify({ answer }) } },
    ],
  });

  it("recovers text across a truncation warning and retry (the real failure)", () => {
    const msgs: any[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "The real answer" },
      { role: "user", content: "<Workflow>nag</Workflow>" },
      faCall("1"),
      { role: "user", content: "Output limit warning" },
      faCall("2"),
    ];
    expect(findReusableAssistantContent(msgs)).toBe("The real answer");
  });

  it("prefers text written alongside the finalAnswer call", () => {
    const msgs: any[] = [
      { role: "assistant", content: "old" },
      { ...faCall("1"), content: "inline answer" },
    ];
    expect(findReusableAssistantContent(msgs)).toBe("inline answer");
  });

  it("prefers text after the last tool work, falling back to older text", () => {
    const work = {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "x", type: "function", function: { name: "execCommand", arguments: "{}" } }],
    };
    expect(
      findReusableAssistantContent([
        { role: "assistant", content: "stale" },
        work,
        { role: "tool", content: "out" },
        { role: "assistant", content: "fresh" },
        faCall("1"),
      ] as any)
    ).toBe("fresh");
    expect(
      findReusableAssistantContent([
        { role: "assistant", content: "stale" },
        work,
        { role: "tool", content: "out" },
        faCall("1"),
      ] as any)
    ).toBe("stale");
  });

  it("never returns the sentinel itself", () => {
    expect(
      findReusableAssistantContent([{ role: "assistant", content: "final_answer" }] as any)
    ).toBeNull();
  });
});

describe("finalAnswer tool", () => {
  it("throws when called with the reuse sentinel without prior content", () => {
    expect(() => finalAnswer("final_answer")).toThrow(/previous assistant message/i);
    expect(() => finalAnswer("finalAnswer")).toThrow(/previous assistant message/i);
  });

  it("returns normal answers unchanged", () => {
    expect(finalAnswer("All done")).toBe("All done");
  });
});
