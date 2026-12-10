import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SessionManager } from "../../../src/services/SessionManager";
import { TaskInfo } from "../../../src/chat/types";

describe("SessionManager persisted run settings", () => {
  let sessionsDir: string;

  beforeEach(() => {
    sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-sessions-"));
  });

  afterEach(() => {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });

  test("saves and updates the exact enabled tool list", () => {
    const manager = new SessionManager(sessionsDir);
    const taskInfo = {
      taskId: "local-task",
      agentName: "Patcher",
      initialInput: "continue",
      status: "running",
      startTime: Date.now(),
      totalCost: 0,
      enabledTools: ["alpha", "finalAnswer"],
    } as TaskInfo;

    manager.saveSession(taskInfo.taskId, taskInfo, [[]]);
    expect(manager.loadSession(taskInfo.taskId)?.enabledTools).toEqual([
      "alpha",
      "finalAnswer",
    ]);

    taskInfo.enabledTools = ["beta", "finalAnswer"];
    manager.updateSession(taskInfo.taskId, taskInfo, [[]]);
    expect(manager.loadSession(taskInfo.taskId)?.enabledTools).toEqual([
      "beta",
      "finalAnswer",
    ]);
  });

  test("lists sessions as summaries without threads, cached by mtime", () => {
    const manager = new SessionManager(sessionsDir);
    const taskInfo = {
      taskId: "big-task",
      agentName: "Developer",
      initialInput: "hi",
      status: "completed",
      startTime: Date.now(),
      totalCost: 0,
    } as TaskInfo;
    manager.saveSession(taskInfo.taskId, taskInfo, [[{ role: "user", content: "x".repeat(1000) }]]);

    const first = manager.listAvailableSessions();
    expect(first).toHaveLength(1);
    expect(first[0].sessionId).toBe("big-task");
    expect(first[0].threads).toEqual([]);
    expect(fs.existsSync(path.join(path.dirname(sessionsDir), "session-summaries.json"))).toBe(true);

    // Second listing comes from the cache and still matches
    expect(manager.listAvailableSessions()[0].sessionId).toBe("big-task");
    // Full load still has the threads
    expect(manager.loadSession("big-task")?.threads[0]).toHaveLength(1);
    fs.rmSync(path.join(path.dirname(sessionsDir), "session-summaries.json"), { force: true });
  });
});
