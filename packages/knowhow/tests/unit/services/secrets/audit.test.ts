import fs from "fs";
import os from "os";
import path from "path";
import { SecretRedactor } from "../../../../src/services/secrets/Redactor";
import {
  auditFile,
  auditFiles,
  collectAuditTargets,
  scrubRemoteTask,
  RemoteTaskApi,
} from "../../../../src/services/secrets/audit";

const SECRET = "fake-leaked-key-0123456789abcdef";
const OTHER = "another-fake-token-zyxwvut987";

function redactor() {
  const r = new SecretRedactor({ env: false, patterns: false });
  r.add("env://OPENAI_API_KEY", SECRET);
  r.add("vault://ai/XAI_API_KEY", OTHER);
  return r;
}

describe("secrets audit", () => {
  let dir: string;
  let home: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-audit-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-audit-home-"));
    fs.mkdirSync(path.join(dir, ".knowhow/chats/sessions"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".knowhow/processes/p1"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".knowhow/chats/sessions/.git"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const session = (extra: any = {}) => ({
    sessionId: "task-1",
    knowhowTaskId: "11111111-2222-4333-8444-555555555555",
    initialInput: "hello",
    threads: [
      [
        { role: "user", content: "print env" },
        { role: "tool", tool_call_id: "1", content: `OPENAI_API_KEY=${SECRET}\nXAI=${OTHER}` },
      ],
      [{ role: "assistant", content: `the key is ${SECRET}` }],
    ],
    ...extra,
  });

  it("collects sessions + history by default, processes with --processes, ~/.knowhow with --all", () => {
    const s = path.join(dir, ".knowhow/chats/sessions/a.json");
    const h = path.join(dir, ".knowhow/chats/history.json");
    const p = path.join(dir, ".knowhow/processes/p1/stdout");
    const g = path.join(dir, ".knowhow/chats/sessions/.git/x");
    const hh = path.join(home, ".knowhow/chats/sessions/b.json");
    fs.mkdirSync(path.dirname(hh), { recursive: true });
    for (const f of [s, h, p, g, hh]) fs.writeFileSync(f, "{}");

    expect(collectAuditTargets({ cwd: dir, home })).toEqual(expect.arrayContaining([s, h]));
    expect(collectAuditTargets({ cwd: dir, home })).not.toContain(p);
    expect(collectAuditTargets({ cwd: dir, home })).not.toContain(g);
    expect(collectAuditTargets({ cwd: dir, home, processes: true })).toContain(p);
    expect(collectAuditTargets({ cwd: dir, home, all: true })).toEqual(expect.arrayContaining([s, h, p, hh]));
    expect(collectAuditTargets({ cwd: dir, home, paths: [".knowhow/processes"] })).toEqual([p]);
  });

  it("reports labels, counts, locations and sync status without values", () => {
    const file = path.join(dir, ".knowhow/chats/sessions/task-1.json");
    fs.writeFileSync(file, JSON.stringify(session(), null, 2));
    const f = auditFile(file, redactor())!;
    expect(f.kind).toBe("session");
    expect(f.count).toBe(3);
    expect(f.labels).toEqual({ "env://OPENAI_API_KEY": 2, "vault://ai/XAI_API_KEY": 1 });
    expect(f.locations).toEqual(["threads[0][1]", "threads[1][0]"]);
    expect(f.knowhowTaskId).toBe("11111111-2222-4333-8444-555555555555");
    expect(f.fixed).toBeUndefined();
    expect(JSON.stringify(f)).not.toContain(SECRET);
    // dry run doesn't touch the file
    expect(fs.readFileSync(file, "utf8")).toContain(SECRET);
  });

  it("returns undefined for clean files", () => {
    const file = path.join(dir, "clean.json");
    fs.writeFileSync(file, JSON.stringify({ threads: [[{ role: "user", content: "hi" }]] }));
    expect(auditFile(file, redactor())).toBeUndefined();
  });

  it("--fix rewrites JSON atomically, keeps the mode and valid JSON", () => {
    const file = path.join(dir, ".knowhow/chats/sessions/task-1.json");
    fs.writeFileSync(file, JSON.stringify(session(), null, 2) + "\n", { mode: 0o640 });
    fs.chmodSync(file, 0o640);
    const f = auditFile(file, redactor(), { fix: true })!;
    expect(f.fixed).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(OTHER);
    const parsed = JSON.parse(text);
    expect(parsed.threads[0][1].content).toBe("OPENAI_API_KEY=[REDACTED:env://OPENAI_API_KEY]\nXAI=[REDACTED:vault://ai/XAI_API_KEY]");
    expect(text.endsWith("\n")).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(path.dirname(file)).filter((n) => n.includes(".bak-"))).toEqual([]);
    // second run is clean
    expect(auditFile(file, redactor())).toBeUndefined();
  });

  it("--fix handles plain text (process logs) and --backup keeps a copy", () => {
    const file = path.join(dir, ".knowhow/processes/p1/stdout");
    fs.writeFileSync(file, `line1\nexport OPENAI_API_KEY=${SECRET}\nencoded=${encodeURIComponent(SECRET + "/x")}\n`);
    const summary = auditFiles([file], redactor(), { fix: true, backup: true });
    expect(summary.total).toBe(2); // raw + URL-encoded
    expect(summary.findings[0].kind).toBe("text");
    expect(fs.readFileSync(file, "utf8")).toContain("export OPENAI_API_KEY=[REDACTED:env://OPENAI_API_KEY]");
    expect(fs.readFileSync(file, "utf8")).toContain("encoded=[REDACTED:env://OPENAI_API_KEY]");
    expect(fs.readdirSync(path.dirname(file)).some((n) => n.startsWith("stdout.bak-"))).toBe(true);
  });

  it("skips files over maxBytes", () => {
    const file = path.join(dir, "big.log");
    fs.writeFileSync(file, SECRET.repeat(10));
    const summary = auditFiles([file], redactor(), { maxBytes: 10 });
    expect(summary.total).toBe(0);
    expect(summary.findings[0].error).toMatch(/skipped/);
  });

  describe("scrubRemoteTask", () => {
    const client = (threads: any[][], opts: { fail?: number; result?: any } = {}) => {
      const api: jest.Mocked<RemoteTaskApi> = {
        getTaskThreads: jest.fn().mockResolvedValue(threads),
        replaceTaskThread: jest.fn().mockImplementation(async () => {
          if (opts.fail) throw Object.assign(new Error("x"), { response: { status: opts.fail } });
          return {};
        }),
        getTaskDetails: jest.fn().mockResolvedValue({ data: { result: opts.result } }),
      };
      return api;
    };

    it("dry run reports without writing", async () => {
      const api = client(session().threads);
      const r = await scrubRemoteTask(api, "11111111-2222-4333-8444-555555555555", redactor());
      expect(r).toEqual(expect.objectContaining({ threads: [0, 1], count: 3, applied: false }));
      expect(api.replaceTaskThread).not.toHaveBeenCalled();
    });

    it("replaces only changed threads with expectedLength and redacts the result", async () => {
      const threads = [[{ role: "user", content: "clean" }], ...session().threads];
      const api = client(threads, { result: `done: ${SECRET}` });
      const r = await scrubRemoteTask(api, "11111111-2222-4333-8444-555555555555", redactor(), { apply: true });
      expect(r.applied).toBe(true);
      expect(r.result).toBe(true);
      expect(r.threads).toEqual([1, 2]);
      expect(api.replaceTaskThread).toHaveBeenCalledTimes(2);
      const [taskId, index, body] = api.replaceTaskThread.mock.calls[0];
      expect(taskId).toBe("11111111-2222-4333-8444-555555555555");
      expect(index).toBe(1);
      expect(body.expectedLength).toBe(2);
      expect(body.result).toBe("done: [REDACTED:env://OPENAI_API_KEY]");
      expect(JSON.stringify(api.replaceTaskThread.mock.calls)).not.toContain(SECRET);
    });

    it("reports 409 conflicts and 404s gracefully", async () => {
      const r = await scrubRemoteTask(client(session().threads, { fail: 409 }), "11111111-2222-4333-8444-555555555555", redactor(), { apply: true });
      expect(r.applied).toBe(false);
      expect(r.error).toMatch(/409/);

      const missing: RemoteTaskApi = {
        getTaskThreads: jest.fn().mockRejectedValue(Object.assign(new Error("nf"), { response: { status: 404 } })),
        replaceTaskThread: jest.fn(),
      };
      const r2 = await scrubRemoteTask(missing, "gone", redactor(), { apply: true });
      expect(r2.error).toMatch(/404/);
      expect(missing.replaceTaskThread).not.toHaveBeenCalled();
    });
  });
});
