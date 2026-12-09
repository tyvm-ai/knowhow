import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ClaudeCodeAgent,
  buildClaudeEnv,
  buildClaudeMcpConfig,
} from "../../src/agents/external/ClaudeCodeAgent";
import {
  parseClaudeStreamLine,
  claudeUserLine,
  claudeInterruptLine,
  historyAsContext,
} from "../../src/agents/external/claudeStream";
import { createExternalAgent, listExternalRuntimes, registerExternalRuntime } from "../../src/agents/external";
import {
  selectBridgeTools,
  publicToolName,
  splitList,
} from "../../src/services/mcpServeSelection";

const FIXTURES = path.join(__dirname, "../fixtures/claude-code");
const probeLines = fs
  .readFileSync(path.join(FIXTURES, "probe.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean);

describe("claudeStream parsing", () => {
  it("maps a recorded Claude Code stream to normalized events", () => {
    const events = probeLines.flatMap((l) => parseClaudeStreamLine(l));
    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe("init");
    expect(kinds).toContain("tool_use");
    expect(kinds).toContain("tool_result");
    expect(kinds).toContain("text");
    expect(kinds[kinds.length - 1]).toBe("result");

    const init = events[0] as any;
    expect(init.sessionId).toBe("63c529cc-458d-4c2a-8857-5861de8e523b");
    expect(init.tools).toContain("Bash");

    const toolUse = events.find((e) => e.kind === "tool_use") as any;
    expect(toolUse.toolCall).toEqual({
      id: "toolu_01WehkqJAzDbh5cCVfyHdqwF",
      type: "function",
      function: {
        name: "Bash",
        arguments: JSON.stringify({ command: "echo ok", description: "Print ok" }),
      },
    });

    const toolResult = events.find((e) => e.kind === "tool_result") as any;
    expect(toolResult).toMatchObject({
      toolCallId: "toolu_01WehkqJAzDbh5cCVfyHdqwF",
      content: "ok",
      isError: false,
    });

    const result = events[events.length - 1] as any;
    expect(result.isError).toBe(false);
    expect(result.costUsd).toBeCloseTo(0.00253412);
  });

  it("ignores blank and non-JSON lines", () => {
    expect(parseClaudeStreamLine("")).toEqual([]);
    expect(parseClaudeStreamLine("not json")).toEqual([]);
  });

  it("flattens array tool_result content", () => {
    const [evt] = parseClaudeStreamLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              is_error: true,
              content: [{ type: "text", text: "a" }, { type: "text", text: "b" }],
            },
          ],
        },
      })
    ) as any[];
    expect(evt).toMatchObject({ kind: "tool_result", content: "a\nb", isError: true });
  });

  it("builds stdin lines", () => {
    expect(JSON.parse(claudeUserLine("hi"))).toEqual({
      type: "user",
      message: { role: "user", content: "hi" },
    });
    expect(JSON.parse(claudeInterruptLine("r1"))).toEqual({
      type: "control_request",
      request_id: "r1",
      request: { subtype: "interrupt" },
    });
    expect(
      historyAsContext([
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
      ])
    ).toContain("q");
  });
});

describe("ClaudeCodeAgent event mapping", () => {
  it("emits Knowhow agent events and builds a thread", () => {
    const agent = new ClaudeCodeAgent({ knowhowMcp: false });
    const seen: Record<string, any[]> = {};
    for (const key of ["agentSay", "toolCall", "toolUsed", "tokenUsage", "costUpdate"] as const) {
      seen[key] = [];
      agent.agentEvents.on(agent.eventTypes[key], (p: any) => seen[key].push(p));
    }

    for (const l of probeLines) {
      for (const evt of parseClaudeStreamLine(l)) agent.handleEvent(evt);
    }

    expect(agent.claudeSessionId).toBe("63c529cc-458d-4c2a-8857-5861de8e523b");
    expect(seen.toolCall).toHaveLength(1);
    expect(seen.toolCall[0].toolCall.function.name).toBe("Bash");
    expect(seen.toolUsed).toHaveLength(1);
    expect(seen.toolUsed[0].toolCall.id).toBe(seen.toolCall[0].toolCall.id);
    expect(seen.toolUsed[0].functionResp).toBe("ok");
    expect(seen.agentSay[0].message).toContain("ok");
    expect(seen.tokenUsage.length).toBeGreaterThan(0);
    expect(agent.getTotalCostUsd()).toBeCloseTo(0.00253412);

    const thread = agent.getThreads()[0];
    expect(thread.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
    expect(thread[0].tool_calls?.[0].id).toBe("toolu_01WehkqJAzDbh5cCVfyHdqwF");
    expect(thread[1].tool_call_id).toBe("toolu_01WehkqJAzDbh5cCVfyHdqwF");
  });

  it("builds claude CLI args", () => {
    const agent = new ClaudeCodeAgent({
      model: "haiku",
      instructions: "be brief",
      permissionMode: "acceptEdits",
      knowhowMcp: false,
      extraArgs: ["--foo"],
    });
    const args = agent.buildArgs();
    expect(args.slice(0, 6)).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    ]);
    expect(args).toEqual(expect.arrayContaining(["--permission-mode", "acceptEdits"]));
    expect(args).toEqual(expect.arrayContaining(["--model", "haiku"]));
    expect(args).toEqual(expect.arrayContaining(["--append-system-prompt", "be brief"]));
    expect(args).not.toContain("--mcp-config");
    expect(args[args.length - 1]).toBe("--foo");
  });
});

describe("ClaudeCodeAgent env + MCP bridge config", () => {
  it("strips API keys in subscription mode only", () => {
    const base = { ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", PATH: "/bin" };
    const sub = buildClaudeEnv("subscription", base);
    expect(sub.ANTHROPIC_API_KEY).toBeUndefined();
    expect(sub.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(sub.PATH).toBe("/bin");
    expect(buildClaudeEnv("api-key", base).ANTHROPIC_API_KEY).toBe("k");
  });

  it("points Claude Code at `knowhow mcp serve`", () => {
    const cmd = { command: "/usr/bin/node", args: ["/x/knowhow.js"] };
    const cfg = buildClaudeMcpConfig({}, cmd)!;
    expect(cfg.mcpServers.knowhow).toMatchObject({
      type: "stdio",
      command: "/usr/bin/node",
      args: ["/x/knowhow.js", "mcp", "serve", "--servers", "*"],
    });

    const filtered = buildClaudeMcpConfig(
      {
        knowhowMcp: { servers: ["browser"], tools: ["browser_*"], includeKnowhowTools: true },
        extraMcpServers: { other: { type: "http", url: "http://x" } },
      },
      cmd
    )!;
    expect(filtered.mcpServers.knowhow.args).toEqual([
      "/x/knowhow.js", "mcp", "serve", "--tools", "browser_*", "--servers", "browser", "--knowhow-tools",
    ]);
    expect(filtered.mcpServers.other.url).toBe("http://x");
    expect(buildClaudeMcpConfig({ knowhowMcp: false }, cmd)).toBeUndefined();
  });

  it("creates claude-code agents from knowhow.json agent entries", () => {
    expect(createExternalAgent({ name: "X", instructions: "" })).toBeUndefined();
    const a = createExternalAgent({
      name: "CC",
      instructions: "hi",
      runtime: "claude-code",
      model: "sonnet",
    })!;
    expect(a).toBeInstanceOf(ClaudeCodeAgent);
    expect(a.name).toBe("CC");
    expect(a.getModel()).toBe("sonnet");
  });

  it("resolves runtimes from the external-runtime registry", () => {
    expect(listExternalRuntimes()).toEqual(["claude-code"]);
    // ACP runtimes live in @tyvm/knowhow-module-acp: helpful error when not loaded
    expect(() => createExternalAgent({ name: "C", instructions: "", runtime: "codex" })).toThrow(
      /@tyvm\/knowhow-module-acp/
    );
    expect(() => createExternalAgent({ name: "C", instructions: "", runtime: "nope" })).toThrow(
      /Unknown agent runtime "nope".*Known: knowhow, claude-code/
    );
    const unregister = registerExternalRuntime("custom", (cfg) => new ClaudeCodeAgent({ ...cfg, name: "Custom" }));
    try {
      expect(createExternalAgent({ name: "Z", instructions: "", runtime: "custom" })!.name).toBe("Custom");
    } finally {
      unregister();
    }
    expect(listExternalRuntimes()).toEqual(["claude-code"]);
  });
});

describe("ClaudeCodeAgent.call with a fake claude binary", () => {
  const fake = path.join(FIXTURES, "fake-claude.js");

  it("runs a turn, then a queued follow-up turn, and resolves with the last result", async () => {
    const record = path.join(os.tmpdir(), `fake-claude-${process.pid}.json`);
    process.env.FAKE_CLAUDE_RECORD = record;
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "should-be-stripped";
    try {
      const agent = new ClaudeCodeAgent({ claudeBin: fake, knowhowMcp: false });
      agent.newTask("t1");
      const done = jest.fn();
      agent.agentEvents.on(agent.eventTypes.done, done);
      const toolCalls: any[] = [];
      agent.agentEvents.on(agent.eventTypes.toolCall, (p: any) => {
        toolCalls.push(p);
        // queue a follow-up while the first turn runs
        if (toolCalls.length === 1) {
          agent.addPendingUserMessage({ role: "user", content: "again" });
        }
      });

      const result = await agent.call("hello");
      expect(result).toMatch(/^turn 2:/);
      expect(done).toHaveBeenCalledTimes(1);
      expect(toolCalls).toHaveLength(2);
      expect(agent.getTotalCostUsd()).toBeCloseTo(0.002);
      const roles = agent.getThreads()[0].map((m) => m.role);
      expect(roles.filter((r) => r === "user")).toHaveLength(2);

      const rec = JSON.parse(fs.readFileSync(record, "utf8"));
      expect(rec.hasApiKey).toBe(false);
      expect(rec.argv).toContain("stream-json");
    } finally {
      delete process.env.FAKE_CLAUDE_RECORD;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  }, 20000);

  it("rejects with a helpful error when the binary is missing", async () => {
    const agent = new ClaudeCodeAgent({ claudeBin: "/nonexistent/claude", knowhowMcp: false });
    await expect(agent.call("hi")).rejects.toThrow(/Failed to start Claude Code/);
  });
});

describe("mcp serve tool selection", () => {
  const tool = (name: string) =>
    ({ type: "function", function: { name, description: "", parameters: { type: "object", properties: {} } } }) as any;
  const servers = [
    { prefix: "mcp_0_browser", name: "browser" },
    { prefix: "mcp_1_grafana-tempo", name: "grafana-tempo" },
  ];
  const tools = [
    tool("mcp_0_browser_browser_tabs"),
    tool("mcp_1_grafana-tempo_get-trace"),
    tool("readFile"),
    tool("finalAnswer"),
  ];

  it("names tools by server and hides Knowhow built-ins by default", () => {
    expect(publicToolName("mcp_0_browser_browser_tabs", servers)).toEqual({
      publicName: "browser_browser_tabs",
      server: "browser",
    });
    expect(selectBridgeTools(tools, servers).map((t) => t.publicName)).toEqual([
      "browser_browser_tabs",
      "grafana-tempo_get-trace",
    ]);
  });

  it("filters by server, glob, and includes built-ins on request", () => {
    expect(selectBridgeTools(tools, servers, { servers: ["browser"] }).map((t) => t.publicName)).toEqual([
      "browser_browser_tabs",
    ]);
    expect(selectBridgeTools(tools, servers, { tools: ["grafana*"] }).map((t) => t.publicName)).toEqual([
      "grafana-tempo_get-trace",
    ]);
    const all = selectBridgeTools(tools, servers, { includeKnowhowTools: true }).map((t) => t.publicName);
    expect(all).toContain("readFile");
    expect(all).not.toContain("finalAnswer");
    expect(splitList("a, b,,c")).toEqual(["a", "b", "c"]);
  });
});
