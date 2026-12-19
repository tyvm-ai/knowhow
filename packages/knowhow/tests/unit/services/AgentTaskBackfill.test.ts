import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  parseSinceDate,
  classifyTask,
  scanTasks,
  backfillTask,
  runPool,
  taskPrompt,
} from "../../../src/services/AgentTaskBackfill";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const DAY = 86_400_000;

describe("parseSinceDate", () => {
  it("parses relative expressions", () => {
    expect(parseSinceDate("10 days ago", NOW)!.getTime()).toBe(NOW.getTime() - 10 * DAY);
    expect(parseSinceDate("2 weeks ago", NOW)!.getTime()).toBe(NOW.getTime() - 14 * DAY);
    expect(parseSinceDate("1 day ago", NOW)!.getTime()).toBe(NOW.getTime() - DAY);
    expect(parseSinceDate("a week ago", NOW)!.getTime()).toBe(NOW.getTime() - 7 * DAY);
    expect(parseSinceDate("3 hours ago", NOW)!.getTime()).toBe(NOW.getTime() - 3 * 3_600_000);
    expect(parseSinceDate("12h", NOW)!.getTime()).toBe(NOW.getTime() - 12 * 3_600_000);
    expect(parseSinceDate("10d", NOW)!.getTime()).toBe(NOW.getTime() - 10 * DAY);
    expect(parseSinceDate("30 minutes ago", NOW)!.getTime()).toBe(NOW.getTime() - 30 * 60_000);
    const month = parseSinceDate("1 month ago", NOW)!;
    expect(month.getMonth()).toBe((NOW.getMonth() + 11) % 12);
  });

  it("parses absolute dates", () => {
    const d = parseSinceDate("2026-12-01", NOW)!;
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(1);
    expect(parseSinceDate("2026-12-01T05:00:00Z", NOW)!.toISOString()).toBe(
      "2026-12-01T05:00:00.000Z"
    );
    expect(parseSinceDate("yesterday", NOW)!.getTime()).toBeLessThan(NOW.getTime());
  });

  it("rejects garbage", () => {
    expect(parseSinceDate("", NOW)).toBeUndefined();
    expect(parseSinceDate("whenever", NOW)).toBeUndefined();
    expect(parseSinceDate("10 fortnights ago", NOW)).toBeUndefined();
  });
});

describe("task classification", () => {
  let dir: string;
  const write = (taskId: string, meta: any) => {
    fs.mkdirSync(path.join(dir, taskId), { recursive: true });
    fs.writeFileSync(path.join(dir, taskId, "metadata.json"), JSON.stringify(meta));
  };
  const thread = [[{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }]];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-backfill-"));
    const recent = new Date().toISOString();
    write("recent-task", { prompt: "do it", threads: thread, startTime: recent, status: "completed" });
    write("linked-task", { prompt: "x", threads: thread, startTime: recent, remoteTaskId: "r-1" });
    write("empty-task", { prompt: "x", threads: [[]], startTime: recent });
    write("voice-abc", { repo: {} });
    write("old-task", { prompt: "x", threads: thread, startTime: "2020-01-01T00:00:00Z", lastUpdate: "2020-01-02T00:00:00Z" });
    write("running-task", { prompt: "x", threads: thread, startTime: recent, status: "running" });
    write("thread-prompt", { threads: [[{ role: "user", content: [{ type: "text", text: "from thread" }] }]], startTime: recent });
    fs.mkdirSync(path.join(dir, "no-meta"));
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("classifies tasks", () => {
    const since = new Date(Date.now() - 10 * DAY);
    const isRunning = (_id: string, meta: any) => meta.status === "running";
    const tasks = scanTasks(dir, { since, isRunning });
    const cat = Object.fromEntries(tasks.map((t) => [t.taskId, t.category]));
    expect(cat).toEqual({
      "recent-task": "candidate",
      "linked-task": "linked",
      "empty-task": "empty",
      "voice-abc": "empty",
      "old-task": "old",
      "running-task": "running",
      "thread-prompt": "candidate",
      "no-meta": "invalid",
    });
  });

  it("--force re-includes linked tasks", () => {
    expect(classifyTask(dir, "linked-task", { force: true }).category).toBe("candidate");
  });

  it("falls back to the first user message for the prompt", () => {
    expect(taskPrompt({ threads: [[{ role: "user", content: "abc" }]] })).toBe("abc");
  });

  it("backfills one task and writes the remote id back", async () => {
    const client: any = {
      createSessionPlaceholder: jest.fn().mockResolvedValue({ sessionId: "s-1" }),
      createMessagePlaceholder: jest.fn().mockResolvedValue({ messageId: "m-1", taskId: "t-1" }),
      updateChatTask: jest.fn().mockResolvedValue({}),
    };
    const task = classifyTask(dir, "recent-task");
    const res = await backfillTask(task, { client, baseDir: dir, workerId: "w" });
    expect(res).toMatchObject({ ok: true, remoteTaskId: "t-1", sessionId: "s-1" });
    expect(client.createSessionPlaceholder).toHaveBeenCalledTimes(1);
    expect(client.updateChatTask).toHaveBeenCalledWith("t-1", expect.objectContaining({
      threads: thread,
      inProgress: false,
    }));
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "recent-task", "metadata.json"), "utf8"));
    expect(meta.remoteTaskId).toBe("t-1");
    expect(meta.knowhowTaskId).toBe("t-1");
    expect(meta.prompt).toBe("do it");
  });

  it("reports failures without throwing", async () => {
    const client: any = {
      createSessionPlaceholder: jest.fn().mockRejectedValue(new Error("boom")),
      createMessagePlaceholder: jest.fn(),
      updateChatTask: jest.fn(),
    };
    const res = await backfillTask(classifyTask(dir, "recent-task"), { client, baseDir: dir });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("boom");
  }, 20000);
});

describe("runPool", () => {
  it("limits concurrency and keeps order", async () => {
    let inFlight = 0;
    let max = 0;
    const out = await runPool([1, 2, 3, 4, 5], 2, async (n) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10]);
    expect(max).toBeLessThanOrEqual(2);
  });
});
