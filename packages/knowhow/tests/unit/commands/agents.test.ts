import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Command } from "commander";

const startChat = jest.fn().mockResolvedValue(undefined);
const setupServices = jest.fn().mockResolvedValue(undefined);

jest.mock("../../../src/chat", () => ({ startChat }));
jest.mock("../../../src/commands/services", () => ({ setupServices }));

import { addAgentsCommand, getStatus, cmdSync } from "../../../src/commands/agents";

describe("agents resume terminal UX", () => {
  let previousCwd: string;
  let tempDir: string;
  let isTTYDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    previousCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-agents-command-"));
    process.chdir(tempDir);
    const taskId = "1700000000-resumable-task";
    fs.mkdirSync(path.join(".knowhow", "processes", "agents", taskId), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(".knowhow", "processes", "agents", taskId, "metadata.json"),
      JSON.stringify({ taskId, status: "completed", threads: [[]] })
    );
    isTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
  });

  afterEach(() => {
    process.chdir(previousCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (isTTYDescriptor) {
      Object.defineProperty(process.stdin, "isTTY", isTTYDescriptor);
    } else {
      delete (process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY;
    }
  });

  test("opens chat with the interactive resume command by default", async () => {
    const program = new Command();
    addAgentsCommand(program, jest.fn());

    await program.parseAsync([
      "node",
      "knowhow",
      "agents",
      "resume",
      "1700000000-resumable-task",
      "--rollback",
      "2",
    ]);

    expect(setupServices).toHaveBeenCalledTimes(1);
    expect(startChat).toHaveBeenCalledWith(
      "/resume 1700000000-resumable-task --rollback 2"
    );
  });
});

describe("agents effective status", () => {
  let previousCwd: string;
  let tempDir: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-agent-status-"));
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test("keeps a running status when the recorded process is alive", () => {
    expect(getStatus("task", { status: "running", pid: process.pid })).toBe(
      "running"
    );
  });

  test("reports a running task as failed when its process exited", () => {
    expect(getStatus("task", { status: "running", pid: 2_147_483_647 })).toBe(
      "failed"
    );
  });

  test("reports old legacy running records without a pid as stale", () => {
    expect(
      getStatus("task", {
        status: "running",
        lastUpdate: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      })
    ).toBe("stale");
  });

  test("never overrides a persisted terminal status", () => {
    expect(getStatus("task", { status: "completed", pid: process.pid })).toBe(
      "completed"
    );
  });
});

describe("agents sync", () => {
  let previousCwd: string;
  let tempDir: string;
  let logs: string[];
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  beforeEach(() => {
    previousCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-agents-sync-"));
    process.chdir(tempDir);
    const dir = path.join(".knowhow", "processes", "agents");
    const write = (id: string, meta: any) => {
      fs.mkdirSync(path.join(dir, id), { recursive: true });
      fs.writeFileSync(path.join(dir, id, "metadata.json"), JSON.stringify(meta));
    };
    const now = new Date().toISOString();
    const threads = [[{ role: "user", content: "hi" }]];
    write("1700000001-done", { prompt: "hi", threads, startTime: now, status: "completed" });
    write("1700000002-linked", { prompt: "hi", threads, startTime: now, status: "completed", remoteTaskId: "r" });
    write("voice-1", {});
    logs = [];
    logSpy = jest.spyOn(console, "log").mockImplementation((...a) => {
      logs.push(a.join(" "));
    });
    errSpy = jest.spyOn(console, "error").mockImplementation((...a) => {
      logs.push(a.join(" "));
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.chdir(previousCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test("dry run prints counts without network", async () => {
    const code = await cmdSync(undefined, { since: "10 days ago", dryRun: true });
    expect(code).toBe(0);
    const out = logs.join("\n");
    expect(out).toMatch(/to sync:\s+1/);
    expect(out).toMatch(/already linked:\s+1/);
    expect(out).toMatch(/empty\/no prompt:\s+1/);
    expect(out).toContain("1700000001-done");
    expect(out).toContain("Dry run");
  });

  test("argument errors return 1", async () => {
    expect(await cmdSync(undefined, {})).toBe(1);
    expect(await cmdSync(undefined, { since: "whenever" })).toBe(1);
    expect(await cmdSync(undefined, { since: "1d", concurrency: "0" })).toBe(1);
    expect(await cmdSync("does-not-exist", {})).toBe(1);
  });
});
