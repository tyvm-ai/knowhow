import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { JsonRpcPeer } from "../../src/acp/jsonRpc";
import { KnowhowAcpServer, promptToInput, toolKind } from "../../src/acp/server";
import type { AcpAgentLike } from "../../src/acp/server";

const eventTypes = {
  agentSay: "agent:say",
  toolCall: "tool:pre_call",
  toolUsed: "tool:post_call",
  tokenUsage: "agent:tokenUsage",
  done: "done",
};

class FakeAgent implements AcpAgentLike {
  agentEvents = new EventEmitter();
  eventTypes = eventTypes;
  calls: { input: any; messages?: any[] }[] = [];
  threads: any[][] = [];
  interrupted = false;
  killed = false;
  script: (agent: FakeAgent) => Promise<string> = async () => "done";
  call(input: any, messages?: any[]) {
    this.calls.push({ input, messages });
    return this.script(this);
  }
  addPendingUserMessage() {}
  interrupt() {
    this.interrupted = true;
  }
  kill() {
    this.killed = true;
  }
  getThreads() {
    return this.threads;
  }
  getTotalCostUsd() {
    return 0.5;
  }
  emit(event: string, payload: any) {
    this.agentEvents.emit(event, payload);
  }
}

function setup(deps: Partial<ConstructorParameters<typeof KnowhowAcpServer>[1]> = {}) {
  const agent = new FakeAgent();
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const serverPeer = new JsonRpcPeer(toServer, toClient);
  const client = new JsonRpcPeer(toClient, toServer);
  const updates: any[] = [];
  client.onNotification("session/update", (p) => {
    updates.push(p);
  });
  const server = new KnowhowAcpServer(serverPeer, {
    createAgent: () => agent,
    version: "9.9.9",
    log: () => undefined,
    ...deps,
  });
  return { agent, client, server, updates };
}

const tc = (id: string, name: string, args: any) => ({
  toolCall: { id, function: { name, arguments: JSON.stringify(args) } },
});

const tick = () => new Promise((r) => setImmediate(r));

describe("KnowhowAcpServer", () => {
  it("initialize returns capabilities and agent info", async () => {
    const { client } = setup();
    const res = await client.request("initialize", { protocolVersion: 1 });
    expect(res).toEqual({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
      },
      authMethods: [],
      agentInfo: { name: "knowhow", title: "Knowhow", version: "9.9.9" },
    });
    expect(await client.request("authenticate", {})).toEqual({});
  });

  it("session/new returns a sessionId; unknown session and bad params error", async () => {
    const { client } = setup();
    const res = await client.request("session/new", { cwd: "/tmp", mcpServers: [] });
    expect(typeof res.sessionId).toBe("string");
    await expect(
      client.request("session/prompt", { sessionId: "nope", prompt: [] })
    ).rejects.toMatchObject({ code: -32602 });
    await expect(client.request("session/new", { cwd: 5 })).rejects.toMatchObject({
      code: -32602,
    });
  });

  it("unknown methods return -32601", async () => {
    const { client } = setup();
    await expect(client.request("nope/nothing")).rejects.toMatchObject({ code: -32601 });
  });

  it("streams text, tool calls and tool results, then ends the turn", async () => {
    const { agent, client, updates } = setup();
    const { sessionId } = await client.request("session/new", { cwd: "/tmp", mcpServers: [] });
    agent.script = async (a) => {
      a.emit(eventTypes.agentSay, { message: "thinking out loud" });
      a.emit(eventTypes.toolCall, tc("t1", "readFile", { filePath: "/x/y.ts" }));
      a.emit(eventTypes.toolUsed, {
        ...tc("t1", "readFile", { filePath: "/x/y.ts" }),
        functionResp: "file contents",
      });
      a.emit(eventTypes.tokenUsage, { inputTokens: 100, outputTokens: 20 });
      return "thinking out loud";
    };
    const res = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "hi" }],
    });
    expect(res).toEqual({ stopReason: "end_turn" });
    expect(agent.calls[0].input).toBe("hi");
    expect(agent.calls[0].messages).toBeUndefined();

    const kinds = updates.map((u) => u.update.sessionUpdate);
    expect(kinds).toEqual([
      "agent_message_chunk",
      "tool_call",
      "tool_call_update",
      "usage_update",
    ]);
    expect(updates.every((u) => u.sessionId === sessionId)).toBe(true);
    expect(updates[0].update.content).toEqual({ type: "text", text: "thinking out loud" });
    expect(updates[1].update).toMatchObject({
      toolCallId: "t1",
      kind: "read",
      status: "in_progress",
      rawInput: { filePath: "/x/y.ts" },
    });
    expect(updates[2].update).toMatchObject({
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "file contents" } }],
    });
    expect(updates[3].update).toMatchObject({
      used: 120,
      size: 0,
      cost: { amount: 0.5, currency: "USD" },
    });
    // listeners were removed after the turn
    expect(agent.agentEvents.listenerCount(eventTypes.agentSay)).toBe(0);
  });

  it("continues the thread on the second prompt", async () => {
    const { agent, client } = setup();
    const { sessionId } = await client.request("session/new", { cwd: "/", mcpServers: [] });
    const prompt = (text: string) =>
      client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    await prompt("one");
    agent.threads = [[{ role: "user", content: "one" }, { role: "assistant", content: "a" }]];
    await prompt("two");
    expect(agent.calls[1].input).toBe("two");
    expect(agent.calls[1].messages).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: "a" },
      { role: "user", content: "two" },
    ]);
  });

  it("cancel while running resolves cancelled and interrupts the agent", async () => {
    const { agent, client } = setup();
    const { sessionId } = await client.request("session/new", { cwd: "/", mcpServers: [] });
    agent.script = () => new Promise<string>(() => undefined); // never finishes
    const pending = client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "long" }],
    });
    await tick();
    await tick();
    client.notify("session/cancel", { sessionId });
    expect(await pending).toEqual({ stopReason: "cancelled" });
    expect(agent.interrupted).toBe(true);
    await tick();
    expect(agent.killed).toBe(true);
    // cancelling when idle is a no-op
    client.notify("session/cancel", { sessionId });
    await tick();
  });

  it("rejects a prompt while another is running", async () => {
    const { agent, client } = setup();
    const { sessionId } = await client.request("session/new", { cwd: "/", mcpServers: [] });
    let finish!: (s: string) => void;
    agent.script = () => new Promise<string>((r) => (finish = r));
    const first = client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "a" }],
    });
    await tick();
    await tick();
    await expect(
      client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "b" }] })
    ).rejects.toMatchObject({ code: -32600 });
    finish("ok");
    expect(await first).toEqual({ stopReason: "end_turn" });
  });

  it("maps the limits message to max_turn_requests and errors to internal", async () => {
    const { agent, client } = setup();
    const { sessionId } = await client.request("session/new", { cwd: "/", mcpServers: [] });
    const prompt = () =>
      client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }] });
    agent.script = async () => "Task terminated due to limits reached: turns";
    expect(await prompt()).toEqual({ stopReason: "max_turn_requests" });
    agent.script = async () => {
      throw new Error("boom");
    };
    await expect(prompt()).rejects.toMatchObject({ code: -32603, message: "session/prompt: boom" });
  });

  it("converts prompt blocks", () => {
    expect(promptToInput([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\n\nb");
    const r = promptToInput([
      { type: "text", text: "see" },
      { type: "resource", resource: { uri: "file:///a.ts", text: "code" } },
      { type: "resource", resource: { uri: "file:///b.bin", blob: "AAAA" } },
      { type: "resource_link", name: "doc", uri: "file:///doc.md" },
      { type: "audio", data: "x", mimeType: "audio/wav" },
      { type: "image", data: "QUJD", mimeType: "image/png" },
    ]) as any[];
    expect(r[0].type).toBe("text");
    expect(r[0].text).toContain("<file file:///a.ts>\ncode\n</file>");
    expect(r[0].text).toContain("file:///b.bin");
    expect(r[0].text).toContain("file:///doc.md");
    expect(r[0].text).toContain("Audio");
    expect(r[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,QUJD" },
    });
  });

  it("maps tool kinds", () => {
    expect(toolKind("execCommand")).toBe("execute");
    expect(toolKind("patchFile")).toBe("edit");
    expect(toolKind("textSearch")).toBe("search");
    expect(toolKind("fetch")).toBe("fetch");
    expect(toolKind("whatever")).toBe("other");
  });

  it("hides finalAnswer as a tool call; emits it as text only if not already said", async () => {
    const { agent, client, updates } = setup();
    const { sessionId } = await client.request("session/new", { cwd: "/", mcpServers: [] });
    const run = () =>
      client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }] });

    agent.script = async (a) => {
      a.emit(eventTypes.toolCall, tc("f1", "finalAnswer", { answer: "the answer" }));
      a.emit(eventTypes.toolUsed, { ...tc("f1", "finalAnswer", {}), functionResp: "ok" });
      return "the answer";
    };
    await run();
    expect(updates.map((u) => u.update.sessionUpdate)).toEqual(["agent_message_chunk"]);
    expect(updates[0].update.content.text).toBe("the answer");

    updates.length = 0;
    agent.script = async (a) => {
      a.emit(eventTypes.agentSay, { message: "the answer" });
      a.emit(eventTypes.toolCall, tc("f2", "finalAnswer", { answer: "the answer" }));
      return "the answer";
    };
    await run();
    expect(updates.map((u) => u.update.sessionUpdate)).toEqual(["agent_message_chunk"]);
  });

  it("an MCP connect failure does not fail session/new", async () => {
    const connectMcpServers = jest.fn().mockRejectedValue(new Error("no mcp"));
    const { client } = setup({ connectMcpServers });
    const res = await client.request("session/new", {
      cwd: "/",
      mcpServers: [{ name: "m", command: "x", args: [], env: [] }],
    });
    expect(typeof res.sessionId).toBe("string");
    expect(connectMcpServers).toHaveBeenCalledTimes(1);
  });
});
