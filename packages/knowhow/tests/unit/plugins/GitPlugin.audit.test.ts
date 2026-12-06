import * as fs from "fs";
import * as path from "path";
import { TimelineCore } from "../../../src/plugins/gitplugin/Core";
import { scanText } from "../../../src/plugins/gitplugin/Audit";
import {
  applyWorkingSetCleanup,
  planWorkingSetCleanup,
} from "../../../src/plugins/gitplugin/WorkingSetCleanup";
import { hist, makeProject, write } from "./gitHelpers";

jest.setTimeout(300000);

// Built at runtime so this file itself never contains a token-looking literal.
const FAKE_GH = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const FAKE_AWS = "AKIA" + "IOSFODNN7EXAMPLQ";

describe("scanText", () => {
  it("reports rule name and line only", () => {
    const hits = scanText(`line one\nGITHUB_TOKEN=${FAKE_GH}\n`);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].line).toBe(2);
    expect(JSON.stringify(hits)).not.toContain(FAKE_GH);
  });

  it("ignores ordinary text", () => {
    expect(scanText("const a = 1;\nhello world\nPORT=3000\n")).toEqual([]);
  });
});

describe("timeline audit (CLI-6)", () => {
  let p: ReturnType<typeof makeProject>;
  beforeEach(() => {
    p = makeProject("ga-");
  });
  afterEach(() => p.cleanup());

  const record = (c: TimelineCore, agent: string, paths: string[]) =>
    c.recorder.recordChange({ agent, paths, kind: "edit", summary: "edit" });

  it("finds a secret in an old commit, with path/commit/agent, and never returns the value", () => {
    const c = new TimelineCore({ root: p.root });
    c.start();
    write(p.root, "notes/env.txt", `AWS=${FAKE_AWS}\nGITHUB_TOKEN=${FAKE_GH}\n`);
    expect(record(c, "task-aaa", ["notes/env.txt"]).sha).toBeTruthy();
    // the file is cleaned afterwards: the old version stays in the timeline
    write(p.root, "notes/env.txt", "clean\n");
    record(c, "task-aaa", ["notes/env.txt"]);

    const scan = c.audit();
    expect(scan.findings.length).toBeGreaterThan(0);
    const f = scan.findings[0];
    expect(f.path).toBe("notes/env.txt");
    expect(f.agent).toBe("task-aaa");
    expect(f.commit).toMatch(/^[0-9a-f]{7,40}$/);
    expect(f.inTip).toBe(false);
    const dump = JSON.stringify(scan);
    expect(dump).not.toContain(FAKE_GH);
    expect(dump).not.toContain(FAKE_AWS);
    c.dispose();
  });

  it("marks a finding that is still in the latest tree", () => {
    const c = new TimelineCore({ root: p.root });
    c.start();
    write(p.root, "cfg.txt", `GITHUB_TOKEN=${FAKE_GH}\n`);
    record(c, "task-bbb", ["cfg.txt"]);
    const scan = c.audit();
    expect(scan.findings.some((f) => f.path === "cfg.txt" && f.inTip)).toBe(true);
    c.dispose();
  });

  it("reports nothing for a clean timeline", () => {
    const c = new TimelineCore({ root: p.root });
    c.start();
    write(p.root, "a.txt", "nothing secret\n");
    record(c, "task-ccc", ["a.txt"]);
    expect(c.audit().findings).toEqual([]);
    c.dispose();
  });

  it("history reset + prune-now removes the blob (compaction is the remedy)", () => {
    const c = new TimelineCore({ root: p.root });
    c.start();
    write(p.root, "old.txt", `GITHUB_TOKEN=${FAKE_GH}\n`);
    record(c, "task-ddd", ["old.txt"]);
    write(p.root, "old.txt", "gone\n");
    record(c, "task-ddd", ["old.txt"]);
    expect(c.audit().findings.length).toBeGreaterThan(0);

    const rep = c.reset({ apply: true, pruneNow: true, force: true });
    expect(rep.applied).toBe(true);
    expect(c.audit().findings).toEqual([]);
    // the old commit's blob is no longer in the object store
    const all = hist(p.root, "cat-file", "--batch-all-objects", "--batch-check");
    const blobs = all.split("\n").filter((l) => l.includes(" blob "));
    for (const b of blobs) {
      const content = hist(p.root, "cat-file", "-p", b.split(" ")[0]);
      expect(content).not.toContain(FAKE_GH);
    }
    c.dispose();
  });
});

describe("working-set cleanup planning", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "wsc-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const finding = (agent: string, p = "a.txt", inTip = false) => ({
    path: p, commit: "abc1234", agent, line: 1, pattern: "github-token", inTip,
  });

  function task(local: string, remote?: string, pushed = true) {
    const d = path.join(dir, local);
    fs.mkdirSync(d, { recursive: true });
    if (remote) fs.writeFileSync(path.join(d, "metadata.json"), JSON.stringify({ remoteTaskId: remote }));
    if (pushed) fs.writeFileSync(path.join(d, "working-set-sync.json"), JSON.stringify({ snapshotId: "s1", pushedAt: 1 }));
  }

  it("maps agents to remote tasks and skips user/system/unsafe ids", () => {
    task("task-1", "remote-1");
    task("task-2");
    const targets = planWorkingSetCleanup(
      [finding("task-1"), finding("task-1", "b.txt", true), finding("task-2"), finding("user"), finding("system"), finding("../etc")],
      dir
    );
    expect(targets.map((t) => t.localTaskId).sort()).toEqual(["task-1", "task-2"]);
    const t1 = targets.find((t) => t.localTaskId === "task-1")!;
    expect(t1.remoteTaskId).toBe("remote-1");
    expect(t1.pushedLocally).toBe(true);
    expect(t1.stillInFiles).toBe(true);
    expect(t1.paths).toEqual(["a.txt", "b.txt"]);
    expect(targets.find((t) => t.localTaskId === "task-2")!.remoteTaskId).toBeUndefined();
  });

  it("dry-run never calls the backend; apply deletes and forgets local push state", async () => {
    task("task-1", "remote-1");
    task("task-2");
    const targets = planWorkingSetCleanup([finding("task-1"), finding("task-2")], dir);
    const api = { deleteTaskWorkingSet: jest.fn().mockResolvedValue({ deletedSnapshots: 3 }) };

    const dry = await applyWorkingSetCleanup(targets, api, dir, { apply: false });
    expect(api.deleteTaskWorkingSet).not.toHaveBeenCalled();
    expect(dry.map((d) => d.status).sort()).toEqual(["dry-run", "skipped-not-synced"]);

    const res = await applyWorkingSetCleanup(targets, api, dir, { apply: true });
    expect(api.deleteTaskWorkingSet).toHaveBeenCalledTimes(1);
    expect(api.deleteTaskWorkingSet).toHaveBeenCalledWith("remote-1");
    expect(res.find((r) => r.localTaskId === "task-1")).toMatchObject({ status: "deleted", deletedSnapshots: 3 });
    expect(fs.existsSync(path.join(dir, "task-1", "working-set-sync.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "task-2", "working-set-sync.json"))).toBe(true);
  });

  it("treats 404 as already deleted and reports other errors without throwing", async () => {
    task("task-1", "remote-1");
    task("task-3", "remote-3");
    const targets = planWorkingSetCleanup([finding("task-1"), finding("task-3")], dir);
    const api = {
      deleteTaskWorkingSet: jest.fn(async (id: string) => {
        if (id === "remote-1") throw Object.assign(new Error("nf"), { response: { status: 404 } });
        throw new Error("boom");
      }),
    };
    const res = await applyWorkingSetCleanup(targets, api, dir, { apply: true });
    expect(res.find((r) => r.localTaskId === "task-1")!.status).toBe("deleted");
    expect(res.find((r) => r.localTaskId === "task-3")).toMatchObject({ status: "error", error: "boom" });
  });

  describe("immediate purge (bulk + fallback)", () => {
    const purged = (id: string, extra = {}) => ({
      taskId: id,
      status: "purged" as const,
      deletedSnapshots: 2,
      versionsDeleted: 5,
      ...extra,
    });

    it("uses the bulk purge with reason secret-exposure and forgets local push state", async () => {
      task("task-1", "remote-1");
      const targets = planWorkingSetCleanup([finding("task-1")], dir);
      const api = {
        deleteTaskWorkingSet: jest.fn(),
        purgeTaskWorkingSets: jest.fn().mockResolvedValue({ results: [purged("remote-1")], truncated: false }),
      };
      const res = await applyWorkingSetCleanup(targets, api, dir, { apply: true });
      expect(api.purgeTaskWorkingSets).toHaveBeenCalledWith({ taskIds: ["remote-1"], reason: "secret-exposure" });
      expect(api.deleteTaskWorkingSet).not.toHaveBeenCalled();
      expect(res[0]).toMatchObject({ status: "deleted", deletedSnapshots: 2, versionsDeleted: 5 });
      expect(res[0].graceWindow).toBeUndefined();
      expect(fs.existsSync(path.join(dir, "task-1", "working-set-sync.json"))).toBe(false);
    });

    it("chunks into <=100 task ids per call", async () => {
      const targets = Array.from({ length: 205 }, (_, i) => ({
        localTaskId: `t${i}`,
        remoteTaskId: `r${i}`,
        pushedLocally: false,
        stillInFiles: false,
        paths: [],
      }));
      const api = {
        deleteTaskWorkingSet: jest.fn(),
        purgeTaskWorkingSets: jest.fn(async (req: { taskIds: string[] }) => ({
          results: req.taskIds.map((id) => purged(id)),
        })),
      };
      const res = await applyWorkingSetCleanup(targets, api, dir, { apply: true });
      expect(api.purgeTaskWorkingSets.mock.calls.map((c) => c[0].taskIds.length)).toEqual([100, 100, 5]);
      expect(res).toHaveLength(205);
      expect(res.every((r) => r.status === "deleted")).toBe(true);
    });

    it("reports per-task errors from a partial bulk answer without failing the others", async () => {
      task("task-1", "remote-1");
      task("task-3", "remote-3");
      const targets = planWorkingSetCleanup([finding("task-1"), finding("task-3")], dir);
      const api = {
        deleteTaskWorkingSet: jest.fn(),
        purgeTaskWorkingSets: jest.fn().mockResolvedValue({
          results: [purged("remote-1"), { taskId: "remote-3", status: "error", failures: 1 }],
        }),
      };
      const res = await applyWorkingSetCleanup(targets, api, dir, { apply: true });
      expect(res.find((r) => r.localTaskId === "task-1")!.status).toBe("deleted");
      expect(res.find((r) => r.localTaskId === "task-3")!.status).toBe("error");
      // a failed purge keeps the local state so a retry is possible
      expect(fs.existsSync(path.join(dir, "task-3", "working-set-sync.json"))).toBe(true);
    });

    it.each([400, 404, 405])("falls back to single deletes when the bulk route answers %i (older server)", async (code) => {
      task("task-1", "remote-1");
      const targets = planWorkingSetCleanup([finding("task-1")], dir);
      const api = {
        // old server: the plain delete ignores purge=immediate and answers the old shape
        deleteTaskWorkingSet: jest.fn().mockResolvedValue({ taskId: "remote-1", deletedSnapshots: 1 }),
        purgeTaskWorkingSets: jest.fn().mockRejectedValue(Object.assign(new Error("x"), { response: { status: code } })),
      };
      const res = await applyWorkingSetCleanup(targets, api, dir, { apply: true });
      expect(api.deleteTaskWorkingSet).toHaveBeenCalledWith("remote-1");
      expect(res[0]).toMatchObject({ status: "deleted", deletedSnapshots: 1, graceWindow: true });
    });

    it("does not fall back (and does not throw) on other bulk errors", async () => {
      task("task-1", "remote-1");
      const targets = planWorkingSetCleanup([finding("task-1")], dir);
      const api = {
        deleteTaskWorkingSet: jest.fn(),
        purgeTaskWorkingSets: jest.fn().mockRejectedValue(Object.assign(new Error("slow down"), { response: { status: 429 } })),
      };
      const res = await applyWorkingSetCleanup(targets, api, dir, { apply: true });
      expect(api.deleteTaskWorkingSet).not.toHaveBeenCalled();
      expect(res[0]).toMatchObject({ status: "error", error: "slow down" });
    });

    it("never calls the bulk route in dry-run", async () => {
      task("task-1", "remote-1");
      const targets = planWorkingSetCleanup([finding("task-1")], dir);
      const api = { deleteTaskWorkingSet: jest.fn(), purgeTaskWorkingSets: jest.fn() };
      const res = await applyWorkingSetCleanup(targets, api, dir, { apply: false });
      expect(api.purgeTaskWorkingSets).not.toHaveBeenCalled();
      expect(res[0].status).toBe("dry-run");
    });
  });
});
