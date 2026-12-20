const mockGetExternalRuntime = jest.fn();
const mockCreateExternalAgent = jest.fn();
jest.mock("../../../src/agents/external/index", () => ({
  getExternalRuntime: (...a: any[]) => mockGetExternalRuntime(...a),
  createExternalAgent: (...a: any[]) => mockCreateExternalAgent(...a),
}));

import {
  RUNTIME_IDS,
  RuntimeDispatchError,
  assertEffectiveRuntime,
  createRuntimeAgent,
  isCliRuntime,
  resolvePinnedRuntime,
  resolveRuntimeDescriptor,
  validateRuntimeArg,
  validateRuntimeRequest,
} from "../../../src/agents/external/runtimeDispatch";

const code = (fn: () => any) => {
  try {
    fn();
  } catch (e: any) {
    return e instanceof RuntimeDispatchError ? e.code : `other:${e?.message}`;
  }
  return undefined;
};

describe("runtime validation", () => {
  it("accepts exactly the known ids", () => {
    for (const id of RUNTIME_IDS) expect(validateRuntimeArg(id)).toBe(id);
    expect(validateRuntimeArg(undefined)).toBeUndefined();
    expect(validateRuntimeArg(null)).toBeUndefined();
  });

  it.each(["__proto__", "constructor", "toString", "--x", "Codex", "claude_code", "codex ", "", "other", 5, {}])(
    "rejects %p",
    (v) => {
      expect(code(() => validateRuntimeArg(v))).toBe("invalid_runtime");
      expect(isCliRuntime(v)).toBe(false);
    }
  );

  it("rejects runtimeAccountId (accounts unsupported)", () => {
    expect(code(() => validateRuntimeRequest({ runtime: "codex", runtimeAccountId: "a" }))).toBe(
      "runtime_unsupported_option"
    );
  });

  it("pins the runtime on resume/fork", () => {
    expect(code(() => validateRuntimeRequest({ runtime: "codex", history: true }))).toBe("runtime_pinned");
    expect(validateRuntimeRequest({ history: true })).toBeUndefined();
  });

  it("external runtimes reject agentName, provider and a spend cap", () => {
    expect(code(() => validateRuntimeRequest({ runtime: "codex", agentName: "Patcher" }))).toBe("runtime_conflict");
    expect(code(() => validateRuntimeRequest({ runtime: "claude-code", provider: "openai" }))).toBe(
      "runtime_unsupported_option"
    );
    expect(code(() => validateRuntimeRequest({ runtime: "claude-code", maxSpendLimit: 5 }))).toBe(
      "runtime_unsupported_option"
    );
  });

  it("knowhow runtime allows a named agent/provider/spend cap", () => {
    expect(
      validateRuntimeRequest({ runtime: "knowhow", agentName: "Patcher", provider: "openai", maxSpendLimit: 3 })
    ).toBe("knowhow");
  });
});

describe("resolvePinnedRuntime", () => {
  it("returns the saved pin and ignores junk metadata", () => {
    expect(resolvePinnedRuntime({ requestedRuntime: "codex", runtime: "codex" })).toBe("codex");
    expect(resolvePinnedRuntime({ requestedRuntime: "__proto__", runtime: 3 })).toBeUndefined();
  });
  it("infers external from the effective runtime when the request was not saved", () => {
    expect(resolvePinnedRuntime({ runtime: "claude-code" })).toBe("claude-code");
    expect(resolvePinnedRuntime({ runtime: "knowhow" })).toBeUndefined();
  });
  it("rejects a conflicting request or a pin/effective mismatch", () => {
    expect(code(() => resolvePinnedRuntime({ requestedRuntime: "codex" }, "claude-code"))).toBe("runtime_pinned");
    expect(code(() => resolvePinnedRuntime({ runtime: "codex" }, "knowhow"))).toBe("runtime_pinned");
    expect(code(() => resolvePinnedRuntime({ requestedRuntime: "codex", runtime: "claude-code" }))).toBe(
      "runtime_mismatch"
    );
    expect(resolvePinnedRuntime({ requestedRuntime: "codex" }, "codex")).toBe("codex");
  });
});

describe("createRuntimeAgent", () => {
  beforeEach(() => {
    mockGetExternalRuntime.mockReset();
    mockCreateExternalAgent.mockReset();
  });

  it("descriptor carries identity only", () => {
    const d = resolveRuntimeDescriptor({ runtime: "claude-code", model: "opus" });
    expect(d).toEqual({ runtime: "claude-code", kind: "external", agentName: "ClaudeCode", model: "opus", label: "Claude Code" });
    expect(resolveRuntimeDescriptor({ runtime: "knowhow" }).kind).toBe("knowhow");
  });

  it("fails closed when the adapter is not registered (codex gives a module hint)", () => {
    mockGetExternalRuntime.mockReturnValue(undefined);
    const d = resolveRuntimeDescriptor({ runtime: "codex" });
    try {
      createRuntimeAgent(d);
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e).toBeInstanceOf(RuntimeDispatchError);
      expect(e.code).toBe("runtime_unavailable");
      expect(e.remediation).toMatch(/knowhow-module-acp/);
    }
    expect(mockCreateExternalAgent).not.toHaveBeenCalled();
  });

  it("builds a fresh agent via the safe path with no project process config", () => {
    mockGetExternalRuntime.mockReturnValue({});
    mockCreateExternalAgent.mockReturnValue({ name: "x" });
    createRuntimeAgent(resolveRuntimeDescriptor({ runtime: "claude-code", model: "m" }), { cwd: "/w" });
    const [assistant, opts] = mockCreateExternalAgent.mock.calls[0];
    expect(opts).toEqual({ safe: true, cwd: "/w" });
    for (const k of ["command", "args", "env", "extraArgs", "permissionMode"]) expect(assistant).not.toHaveProperty(k);
    expect(assistant.runtime).toBe("claude-code");
  });

  it("wraps adapter errors as runtime_unavailable", () => {
    mockGetExternalRuntime.mockReturnValue({});
    mockCreateExternalAgent.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(code(() => createRuntimeAgent(resolveRuntimeDescriptor({ runtime: "claude-code" })))).toBe(
      "runtime_unavailable"
    );
  });

  it("assertEffectiveRuntime refuses a different effective runtime", () => {
    expect(code(() => assertEffectiveRuntime("codex", "claude-code"))).toBe("runtime_mismatch");
    expect(code(() => assertEffectiveRuntime("codex", undefined))).toBe("runtime_mismatch");
    expect(code(() => assertEffectiveRuntime("codex", "codex"))).toBeUndefined();
  });
});

describe("markPrelinkedTaskFailed", () => {
  const UUID = "e8dd1d92-2f9e-4eab-91e9-d2b701746427";
  const { markPrelinkedTaskFailed } = require("../../../src/agents/external/runtimeDispatch");
  const mockMark = jest.fn().mockResolvedValue(undefined);
  beforeAll(() => {
    jest.doMock("../../../src/services/RemoteTaskLink", () => ({ markRemoteTaskFailed: (...a: any[]) => mockMark(...a) }));
  });
  beforeEach(() => mockMark.mockClear());

  it("marks a UUID-linked task failed with the structured error text, once", async () => {
    const err = new RuntimeDispatchError("runtime_unavailable", "Runtime \"codex\" is not available.", "install acp");
    expect(await markPrelinkedTaskFailed({ taskId: UUID, syncRemote: true }, err)).toBe(true);
    expect(mockMark).toHaveBeenCalledWith(UUID, expect.stringContaining("runtime_unavailable"));
    expect(mockMark.mock.calls[0][1]).toMatch(/install acp/);
    await markPrelinkedTaskFailed({ remoteTaskId: UUID }, err); // already marked
    expect(mockMark).toHaveBeenCalledTimes(1);
  });

  it("ignores local slugs and unlinked tasks", async () => {
    expect(await markPrelinkedTaskFailed({ taskId: "1700-some-slug", syncRemote: true }, new Error("x"))).toBe(false);
    expect(await markPrelinkedTaskFailed({ taskId: UUID }, new Error("x"))).toBe(false);
    expect(mockMark).not.toHaveBeenCalled();
  });
});
