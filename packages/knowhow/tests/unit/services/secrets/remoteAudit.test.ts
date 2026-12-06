import fs from "fs";
import os from "os";
import path from "path";
import { SecretRedactor } from "../../../../src/services/secrets/Redactor";
import { auditRemote } from "../../../../src/services/secrets/remoteAudit";
import { scrubRemoteTask } from "../../../../src/services/secrets/audit";

const SECRET = "fake-leaked-key-0123456789abcdef";

function redactor() {
  const r = new SecretRedactor({ env: false, patterns: false });
  r.add("vault://ai/OPENAI_API_KEY", SECRET);
  return r;
}

function mockApi(nSessions = 2): any {
  const sessions = Array.from({ length: nSessions }, (_, i) => ({
    id: `s${i}`, title: `Session ${i}`, updatedAt: `2026-11-0${i + 1}T00:00:00Z`,
  }));
  const messages: Record<string, any[]> = {
    s0: [
      { role: "user", id: "m0u", content: `use ${SECRET}` },
      {
        role: "assistant", id: "m0a", content: `done with ${SECRET}`,
        tasks: [
          { id: "t0", response: `result ${SECRET}`, threadStorage: "inline", threads: [[]] },
          { id: "t0child", parentTaskId: "t0", response: "ok", threadStorage: "rows" },
        ],
      },
    ],
    s1: [
      { role: "user", id: "m1u", content: "hello" },
      { role: "assistant", id: "m1a", content: "hi", tasks: [{ id: "t1", response: "clean", threadStorage: "rows" }] },
    ],
  };
  const threads: Record<string, any[][]> = {
    t0: [[{ role: "user", content: "x" }, { role: "assistant", tool_calls: [{ id: "c1", function: { name: "execCommand", arguments: `{"cmd":"echo ${SECRET}"}` } }] }]],
    t0child: [[{ role: "tool", name: "readFile", tool_call_id: "c2", content: SECRET }]],
    t1: [[{ role: "user", content: "clean" }]],
  };
  return {
    getChatSessions: jest.fn().mockResolvedValue({ data: sessions }),
    getChatSessionMessages: jest.fn(async (id: string) => ({ data: messages[id] || [] })),
    getTaskDetails: jest.fn(async (id: string) => ({ data: { taskId: id, threads: threads[id] } })),
    getTaskThreads: jest.fn(async (id: string) => threads[id]),
    replaceTaskThread: jest.fn().mockResolvedValue({}),
    updateChatTask: jest.fn().mockResolvedValue({}),
  } as any;
}

describe("auditRemote", () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-remote-audit-"))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));


  it("retries failed sessions on resume and falls back to smaller message bodies on gateway errors", async () => {
    const api = mockApi();
    const stateFile = path.join(dir, "state.json");
    const fail = Object.assign(new Error("bad gateway"), { status: 502 });
    // s0 fails at every size on the first run
    api.getChatSessionMessages.mockImplementation(async (id: string) => {
      if (id === "s0") throw fail;
      return { data: [] };
    });
    const r = redactor();
    const first = await auditRemote(api, { redactor: r, stateFile, retryBaseMs: 1 });
    expect(first.errors.map((e) => e.sessionId)).toEqual(["s0"]);
    // second run: full size still fails, smaller size works -> scanned, flagged as truncated
    const good = mockApi().getChatSessionMessages;
    api.getChatSessionMessages.mockImplementation(async (id: string, p: any) => {
      if (p?.maxContentChars > 100_000) throw fail;
      return good(id);
    });
    const second = await auditRemote(api, { redactor: r, stateFile, retryBaseMs: 1 });
    expect(second.sessionsScannedThisRun).toBe(1);
    expect(second.tasks.find((t) => t.taskId === "t0")).toBeTruthy();
    expect(second.errors).toHaveLength(1);
    expect(second.errors[0].error).toMatch(/truncated to 100000/);
  });

  it("scans chat text, task responses and full threads; reports names and counts only", async () => {
    const api = mockApi();
    const stateFile = path.join(dir, "state.json");
    const s = await auditRemote(api, { redactor: redactor(), stateFile, concurrency: 2 });
    expect(s.sessionsListed).toBe(2);
    expect(s.capped).toBe(false);
    expect(s.tasksScanned).toBe(3);
    const t0 = s.tasks.find((t) => t.taskId === "t0")!;
    expect(t0.kinds).toEqual({ "task.response": 1, threads: 1 });
    expect(t0.locations).toEqual(["response", "threads[0][1] assistant tool:execCommand"]);
    expect(t0.threadStorage).toBe("inline");
    const child = s.tasks.find((t) => t.taskId === "t0child")!;
    expect(child.parentTaskId).toBe("t0");
    expect(child.locations).toEqual(["threads[0][0] tool tool:readFile"]);
    expect(s.chat.map((c) => [c.kind, c.fixable])).toEqual([
      ["chat.request", false],
      ["chat.response", true],
    ]);
    expect(s.labels["vault://ai/OPENAI_API_KEY"]).toEqual({ occurrences: 5, tasks: 2, chatMessages: 2 });
    expect(api.replaceTaskThread).not.toHaveBeenCalled();
    // state never contains secret values and is private
    const raw = fs.readFileSync(stateFile, "utf8");
    expect(raw).not.toContain(SECRET);
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
  });

  it("resumes: unchanged sessions are skipped, changed ones rescanned", async () => {
    const api = mockApi();
    const stateFile = path.join(dir, "state.json");
    await auditRemote(api, { redactor: redactor(), stateFile, limit: 1 });
    expect(api.getChatSessionMessages).toHaveBeenCalledTimes(1);
    const s2 = await auditRemote(api, { redactor: redactor(), stateFile });
    expect(api.getChatSessionMessages).toHaveBeenCalledTimes(2);
    expect(s2.sessionsScannedThisRun).toBe(1);
    expect(s2.tasksScanned).toBe(3);
    const s3 = await auditRemote(api, { redactor: redactor(), stateFile });
    expect(s3.sessionsScannedThisRun).toBe(0);
    expect(s3.tasks.length).toBe(2);
    // restart rescans everything without duplicating findings
    const s4 = await auditRemote(api, { redactor: redactor(), stateFile, restart: true });
    expect(s4.sessionsScannedThisRun).toBe(2);
    expect(s4.tasks.length).toBe(2);
  });

  it("flags the 200-session server cap", async () => {
    const api = mockApi(200);
    const s = await auditRemote(api, { redactor: redactor(), limit: 1 });
    expect(s.capped).toBe(true);
  });

  it("pages through sessions when the server honours limit/offset", async () => {
    const all = Array.from({ length: 1200 }, (_, i) => ({ id: `p${i}`, updatedAt: "2026-11-01T00:00:00Z" }));
    const api = mockApi(0);
    api.getChatSessions.mockImplementation(async ({ limit, offset }: any) => ({ data: all.slice(offset, offset + limit) }));
    const s = await auditRemote(api, { redactor: redactor(), limit: 1 });
    expect(s.sessionsListed).toBe(1200);
    expect(s.capped).toBe(false);
    expect(api.getChatSessions.mock.calls.map((c: any[]) => c[0].offset)).toEqual([0, 500, 1000]);
  });

  it("detects a server that ignores offset (repeated page)", async () => {
    const page = Array.from({ length: 500 }, (_, i) => ({ id: `q${i}` }));
    const api = mockApi(0);
    api.getChatSessions.mockResolvedValue({ data: page });
    const s = await auditRemote(api, { redactor: redactor(), limit: 1 });
    expect(s.sessionsListed).toBe(500);
    expect(s.capped).toBe(true);
  });

  it("fix mode scrubs threads and the response, falling back to a full update for inline tasks", async () => {
    const api = mockApi();
    api.replaceTaskThread.mockImplementation(async (id: string) => {
      if (id === "t0") throw Object.assign(new Error("HTTP 409"), { status: 409, body: { code: "inline_storage" } });
      return {};
    });
    const s = await auditRemote(api, { redactor: redactor(), fix: true });
    expect(s.tasks.every((t) => t.fixed)).toBe(true);
    expect(api.updateChatTask).toHaveBeenCalledTimes(1);
    const [id, body] = api.updateChatTask.mock.calls[0];
    expect(id).toBe("t0");
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(body.result).toBe("result [REDACTED:vault://ai/OPENAI_API_KEY]");
  });
});

describe("scrubRemoteTask with a known response", () => {
  it("uses opts.result instead of the details endpoint", async () => {
    const api: any = {
      getTaskThreads: jest.fn().mockResolvedValue([[{ role: "user", content: "clean" }]]),
      getTaskDetails: jest.fn(),
      replaceTaskThread: jest.fn().mockResolvedValue({}),
    };
    const r = await scrubRemoteTask(api, "t", redactor(), { apply: true, result: `r ${SECRET}` });
    expect(api.getTaskDetails).not.toHaveBeenCalled();
    expect(r.result).toBe(true);
    expect(api.replaceTaskThread.mock.calls[0][2].result).toBe("r [REDACTED:vault://ai/OPENAI_API_KEY]");
  });
});

describe("auditRemote against a server with the redaction endpoints", () => {
  function newServer() {
    const api = mockApi();
    const threads: Record<string, any[][]> = {
      t0: [[{ role: "user", content: "x" }, { role: "assistant", content: `big ${SECRET}` }, { role: "user", content: "y" }]],
      t0child: [[{ role: "tool", name: "readFile", tool_call_id: "c2", content: SECRET }]],
      t1: [[{ role: "user", content: "clean" }]],
    };
    const fullRequest = `${"a".repeat(50)} ${SECRET} tail`;
    api.getChatSessionMessages.mockImplementation(async (id: string) => {
      if (id !== "s0") return { data: [] };
      return {
        data: [
          { role: "user", id: "m0u", content: "aaaa…[truncated 9000 of 9050 characters]" },
          { role: "assistant", id: "m0a", content: `done with ${SECRET}`, tasks: [{ id: "t0", response: "short", threadStorage: "rows", threads: [[]] }] },
        ],
      };
    });
    api.getTaskDetails.mockImplementation(async (id: string, include: boolean) => {
      if (include !== false) throw Object.assign(new Error("gateway"), { status: 504 });
      return { data: { taskId: id, threadLengths: (threads[id] || []).map((t) => t.length), response: `full response ${SECRET}`, threadStorage: "rows" } };
    });
    api.getTaskThreadPage = jest.fn(async (id: string, index: number, { offset, limit }: any) => {
      const all = threads[id][index];
      const page = all.slice(offset, offset + Math.min(limit, 2)); // server pages in 2s
      return { data: { messages: page, hasMore: offset + page.length < all.length } };
    });
    api.getChatMessageContent = jest.fn(async (_s: string, _m: string, { field, offset }: any) => {
      const text = field === "request" ? fullRequest : `done with ${SECRET}`;
      const chunk = text.slice(offset, offset + 30);
      return { data: { text: chunk, hasMore: offset + chunk.length < text.length, length: text.length } };
    });
    api.updateChatMessage = jest.fn().mockResolvedValue({ data: {} });
    api.redactTask = jest.fn().mockResolvedValue({ data: { status: "running" } });
    return { api, fullRequest };
  }

  it("reads huge tasks page by page and truncated messages in full; requests are fixable", async () => {
    const { api } = newServer();
    const s = await auditRemote(api, { redactor: redactor(), limit: 1 });
    expect(api.getTaskDetails).toHaveBeenCalledWith("t0", false);
    expect(api.getTaskDetails).not.toHaveBeenCalledWith("t0", true);
    const t0 = s.tasks.find((t) => t.taskId === "t0")!;
    expect(t0.error).toBeUndefined();
    expect(t0.kinds).toEqual({ "task.response": 1, threads: 1 });
    expect(s.chat.map((c) => [c.kind, c.fixable])).toEqual([
      ["chat.request", true],
      ["chat.response", true],
    ]);
    expect(s.errors).toEqual([]);
  });

  it("fix uses the redact endpoint (never thread PUT with result) and edits chat messages", async () => {
    const { api } = newServer();
    const s = await auditRemote(api, { redactor: redactor(), limit: 1, fix: true });
    expect(api.replaceTaskThread).not.toHaveBeenCalled();
    expect(api.updateChatTask).not.toHaveBeenCalled();
    expect(api.redactTask).toHaveBeenCalledTimes(1);
    const [id, body] = api.redactTask.mock.calls[0];
    expect(id).toBe("t0");
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(body).not.toHaveProperty("result");
    expect(body.response).toBe("full response [REDACTED:vault://ai/OPENAI_API_KEY]");
    expect(body.threads).toEqual([
      { index: 0, expectedLength: 3, messages: expect.any(Array) },
    ]);
    expect(body.threads[0].messages).toHaveLength(3);
    expect(api.updateChatMessage).toHaveBeenCalledTimes(2);
    const req = api.updateChatMessage.mock.calls.find((c: any[]) => "request" in c[2]);
    expect(req[2].request).toBe(`${"a".repeat(50)} [REDACTED:vault://ai/OPENAI_API_KEY] tail`);
    expect(s.chat.every((c) => c.fixed)).toBe(true);
    expect(s.tasks.find((t) => t.taskId === "t0")!.fixed).toBe(true);
  });

  it("falls back to per-thread writes when the redact endpoint is missing", async () => {
    const { api } = newServer();
    api.redactTask.mockRejectedValue(Object.assign(new Error("nf"), { status: 404 }));
    const s = await auditRemote(api, { redactor: redactor(), limit: 1, fix: true });
    expect(api.replaceTaskThread).toHaveBeenCalled();
    expect(s.tasks.find((t) => t.taskId === "t0")!.fixed).toBe(true);
  });

  it("reports a redact conflict without echoing content", async () => {
    const { api } = newServer();
    api.redactTask.mockRejectedValue(Object.assign(new Error(`conflict ${SECRET}`), { status: 409 }));
    const s = await auditRemote(api, { redactor: redactor(), limit: 1, fix: true });
    const t0 = s.tasks.find((t) => t.taskId === "t0")!;
    expect(t0.fixed).toBe(false);
    expect(t0.error).toMatch(/409/);
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });

  it("scans and fixes org messages with --org-messages", async () => {
    const { api } = newServer();
    api.getOrgMessages = jest.fn(async ({ offset }: any) => ({
      data: offset ? [] : [{ id: "om1", content: `hook ${SECRET}`, response: "ok" }, { id: "om2", content: "clean" }],
    }));
    api.getOrgMessage = jest.fn(async () => ({ data: { orgAgentTask: [] } }));
    api.updateOrgMessage = jest.fn().mockResolvedValue({ data: {} });
    const s = await auditRemote(api, { redactor: redactor(), limit: 1, orgMessages: true, fix: true });
    expect(s.orgMessagesScanned).toBe(2);
    const om = s.chat.find((c) => c.kind === "org.content")!;
    expect(om.messageId).toBe("om1");
    expect(om.fixed).toBe(true);
    expect(api.updateOrgMessage).toHaveBeenCalledWith("om1", { content: "hook [REDACTED:vault://ai/OPENAI_API_KEY]" });
  });
});
