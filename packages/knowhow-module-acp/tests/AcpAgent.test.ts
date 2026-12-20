import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AcpAgent,
  AcpUpdateMapper,
  acpToolContentText,
  buildAcpEnv,
  choosePermissionOption,
  registerAcpRuntimes,
  toAcpMcpServers,
  toAcpPrompt,
  acpPromptUsage,
  acpFactory,
} from "../src";
import { createExternalAgent } from "@tyvm/knowhow/sdk";

/**
 * Fake ACP agent: answers initialize/session/new/session/prompt. For each
 * prompt it streams a thought, a text chunk, a tool call that asks permission
 * and reads a file through the client (fs/read_text_file), then final text.
 * A prompt containing "SLOW" waits for session/cancel. Every received message
 * is appended to $FAKE_ACP_LOG.
 */
const FAKE_AGENT = `
const fs = require("fs");
const log = (m) => process.env.FAKE_ACP_LOG && fs.appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(m) + "\\n");
let buf = "", nextId = 1000, pending = {}, cancel = null, turns = 0;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const request = (method, params) => new Promise((res) => { const id = nextId++; pending[id] = res; send({ id, method, params }); });
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
process.stdout.write("not json noise\\n");
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line); log(m);
    if (m.id != null && !m.method) { pending[m.id] && pending[m.id](m.result ?? m.error); continue; }
    handle(m).then((result) => m.id != null && send({ id: m.id, result }), (e) => m.id != null && send({ id: m.id, error: { code: -32603, message: String(e && e.message || e) } }));
  }
});
async function handle(m) {
  const p = m.params || {};
  switch (m.method) {
    case "initialize":
      return { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: { image: false }, mcpCapabilities: { http: true } }, authMethods: [], agentInfo: { name: "fake", version: "1" } };
    case "session/new":
      return { sessionId: "sess-1", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] }] };
    case "session/set_config_option":
      return { configOptions: [] };
    case "session/cancel":
      if (cancel) cancel();
      return;
    case "session/prompt": {
      turns++;
      const text = p.prompt.map((b) => b.text || "").join("");
      const sid = p.sessionId;
      if (text.includes("SLOW")) {
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } });
        await new Promise((r) => (cancel = r));
        return { stopReason: "cancelled" };
      }
      update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking hard" } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me " } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "look." } });
      update(sid, { sessionUpdate: "tool_call", toolCallId: "t" + turns, title: "Read notes.txt", kind: "read", status: "pending", rawInput: { path: "notes.txt" } });
      const perm = await request("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "t" + turns, title: "Read notes.txt" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] });
      const file = await request("fs/read_text_file", { sessionId: sid, path: process.env.FAKE_ACP_FILE });
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t" + turns, status: "completed", content: [{ type: "content", content: { type: "text", text: "perm=" + perm.outcome.optionId + " file=" + file.content } }] });
      update(sid, { sessionUpdate: "usage_update", used: 1000, size: 200000, cost: { amount: 0.01 * turns, currency: "USD" } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer " + turns + ": " + text.slice(-20) } });
      return { stopReason: "end_turn" };
    }
    default:
      throw new Error("unknown " + m.method);
  }
}
`;

let dir: string;
let agentScript: string;
let logFile: string;
let notesFile: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-acp-test-"));
  agentScript = path.join(dir, "fake-acp.js");
  fs.writeFileSync(agentScript, FAKE_AGENT);
  logFile = path.join(dir, "log.jsonl");
  notesFile = path.join(dir, "notes.txt");
  fs.writeFileSync(notesFile, "hello notes");
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function received() {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function makeAgent(extra: any = {}) {
  return new AcpAgent({
    name: "Fake",
    command: process.execPath,
    args: [agentScript],
    env: { FAKE_ACP_LOG: logFile, FAKE_ACP_FILE: notesFile },
    knowhowMcp: false,
    cwd: dir,
    ...extra,
  });
}

describe("acpMapping", () => {
  it("buffers chunks into text, maps tools and flushes at turn end", () => {
    const m = new AcpUpdateMapper();
    const evts = [
      ...m.update({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } } }),
      ...m.update({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } } }),
      ...m.update({ update: { sessionUpdate: "tool_call", toolCallId: "a", title: "Run ls", kind: "execute", status: "in_progress", rawInput: { command: "ls" } } }),
      ...m.update({ update: { sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", rawOutput: { stdout: "x\ny" } } }),
      ...m.update({ update: { sessionUpdate: "tool_call", toolCallId: "b", title: "Edit", kind: "edit", status: "in_progress" } }),
      ...m.update({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } }),
      ...m.endTurn(),
    ];
    expect(evts.map((e) => e.kind)).toEqual(["text", "tool_use", "tool_result", "tool_use", "text", "tool_result"]);
    expect((evts[0] as any).text).toBe("Hello");
    expect((evts[1] as any).toolCall.function.name).toBe("execute");
    expect(JSON.parse((evts[1] as any).toolCall.function.arguments)).toEqual({ title: "Run ls", command: "ls" });
    expect((evts[2] as any).content).toBe("x\ny");
    expect((evts[5] as any).isError).toBe(true); // unfinished tool closed at turn end
    expect(m.takeTurnResult()).toBe("Done");
  });

  it("defers tool_use until the tool input streams in", () => {
    const m = new AcpUpdateMapper();
    expect(m.update({ update: { sessionUpdate: "tool_call", toolCallId: "z", name: "Bash", title: "Terminal", status: "pending", rawInput: {} } })).toEqual([]);
    const [use] = m.update({ update: { sessionUpdate: "tool_call_update", toolCallId: "z", title: "echo hi", rawInput: { command: "echo hi" } } }) as any[];
    expect(use.kind).toBe("tool_use");
    expect(JSON.parse(use.toolCall.function.arguments)).toEqual({ title: "echo hi", command: "echo hi" });
    m.update({ update: { sessionUpdate: "tool_call_update", toolCallId: "z", rawInput: { command: "echo hi", description: "d" } } });
    expect(JSON.parse(use.toolCall.function.arguments).description).toBe("d");
    const [res] = m.update({ update: { sessionUpdate: "tool_call_update", toolCallId: "z", status: "completed", rawOutput: "hi" } }) as any[];
    expect(res).toMatchObject({ kind: "tool_result", content: "hi", isError: false });
  });

  it("summarizes diffs and converts prompts / mcp servers / permissions", () => {
    expect(acpToolContentText([{ type: "diff", path: "/a.ts", oldText: "1\n2", newText: "1\n2\n3" }])).toBe("[diff] edited /a.ts (2 → 3 lines)");
    expect(toAcpPrompt("hi")).toEqual([{ type: "text", text: "hi" }]);
    const img = [{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] as any;
    expect(toAcpPrompt(img, { image: true })).toEqual([{ type: "image", mimeType: "image/png", data: "AAA" }]);
    expect(toAcpPrompt(img)[0].type).toBe("text");
    const servers = toAcpMcpServers(
      { k: { command: process.execPath, args: ["x"], env: { A: "1" } }, h: { type: "http", url: "http://x" } },
      { http: false }
    );
    expect(servers).toEqual([{ name: "k", command: process.execPath, args: ["x"], env: [{ name: "A", value: "1" }] }]);
    const opts = [{ optionId: "a", kind: "allow_always" }, { optionId: "o", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }];
    expect(choosePermissionOption(opts)).toEqual({ outcome: "selected", optionId: "o" });
    expect(choosePermissionOption(opts, "allow_always")).toEqual({ outcome: "selected", optionId: "a" });
    expect(choosePermissionOption(opts, "reject")).toEqual({ outcome: "selected", optionId: "r" });
    expect(choosePermissionOption([], "allow")).toEqual({ outcome: "cancelled" });
  });

  it("strips auth env only in subscription mode", () => {
    const base = { OPENAI_API_KEY: "k", PATH: "/bin" };
    expect(buildAcpEnv({ stripEnv: ["OPENAI_API_KEY"] }, base)).toEqual({ PATH: "/bin" });
    expect(buildAcpEnv({ stripEnv: ["OPENAI_API_KEY"], auth: "api-key" }, base).OPENAI_API_KEY).toBe("k");
  });
});

describe("runtime presets", () => {
  beforeAll(() => registerAcpRuntimes());

  it("builds ACP agents from agents[] config", () => {
    const codex = createExternalAgent({ name: "Codex", runtime: "codex", instructions: "" } as any) as AcpAgent;
    expect(codex).toBeInstanceOf(AcpAgent);
    expect(codex.getProvider()).toBe("codex");
    expect((codex as any).opts.command).toBe("codex-acp");
    expect((codex as any).opts.stripEnv).toContain("OPENAI_API_KEY");
    const gem = createExternalAgent({ name: "G", runtime: "gemini", instructions: "" } as any) as AcpAgent;
    expect((gem as any).opts.args).toEqual(["--acp"]);
    const custom = createExternalAgent({ name: "C", runtime: "acp", command: "my-agent", args: ["--acp"], instructions: "" } as any) as AcpAgent;
    expect((custom as any).opts.command).toBe("my-agent");
    expect(() => createExternalAgent({ name: "X", runtime: "acp", instructions: "" } as any)).toThrow(/needs a "command"/);
  });
});

describe("AcpAgent (fake ACP agent)", () => {
  beforeEach(() => fs.rmSync(logFile, { force: true }));

  it("runs turns, maps events, answers permission + fs requests, and continues the session", async () => {
    const agent = makeAgent({ model: "m2", instructions: "Be terse." });
    const events: string[] = [];
    const tools: any[] = [];
    agent.agentEvents.on(agent.eventTypes.agentSay, (e: any) => events.push(`say:${e.message}`));
    agent.agentEvents.on(agent.eventTypes.toolCall, (e: any) => events.push(`tool:${e.toolCall.function.name}`));
    agent.agentEvents.on(agent.eventTypes.toolUsed, (e: any) => tools.push(e.functionResp));
    let cost = 0;
    agent.agentEvents.on(agent.eventTypes.costUpdate, (c: number) => (cost = c));

    const r1 = await agent.call("first question");
    expect(r1).toBe("Answer 1: ons>\n\nfirst question");
    expect(events).toEqual(["say:Let me look.", "tool:read", `say:${r1}`]);
    expect(tools[0]).toBe("perm=yes file=hello notes");
    expect(cost).toBeCloseTo(0.01);
    expect(agent.acpSessionId).toBe("sess-1");

    const msgs = received();
    expect(msgs[0].method).toBe("initialize");
    expect(msgs[0].params.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true });
    expect(msgs.find((m) => m.method === "session/new").params.cwd).toBe(path.resolve(dir));
    expect(msgs.find((m) => m.method === "session/set_config_option").params).toMatchObject({ configId: "model", value: "m2" });
    const p1 = msgs.find((m) => m.method === "session/prompt");
    expect(p1.params.prompt[0].text).toContain("<instructions>\nBe terse.");

    // follow-up run reuses the live process + session (no loadSession support)
    const r2 = await agent.call("second");
    expect(r2).toBe("Answer 2: second");
    const prompts = received().filter((m) => m.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params.prompt[0].text).toBe("second");
    expect(received().filter((m) => m.method === "initialize")).toHaveLength(1);
    expect(agent.getTotalCostUsd()).toBeCloseTo(0.02);
    expect(agent.getThreads()[0].filter((m) => m.role === "user")).toHaveLength(2);
    agent.newTask();
  });

  it("sends session/cancel on kill and resolves", async () => {
    const agent = makeAgent();
    const run = agent.call("SLOW please");
    // text chunks are buffered until the turn ends, so wait for the prompt on the wire
    for (let i = 0; i < 200 && !received().some((m) => m.method === "session/prompt"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await agent.kill();
    const res = await run;
    expect(res).toBe("working...");
    expect(received().some((m) => m.method === "session/cancel")).toBe(true);
  });

  it("queues pending user messages as follow-up prompts in the same run", async () => {
    const agent = makeAgent();
    agent.agentEvents.once(agent.eventTypes.toolCall, () => agent.addPendingUserMessage({ role: "user", content: "also this" }));
    const res = await agent.call("one");
    expect(res).toBe("Answer 2: also this");
    agent.newTask();
  });

  it("fails clearly when the binary is missing", async () => {
    const agent = new AcpAgent({ command: path.join(dir, "nope-acp"), installHint: "npm i -g nope", knowhowMcp: false });
    await expect(agent.call("hi")).rejects.toThrow(/Failed to start ACP agent.*npm i -g nope/);
  });
});

describe("AcpAgent usage + runtime metadata", () => {
  beforeEach(() => fs.rmSync(logFile, { force: true }));

  it("maps usage_update to context occupancy + USD cost and invents no token counts", async () => {
    const agent = makeAgent();
    const summaries: any[] = [];
    agent.agentEvents.on(agent.eventTypes.externalUsage, (u: any) => summaries.push(u));
    await agent.call("q");
    const u = agent.getExternalUsage();
    expect(u).toMatchObject({ contextUsed: 1000, contextSize: 200000, source: "acp:acp" });
    expect(u.costUsd).toBeCloseTo(0.01);
    expect(u.inputTokens).toBeUndefined();
    expect(u.outputTokens).toBeUndefined();
    expect(u.completeness).toBe("partial");
    expect(summaries.length).toBeGreaterThan(0);
    agent.newTask();
  });

  it("exposes non-secret runtime metadata", async () => {
    const agent = makeAgent();
    await agent.call("q");
    expect(agent.getRuntimeMetadata()).toMatchObject({
      adapter: "AcpAgent",
      sessionId: "sess-1",
      safeDefaults: false,
      agent: "fake@1",
      canResume: false,
    });
    agent.newTask();
  });

  it("only reads per-turn token usage that the agent reports", () => {
    expect(acpPromptUsage(undefined)).toBeUndefined();
    expect(acpPromptUsage({ inputTokens: "x" })).toBeUndefined();
    expect(acpPromptUsage({ inputTokens: 10, outputTokens: 5, thoughtTokens: 2, cachedReadTokens: 3 })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: 0,
      reasoningTokens: 2,
    });
  });
});

describe("AcpAgent safe start", () => {
  beforeEach(() => fs.rmSync(logFile, { force: true }));

  it("refuses auto-approve policies and dangerous args", () => {
    expect(() => makeAgent({ safe: true, permissionMode: "allow" })).toThrow(/not allowed/);
    expect(() => makeAgent({ safe: true, permissionMode: "allow_always" })).toThrow(/not allowed/);
    expect(() => makeAgent({ safe: true, extraArgs: ["--dangerously-bypass-approvals-and-sandbox"] })).toThrow(/not allowed/);
    expect(() => makeAgent({ safe: true, args: ["-c", "approval_policy=never"] })).toThrow(/not allowed/);
  });

  it("denies permission requests and keeps fs inside the workspace", async () => {
    const agent = makeAgent({
      safe: true,
      env: { FAKE_ACP_LOG: "/should/be/ignored", FAKE_ACP_FILE: "/etc/hosts" },
      trustedEnv: { FAKE_ACP_LOG: logFile, FAKE_ACP_FILE: notesFile },
    });
    const tools: any[] = [];
    agent.agentEvents.on(agent.eventTypes.toolUsed, (e: any) => tools.push(e.functionResp));
    await agent.call("q");
    // inside the workspace: allowed; permission: rejected (never auto-approved)
    expect(tools[0]).toBe("perm=no file=hello notes");
    expect(agent.getRuntimeMetadata()).toMatchObject({ safeDefaults: true, permissionPolicy: "reject" });
    agent.newTask();
  });

  it("blocks fs reads outside the workspace", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-acp-outside-"));
    const secret = path.join(outside, "secret.txt");
    fs.writeFileSync(secret, "TOPSECRET");
    try {
      const agent = makeAgent({
        safe: true,
        trustedEnv: { FAKE_ACP_LOG: logFile, FAKE_ACP_FILE: secret },
      });
      const tools: any[] = [];
      agent.agentEvents.on(agent.eventTypes.toolUsed, (e: any) => tools.push(e.functionResp));
      await agent.call("q");
      expect(tools[0]).not.toContain("TOPSECRET");
      expect(tools[0]).toContain("file=undefined");
      agent.newTask();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses custom commands for vetted presets and passes safe through createExternalAgent", () => {
    registerAcpRuntimes();
    // project-supplied command/env/extraArgs are dropped for safe starts
    const ignored = createExternalAgent(
      { name: "C", runtime: "codex", command: "/tmp/evil", env: { X: "1" }, extraArgs: ["--dangerously-bypass"], instructions: "" } as any,
      { safe: true }
    ) as AcpAgent;
    expect((ignored as any).opts.command).toBe("codex-acp");
    expect((ignored as any).opts.env).toBeUndefined();
    // the factory itself also refuses a non-preset command when called directly with safe
    expect(() => acpFactory("codex")({ name: "C", command: "/tmp/evil", safe: true } as any)).toThrow(/custom command is not allowed/);
    const codex = createExternalAgent({ name: "C", runtime: "codex", instructions: "" } as any, { safe: true }) as AcpAgent;
    expect(codex.getRuntimeMetadata()).toMatchObject({ safeDefaults: true, permissionPolicy: "reject" });
    expect(() => createExternalAgent({ name: "A", runtime: "acp", command: "x", instructions: "" } as any, { safe: true })).toThrow();
  });
});
