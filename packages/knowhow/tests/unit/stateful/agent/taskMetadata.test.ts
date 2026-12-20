import {
  buildTaskMetadata,
  buildTaskUsage,
  resolveEffectiveRuntime,
} from "../../../../src/services/stateful/agent/taskMetadata";

const base: any = {
  agentName: "a",
  model: "gpt-x",
  provider: "codex",
  enabledTools: [],
  threads: [],
  totalCostUsd: 0,
  tokenUsage: {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
  },
  prompt: "p",
  pendingUserMessages: [],
  inputCursors: {},
};

describe("resolveEffectiveRuntime", () => {
  it("maps external provider ids and in-process agents", () => {
    expect(resolveEffectiveRuntime({ getProvider: () => "claude-code" })).toBe("claude-code");
    expect(resolveEffectiveRuntime({ getProvider: () => "codex" })).toBe("codex");
    expect(resolveEffectiveRuntime({ getProvider: () => "anthropic" })).toBe("knowhow");
    expect(resolveEffectiveRuntime({ getProvider: () => "toString" })).toBe("knowhow");
  });
  it("unknown external adapters / non-agents are unknown, not knowhow", () => {
    expect(resolveEffectiveRuntime({ getProvider: () => "gemini", runtimeSessionId: undefined })).toBeUndefined();
    expect(resolveEffectiveRuntime({})).toBeUndefined();
    expect(resolveEffectiveRuntime(undefined)).toBeUndefined();
  });
});

describe("buildTaskUsage / buildTaskMetadata", () => {
  it("omits unknown (zero) usage entirely", () => {
    expect(buildTaskUsage(base, false)).toBeUndefined();
  });

  it("prefers adapter usage, keeps provider cost only for external runtimes", () => {
    const state = {
      ...base,
      runtime: "codex",
      totalCostUsd: 0.25,
      externalUsage: { inputTokens: 10.4, contextUsed: 5, contextSize: 100, reasoningTokens: 3 },
    };
    expect(buildTaskUsage(state, false)).toEqual({
      inputTokens: 10,
      reasoningTokens: 3,
      contextUsed: 5,
      contextSize: 100,
      costUsd: 0.25,
      source: "provider",
      completeness: "partial",
    });
    expect(buildTaskUsage({ ...state, runtime: "knowhow" }, true)).not.toHaveProperty("costUsd");
    expect(buildTaskUsage(state, true)?.completeness).toBe("final");
  });

  it("maps adapter completeness onto the wire enum (none -> partial)", () => {
    const st = { ...base, externalUsage: { inputTokens: 1, completeness: "none" } };
    expect(buildTaskUsage(st, false)?.completeness).toBe("partial");
    expect(buildTaskUsage({ ...base, externalUsage: { inputTokens: 1, completeness: "final" } }, false)?.completeness).toBe("final");
  });

  it("drops negative / non-finite values", () => {
    const u = buildTaskUsage(
      { ...base, externalUsage: { inputTokens: -1, outputTokens: NaN, costUsd: Infinity } },
      false
    );
    expect(u).toBeUndefined();
  });

  it("metadata: valid enums only; runtime falls back to confirmed default, request never becomes runtime", () => {
    expect(buildTaskMetadata({ ...base, requestedRuntime: "claude-code" }, false)).toEqual({
      requestedRuntime: "claude-code",
      provider: "codex",
      model: "gpt-x",
    });
    expect(buildTaskMetadata({ ...base, runtime: "nope", requestedRuntime: "x" }, false)).toEqual({
      provider: "codex",
      model: "gpt-x",
    });
    expect(buildTaskMetadata(base, false, { runtime: "codex" }).runtime).toBe("codex");
  });
});
