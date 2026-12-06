import * as fs from "fs";
import * as path from "path";
import { Command } from "commander";

const deleteTaskWorkingSet = jest.fn();
jest.mock("../../../src/commands/mcp", () => ({
  getRemoteClient: jest.fn(async () => ({ deleteTaskWorkingSet })),
}));

import { addHistoryCommand } from "../../../src/commands/history";
import { TimelineCore } from "../../../src/plugins/gitplugin/Core";
import { makeProject, write } from "./gitHelpers";

jest.setTimeout(300000);

const FAKE_GH = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

async function run(...args: string[]) {
  const program = new Command();
  program.exitOverride();
  addHistoryCommand(program);
  const out: string[] = [];
  const err: string[] = [];
  const log = jest.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  const error = jest.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  process.exitCode = 0;
  try {
    await program.parseAsync(["node", "knowhow", "history", "audit", ...args]);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  const code = process.exitCode as number | undefined;
  process.exitCode = 0;
  return { out: out.join("\n"), err: err.join("\n"), code };
}

describe("knowhow history audit", () => {
  let p: ReturnType<typeof makeProject>;
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

  beforeEach(() => {
    p = makeProject("ha-");
    deleteTaskWorkingSet.mockReset().mockResolvedValue({ deletedSnapshots: 2 });
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });

    const c = new TimelineCore({ root: p.root });
    c.start();
    write(p.root, "env.txt", `GITHUB_TOKEN=${FAKE_GH}\n`);
    c.recorder.recordChange({ agent: "task-1", paths: ["env.txt"], kind: "edit", summary: "x" });
    write(p.root, "env.txt", "clean\n");
    c.recorder.recordChange({ agent: "task-1", paths: ["env.txt"], kind: "edit", summary: "y" });
    c.dispose();

    const d = path.join(p.root, ".knowhow", "processes", "agents", "task-1");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "metadata.json"), JSON.stringify({ remoteTaskId: "remote-1" }));
    fs.writeFileSync(path.join(d, "working-set-sync.json"), JSON.stringify({ snapshotId: "s", pushedAt: 1 }));
  });

  afterEach(() => {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else delete (process.stdin as any).isTTY;
    p.cleanup();
  });

  it("reports path/commit/agent/rule, never the value, advises compaction, exits 2", async () => {
    const r = await run();
    expect(r.out).toContain("env.txt");
    expect(r.out).toContain("task-1");
    expect(r.out).toMatch(/compact/i);
    expect(r.out).toContain("history audit --apply");
    expect(r.out).not.toContain(FAKE_GH);
    expect(r.err).not.toContain(FAKE_GH);
    expect(r.code).toBe(2);
    expect(deleteTaskWorkingSet).not.toHaveBeenCalled();
  });

  it("--json has findings and the planned working-set deletion, without the value", async () => {
    const r = await run("--json");
    const j = JSON.parse(r.out);
    expect(j.findings.length).toBeGreaterThan(0);
    expect(j.workingSets[0]).toMatchObject({ localTaskId: "task-1", remoteTaskId: "remote-1", status: "dry-run" });
    expect(r.out).not.toContain(FAKE_GH);
  });

  it("--apply fails closed without a TTY and without --yes", async () => {
    const r = await run("--apply");
    expect(r.err).toMatch(/without --yes/);
    expect(r.code).toBe(1);
    expect(deleteTaskWorkingSet).not.toHaveBeenCalled();
    const c = new TimelineCore({ root: p.root });
    expect(c.audit().findings.length).toBeGreaterThan(0);
  });

  it("--apply --yes compacts the timeline and deletes the pushed working set", async () => {
    const r = await run("--apply", "--yes", "--prune-now");
    expect(r.out).toMatch(/compacted/i);
    expect(deleteTaskWorkingSet).toHaveBeenCalledWith("remote-1");
    expect(r.out).toContain("task-1 -> remote-1");
    expect(r.out).not.toContain(FAKE_GH);
    expect(r.code).toBe(0);
    const c = new TimelineCore({ root: p.root });
    expect(c.audit().findings).toEqual([]);
    expect(
      fs.existsSync(path.join(p.root, ".knowhow", "processes", "agents", "task-1", "working-set-sync.json"))
    ).toBe(false);
  });

  it("--no-working-sets compacts but leaves the backend alone", async () => {
    await run("--apply", "--yes", "--no-working-sets");
    expect(deleteTaskWorkingSet).not.toHaveBeenCalled();
    const c = new TimelineCore({ root: p.root });
    expect(c.audit().findings).toEqual([]);
  });

  it("tells the user about a backend failure and keeps going", async () => {
    deleteTaskWorkingSet.mockRejectedValue(new Error("backend down"));
    const r = await run("--apply", "--yes");
    expect(r.out).toContain("backend down");
  });
});
