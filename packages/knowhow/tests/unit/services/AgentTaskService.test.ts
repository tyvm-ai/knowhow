import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AgentTaskService,
  agentTasks,
  getAgentTaskService,
} from "../../../src/services/AgentTaskService";
import * as sdk from "../../../src/sdk";
import * as servicesIndex from "../../../src/services";

const mockSendRemote = jest.fn();
const mockWaitRemote = jest.fn();
jest.mock("../../../src/services/RemoteWorkers", () => ({
  ...jest.requireActual("../../../src/services/RemoteWorkers"),
  sendRemoteTaskMessage: (...a: any[]) => mockSendRemote(...a),
  waitForRemoteTask: (...a: any[]) => mockWaitRemote(...a),
}));

const UUID = "11111111-2222-4333-8444-555555555555";

function fakeAgent(extra: Record<string, any> = {}) {
  return {
    name: "fake",
    pending: [] as any[],
    interrupts: [] as string[],
    addPendingUserMessage(m: any) {
      this.pending.push(m);
    },
    interrupt(m?: string) {
      this.interrupts.push(m as string);
    },
    ...extra,
  };
}

describe("AgentTaskService", () => {
  let svc: AgentTaskService;
  let tmp: string;
  let cwd: string;
  let agentsDir: string;

  const makeTask = (id: string, meta: Record<string, any> = {}) => {
    const d = path.join(agentsDir, id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "input.txt"), "", "utf8");
    fs.writeFileSync(
      path.join(d, "metadata.json"),
      JSON.stringify({ taskId: id, startTime: new Date().toISOString(), ...meta })
    );
    return d;
  };

  beforeEach(() => {
    svc = new AgentTaskService();
    cwd = process.cwd();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-task-svc-"));
    process.chdir(tmp);
    agentsDir = path.join(tmp, ".knowhow", "processes", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    mockSendRemote.mockReset();
    mockWaitRemote.mockReset();
  });
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("registry", () => {
    it("registers, reports status and updates it", () => {
      const off = svc.register("t1", fakeAgent(), { agentName: "a", parentTaskId: "p" });
      const s = svc.getStatus("t1");
      expect(s).toMatchObject({
        taskId: "t1",
        status: "running",
        live: true,
        location: "memory",
        terminal: false,
        agentName: "a",
        parentTaskId: "p",
      });
      svc.updateStatus("t1", "paused");
      expect(svc.getStatus("t1")).toMatchObject({ status: "paused", attention: true });
      expect(svc.listLive().map((x) => x.taskId)).toEqual(["t1"]);
      expect(svc.getLive("t1")?.status).toBe("paused");
      off();
      expect(svc.getLive("t1")).toBeUndefined();
    });

    it("terminal status is sticky", () => {
      svc.register("t1", fakeAgent());
      svc.updateStatus("t1", "completed", { finalAnswer: "done", costUsd: 1.5 });
      svc.updateStatus("t1", "running");
      const s = svc.getStatus("t1");
      expect(s.status).toBe("completed");
      expect(s.terminal).toBe(true);
      expect(s.finalAnswer).toBe("done");
      expect(s.costUsd).toBe(1.5);
    });

    it("unregister preserves a prior terminal status and keeps a snapshot", () => {
      svc.register("t1", fakeAgent());
      svc.updateStatus("t1", "failed", { error: "boom" });
      svc.unregister("t1", "completed");
      const s = svc.getStatus("t1");
      expect(s.status).toBe("failed");
      expect(s.error).toBe("boom");
      expect(s.live).toBe(false);
      expect(svc.getLive("t1")).toBeUndefined();
    });

    it("unregister applies finalStatus when not already terminal", () => {
      svc.register("t1", fakeAgent());
      svc.unregister("t1", "completed", { finalAnswer: "ok" });
      expect(svc.getStatus("t1")).toMatchObject({ status: "completed", finalAnswer: "ok", live: false });
    });

    it("subscribe notifies and unsubscribes; '*' sees all tasks", () => {
      const seen: string[] = [];
      const all: string[] = [];
      svc.register("t1", fakeAgent());
      const off = svc.subscribe("t1", (s) => seen.push(s.status));
      const offAll = svc.subscribe("*", (s) => all.push(`${s.taskId}:${s.status}`));
      svc.updateStatus("t1", "paused");
      off();
      svc.updateStatus("t1", "running");
      offAll();
      svc.updateStatus("t1", "completed");
      expect(seen).toEqual(["paused"]);
      expect(all).toEqual(["t1:paused", "t1:running"]);
    });

    it("getStatus falls back to disk metadata, never throws", () => {
      makeTask("disk-1", { status: "completed", result: "r", totalCostUsd: 2, parentTaskId: "pp" });
      expect(svc.getStatus("disk-1")).toMatchObject({
        status: "completed",
        location: "disk",
        live: false,
        terminal: true,
        finalAnswer: "r",
        costUsd: 2,
        parentTaskId: "pp",
      });
      expect(svc.getStatus("nope")).toMatchObject({ status: "unknown", location: "unknown" });
      expect(svc.getStatus(UUID).location).toBe("remote");
      expect(svc.getStatus("../etc")).toMatchObject({ status: "unknown", location: "unknown" });
    });

    it("exports a singleton and is exposed from services/sdk", () => {
      expect(getAgentTaskService()).toBe(agentTasks);
      expect((sdk as any).agentTasks).toBe(agentTasks);
      expect((servicesIndex as any).agentTasks).toBe(agentTasks);
    });
  });

  describe("sendMessage", () => {
    it("delivers to a live in-memory agent", async () => {
      const a = fakeAgent();
      svc.register("t1", a);
      const r = await svc.sendMessage({ taskId: "t1", message: "hi", from: "me" });
      expect(r).toBe("Sent message to task t1.");
      expect(a.pending).toEqual([{ role: "user", content: "[from:me] hi" }]);
    });

    it("pokes via interrupt()", async () => {
      const a = fakeAgent();
      svc.register("t1", a);
      const r = await svc.sendMessage({ taskId: "t1", message: "now", from: "me", poke: true });
      expect(r).toMatch(/as \/poke/);
      expect(a.interrupts).toEqual(["[from:me] now"]);
    });

    it("appends to persisted input.txt when not live", async () => {
      const dir = makeTask("disk-1");
      const r = await svc.sendMessage({ taskId: "disk-1", message: "yo", from: "me" });
      expect(r).toBe("Sent message to task disk-1.");
      expect(fs.readFileSync(path.join(dir, "input.txt"), "utf8")).toContain("[from:me] yo");
    });

    it("routes remote UUIDs to RemoteWorkers", async () => {
      mockSendRemote.mockResolvedValue(undefined);
      const r = await svc.sendMessage({ taskId: UUID, message: "hey", from: "me" });
      expect(mockSendRemote).toHaveBeenCalledWith(UUID, "[from:me] hey");
      expect(r).toMatch(/queued for remote task/);
    });

    it("never leaks finished memory-only UUID tasks to the remote backend", async () => {
      svc.register(UUID, fakeAgent());
      svc.unregister(UUID, "completed");
      const r = await svc.sendMessage({ taskId: UUID, message: "late" });
      expect(mockSendRemote).not.toHaveBeenCalled();
      expect(r).toMatch(/already finished/);
    });

    it("rejects path traversal task ids", async () => {
      const r = await svc.sendMessage({ taskId: "../../x", message: "m" });
      expect(r).toMatch(/invalid taskId/);
      expect(mockSendRemote).not.toHaveBeenCalled();
    });
  });

  describe("replyToParent", () => {
    it("uses ctx.parentTaskId and writes to the parent's input.txt", async () => {
      const dir = makeTask("parent-1");
      const r = await svc.replyToParent("update", { taskId: "child-1", parentTaskId: "parent-1" });
      expect(r).toMatch(/parent-1/);
      expect(fs.readFileSync(path.join(dir, "input.txt"), "utf8")).toContain("update");
    });

    it("resolves parent from metadata.json", async () => {
      const dir = makeTask("parent-2");
      makeTask("child-2", { parentTaskId: "parent-2" });
      await svc.replyToParent("meta", { taskId: "child-2" });
      expect(fs.readFileSync(path.join(dir, "input.txt"), "utf8")).toContain("meta");
    });

    it("resolves parent from the live registry and delivers in memory", async () => {
      const parent = fakeAgent();
      svc.register("parent-3", parent);
      svc.register("child-3", fakeAgent(), { parentTaskId: "parent-3" });
      await svc.replyToParent("mem", { taskId: "child-3" });
      expect(parent.pending[0].content).toContain("mem");
    });

    it("reports when there is no parent", async () => {
      makeTask("child-4");
      expect(await svc.replyToParent("hi", { taskId: "child-4" })).toMatch(/No parent task found/);
    });

    it("routes a remote parent via RemoteWorkers", async () => {
      mockSendRemote.mockResolvedValue(undefined);
      await svc.replyToParent("up", { taskId: "child-5", parentTaskId: UUID });
      expect(mockSendRemote).toHaveBeenCalled();
      expect(mockSendRemote.mock.calls[0][0]).toBe(UUID);
    });

    it("does not leak finished memory-only parents to remote", async () => {
      svc.register(UUID, fakeAgent());
      svc.unregister(UUID, "completed");
      const r = await svc.replyToParent("up", { taskId: "child-6", parentTaskId: UUID });
      expect(mockSendRemote).not.toHaveBeenCalled();
      expect(r).toMatch(/already finished/);
    });
  });

  describe("waitForCompleted", () => {
    const parse = (s: string) => JSON.parse(s);

    it("resolves a live task promptly on updateStatus", async () => {
      svc.register("t1", fakeAgent());
      const p = svc.waitForCompleted({ taskId: "t1", pollIntervalMs: 60000, interruptOnMessages: false });
      setTimeout(() => svc.updateStatus("t1", "completed", { finalAnswer: "fin", costUsd: 3 }), 50);
      const r = parse(await p);
      expect(r).toMatchObject({ taskId: "t1", status: "completed", reason: "completed", finalAnswer: "fin", costUsd: 3 });
    });

    it("returns immediately for a finished disk task", async () => {
      makeTask("d1", { status: "completed", result: "answer", totalCostUsd: 1 });
      const r = parse(await svc.waitForCompleted({ taskId: "d1" }));
      expect(r).toMatchObject({ status: "completed", finalAnswer: "answer", costUsd: 1 });
    });

    it("times out", async () => {
      svc.register("t1", fakeAgent());
      const r = parse(
        await svc.waitForCompleted({ taskId: "t1", timeoutMs: 300, pollIntervalMs: 250, interruptOnMessages: false })
      );
      expect(r).toMatchObject({ timedOut: true, reason: "timeout", status: "running" });
    });

    it("interrupts on a pending caller message", async () => {
      svc.register("t1", fakeAgent());
      const caller = { hasPendingMessages: () => true };
      const r = parse(await svc.waitForCompleted({ taskId: "t1", _ctx: { caller } }));
      expect(r).toMatchObject({ interrupted: true, reason: "pending_message" });
    });

    it("interrupts when a child needs attention", async () => {
      svc.register("t1", fakeAgent());
      svc.updateStatus("t1", "paused");
      const r = parse(await svc.waitForCompleted({ taskId: "t1", interruptOnMessages: false }));
      expect(r).toMatchObject({ interrupted: true, reason: "child_status", status: "paused" });
    });

    it("stops on abort signal", async () => {
      svc.register("t1", fakeAgent());
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const r = parse(
        await svc.waitForCompleted({ taskId: "t1", interruptOnMessages: false, _ctx: { signal: ac.signal } })
      );
      expect(r).toMatchObject({ interrupted: true, reason: "user_interrupt" });
    });

    it("errors for missing taskId, invalid id and unknown dir", async () => {
      expect(parse(await svc.waitForCompleted({}))).toMatchObject({ status: "error" });
      expect(parse(await svc.waitForCompleted({ taskId: "../x" })).error).toMatch(/Invalid taskId/);
      expect(parse(await svc.waitForCompleted({ taskId: "ghost", dirGraceMs: 0 })).error).toMatch(
        /No agent task directory/
      );
    });

    it("waits on remote tasks via RemoteWorkers", async () => {
      mockWaitRemote.mockResolvedValue({ status: "completed", costUsd: 2, finalAnswer: "remote", elapsedMs: 5 });
      const r = parse(await svc.waitForCompleted({ taskId: UUID }));
      expect(r).toMatchObject({ status: "completed", finalAnswer: "remote", remote: true });
    });

    it("rejects multi-id waits that include remote tasks", async () => {
      makeTask("d1", { status: "running" });
      const r = parse(await svc.waitForCompleted({ taskId: "d1", taskIds: ["d1", UUID] }));
      expect(r.error).toMatch(/taskIds only supports local/);
    });
  });

  describe("list", () => {
    it("merges live and persisted rows", async () => {
      makeTask("disk-1", { status: "completed", agentName: "Disk" });
      svc.register("live-1", fakeAgent(), { agentName: "Live" });
      const out = await svc.list({ all: true });
      expect(out).toContain("disk-1");
      expect(out).toContain("live-1");
      const rows = svc.listTasks({ all: true }).map((r) => r.taskId);
      expect(rows).toEqual(expect.arrayContaining(["disk-1", "live-1"]));
    });
  });
});
