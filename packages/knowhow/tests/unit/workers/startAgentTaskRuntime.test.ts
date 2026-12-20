jest.mock("child_process", () => ({ spawn: jest.fn(), exec: jest.fn(), execFile: jest.fn() }));
const mockStartRemote = jest.fn();
jest.mock("../../../src/services/RemoteWorkers", () => ({
  startRemoteAgentTask: (...a: any[]) => mockStartRemote(...a),
  waitForRemoteTask: jest.fn(),
  isRemoteTaskId: (x: string) => /^remote:/.test(x),
  stripRemotePrefix: (x: string) => x.replace(/^remote:/, ""),
}));
jest.mock("../../../src/services/RemoteTaskLink", () => ({
  resolveParentRemoteTaskId: (x: any) => x,
  shouldInheritRemoteSync: () => false,
  readConfigSyncRemote: () => false,
  ensureRemoteTaskForLocal: jest.fn(),
  readLocalRemoteTaskId: () => undefined,
}));

import * as cp from "child_process";
import {
  startAgentTask,
  startAgentTaskDefinition,
} from "../../../src/agents/tools/startAgentTask";

function fakeChild() {
  const handlers: Record<string, any> = {};
  return {
    pid: 4242,
    stdin: { write: jest.fn(), end: jest.fn() },
    once: (e: string, h: any) => (handlers[e] = h),
    unref: jest.fn(),
  };
}

describe("startAgentTask runtime", () => {
  beforeEach(() => {
    (cp.spawn as any).mockReset();
    (cp.spawn as any).mockImplementation(() => fakeChild());
    mockStartRemote.mockReset();
  });

  const spawnedArgs = () => ((cp.spawn as any).mock.calls[0][1] as string[]);

  it("schema exposes the runtime enum", () => {
    const rt = (startAgentTaskDefinition.function.parameters as any).properties.runtime;
    expect(rt.enum).toEqual(["knowhow", "claude-code", "codex"]);
  });

  it("local: passes --runtime and does not inject an agent name", async () => {
    const r = await startAgentTask({ prompt: "hi", runtime: "claude-code", syncFs: false, syncRemote: false });
    expect(r.success).toBe(true);
    expect(r.runtime).toBe("claude-code");
    const args = spawnedArgs();
    expect(args).toEqual(expect.arrayContaining(["agent", "--runtime", "claude-code"]));
    expect(args).not.toContain("--agent-name");
  });

  it("local: without runtime argv is unchanged (no --runtime)", async () => {
    await startAgentTask({ prompt: "hi", agentName: "Patcher", syncFs: false, syncRemote: false });
    const args = spawnedArgs();
    expect(args).not.toContain("--runtime");
    expect(args).toEqual(expect.arrayContaining(["--agent-name", "Patcher"]));
  });

  it("local: --parent-task-id is still forwarded with a runtime", async () => {
    await startAgentTask({ prompt: "hi", runtime: "codex", parentTaskId: "parent-1", syncFs: false, syncRemote: false });
    expect(spawnedArgs()).toEqual(expect.arrayContaining(["--runtime", "codex", "--parent-task-id", "parent-1"]));
  });

  it.each([
    ["unknown runtime", { runtime: "gpt" }],
    ["proto key", { runtime: "__proto__" }],
    ["option injection", { runtime: "--agent-name" }],
    ["external + agentName", { runtime: "codex", agentName: "Patcher" }],
    ["external + provider", { runtime: "codex", provider: "openai" }],
    ["external + spend cap", { runtime: "claude-code", maxSpendLimit: 5 }],
    ["account id", { runtime: "codex", runtimeAccountId: "acct" }],
    ["runtime on resume", { runtime: "codex", resume: true, taskId: "t1" }],
    ["runtime on fork", { runtime: "codex", forkTaskId: "t1" }],
  ])("%s is rejected before anything is spawned or forwarded", async (_n, extra) => {
    await expect(startAgentTask({ prompt: "hi", ...(extra as any) })).rejects.toThrow();
    expect(cp.spawn).not.toHaveBeenCalled();
    expect(mockStartRemote).not.toHaveBeenCalled();
  });

  it("worker: forwards runtime to startRemoteAgentTask and no agentName", async () => {
    mockStartRemote.mockResolvedValue({ taskId: "u1", workerId: "w1", workerName: "W" });
    const r = await startAgentTask({ prompt: "hi", runtime: "codex", worker: "W", parentTaskId: "p1" });
    expect(cp.spawn).not.toHaveBeenCalled();
    expect(mockStartRemote.mock.calls[0][0]).toMatchObject({ runtime: "codex", worker: "W" });
    expect(mockStartRemote.mock.calls[0][0].agentName).toBeUndefined();
    expect(r.remote).toBe(true);
  });

  it("worker: no runtime key when none selected", async () => {
    mockStartRemote.mockResolvedValue({ taskId: "u1", workerId: "w1", workerName: "W" });
    await startAgentTask({ prompt: "hi", worker: "W" });
    expect(mockStartRemote.mock.calls[0][0]).not.toHaveProperty("runtime");
  });
});
