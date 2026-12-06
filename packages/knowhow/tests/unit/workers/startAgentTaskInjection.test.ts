jest.mock("child_process", () => ({ spawn: jest.fn(), exec: jest.fn(), execFile: jest.fn() }));

import * as cp from "child_process";
import { startAgentTask } from "../../../src/agents/tools/startAgentTask";

describe("startAgentTask argument hardening", () => {
  beforeEach(() => (cp.spawn as any).mockClear());

  const cases: Array<[string, any]> = [
    ["taskId option injection", { taskId: "--sync-remote" }],
    ["taskId traversal", { taskId: "../../../tmp/x" }],
    ["taskId slash", { taskId: "a/b" }],
    ["forkTaskId traversal", { forkTaskId: "../x" }],
    ["messageId option injection", { messageId: "--provider" }],
    ["parentTaskId shell payload", { parentTaskId: "x; touch pwned" }],
    ["agentName option injection", { agentName: "--model" }],
    ["provider payload", { provider: "$(id)" }],
    ["model traversal", { model: "../../x" }],
  ];

  it.each(cases)("%s is rejected before anything is spawned", async (_n, extra) => {
    await expect(startAgentTask({ prompt: "hello", ...extra })).rejects.toThrow();
    expect(cp.spawn).not.toHaveBeenCalled();
  });
});
