import {
  flattenModels,
  promptForModel,
  resolveModelInput,
} from "../../../src/chat/modelPicker";
import { parseHistoryCommandArgs } from "../../../src/chat/modules/SessionsModule";

const all = [
  { provider: "anthropic", model: "claude-opus-5" },
  { provider: "anthropic", model: "claude-opus-4-8" },
  { provider: "openai", model: "gpt-6.3-astra" },
  { provider: "openai", model: "gpt-6.2-astra" },
  { provider: "google", model: "gemini-4-neon" },
];

describe("resolveModelInput", () => {
  it("keeps the current model on empty input", () => {
    expect(resolveModelInput("  ", all)).toEqual({ kind: "keep" });
  });
  it("matches exact model names and provider/model", () => {
    expect(resolveModelInput("gpt-6.3-astra", all)).toEqual({
      kind: "selected", provider: "openai", model: "gpt-6.3-astra",
    });
    expect(resolveModelInput("anthropic/claude-opus-5", all)).toEqual({
      kind: "selected", provider: "anthropic", model: "claude-opus-5",
    });
  });
  it("selects a unique substring match", () => {
    expect(resolveModelInput("neon", all)).toEqual({
      kind: "selected", provider: "google", model: "gemini-4-neon",
    });
  });
  it("reports ambiguity, then resolves a number", () => {
    const res = resolveModelInput("opus", all);
    expect(res.kind).toBe("ambiguous");
    if (res.kind !== "ambiguous") throw new Error();
    expect(res.matches).toHaveLength(2);
    expect(resolveModelInput("2", all, res.matches)).toEqual({
      kind: "selected", provider: "anthropic", model: "claude-opus-4-8",
    });
  });
  it("returns none for unknown input", () => {
    expect(resolveModelInput("nope", all)).toEqual({ kind: "none" });
  });
});

describe("flattenModels", () => {
  it("flattens a provider map", () => {
    expect(flattenModels({ openai: ["a"], google: ["b"] }).map((e) => e.model))
      .toEqual(["a", "b"]);
  });
});

describe("promptForModel", () => {
  const run = async (answers: string[]) => {
    const prompts: string[] = [];
    const result = await promptForModel({
      current: { provider: "google", model: "gemini-4-neon" },
      all,
      ask: async (p) => { prompts.push(p); return answers.shift(); },
      log: () => undefined,
    });
    return { result, prompts };
  };

  it("keeps the preselected model on Enter and shows it in the prompt", async () => {
    const { result, prompts } = await run([""]);
    expect(result).toEqual({ provider: "google", model: "gemini-4-neon" });
    expect(prompts[0]).toContain("google/gemini-4-neon");
  });
  it("switches model", async () => {
    const { result } = await run(["astra", "1"]);
    expect(result).toEqual({ provider: "openai", model: "gpt-6.3-astra" });
  });
  it("cancels", async () => {
    expect((await run(["cancel"])).result).toBeUndefined();
  });
});

describe("parseHistoryCommandArgs --model", () => {
  it("parses --model", () => {
    expect(parseHistoryCommandArgs(["t1", "--model", "opus"])).toEqual({
      id: "t1", rollback: 0, showAll: false, model: "opus",
    });
  });
  it("requires a value", () => {
    expect(() => parseHistoryCommandArgs(["t1", "--model"])).toThrow("--model requires a value");
  });
});
