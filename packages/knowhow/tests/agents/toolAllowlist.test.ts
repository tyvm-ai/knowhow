/**
 * Role-specific runtime tool allowlists: advertised surface (incl. lazy
 * catalog / deferred), dispatch (direct, hidden, minimal callTool meta-tool,
 * parallel sub-calls) and the isolation boundary for independent roles.
 */
import { BaseAgent } from "../../src/agents/base/base";
import { LazyToolsService } from "../../src/services/LazyToolsService";
import { MinimalToolsService } from "../../src/services/MinimalToolsService";
import { ToolsService } from "../../src/services/Tools";
import { EventService } from "../../src/services/EventService";
import {
  AGENT_CONTROL_TOOLS,
  isToolNameAllowed,
  normalizeToolAllowlist,
  runDetachedFromToolAllowlist,
  runWithToolAllowlist,
  getActiveToolAllowlists,
} from "../../src/services/toolAllowlist";
import { BaseInteractiveAgentHandle } from "../../src/services/InteractiveAgentRuntime";
import { Message, Tool } from "../../src/clients/types";

const tool = (name: string): Tool => ({
  type: "function",
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});
const call = (name: string, args: any = {}, id = "c1") => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});

class TestAgent extends BaseAgent {
  name = "TestAgent";
  description = "test";
  async getInitialMessages(): Promise<any[]> {
    return [];
  }
  request(messages: Message[]) {
    return this.prepareToolRequest({ messages } as any);
  }
  dispatch(tc: any) {
    return this.processToolMessages(tc);
  }
}

function setup(tools: any = new LazyToolsService()) {
  const ran: string[] = [];
  const names = ["readFile", "writeFile", "execCommand", "finalAnswer", "waitForInput"];
  tools.addTools(names.map(tool));
  tools.addFunctions(
    Object.fromEntries(names.map((n) => [n, () => (ran.push(n), `ran ${n}`)]))
  );
  const events: any = { setListener: () => {}, emit: () => {}, on: () => {} };
  const agent = new TestAgent({ Tools: tools, Events: events } as any);
  agent.setModel("m");
  agent.setClient({} as any);
  jest.spyOn(agent, "getModelInfo").mockReturnValue({ info: { toolAdditions: false } } as any);
  return { agent, tools, ran };
}

const toolNames = (ts: Tool[]) => ts.map((t) => t.function.name);

describe("toolAllowlist helpers", () => {
  it("matches exact names and globs; [] denies all; undefined allows all", () => {
    expect(isToolNameAllowed(undefined, "x")).toBe(true);
    expect(isToolNameAllowed([], "finalAnswer")).toBe(false);
    expect(isToolNameAllowed(["computerUse*"], "computerUseClick")).toBe(true);
    expect(isToolNameAllowed(["computerUse*"], "execCommand")).toBe(false);
    expect(isToolNameAllowed(["readFile"], "readFileX")).toBe(false);
  });

  it("rejects negation/comment globs and never lets them widen", () => {
    expect(() => normalizeToolAllowlist(["!execCommand"])).toThrow(/negation/);
    expect(() => normalizeToolAllowlist(["#x"])).toThrow();
    expect(() => runWithToolAllowlist(["!execCommand"], () => 1)).toThrow();
    // even an unvalidated list can't use negation to allow everything else
    expect(isToolNameAllowed(["!execCommand"], "readFile")).toBe(false);
    expect(isToolNameAllowed(["{readFile,writeFile}"], "writeFile")).toBe(true);
  });

  it("validates entries", () => {
    expect(() => normalizeToolAllowlist(["", "a"])).toThrow();
    expect(normalizeToolAllowlist(["a", "a"])).toEqual(["a"]);
    expect(normalizeToolAllowlist(undefined)).toBeUndefined();
  });

  it("nested contexts only narrow; detached boundary clears inherited layers", () => {
    runWithToolAllowlist(["a", "b"], () => {
      runWithToolAllowlist(["b", "c"], () => {
        expect(getActiveToolAllowlists()).toHaveLength(2);
      });
      runDetachedFromToolAllowlist(() => {
        expect(getActiveToolAllowlists()).toBeUndefined();
        // an independent role then applies only its own allowlist
        runWithToolAllowlist(["z"], () => expect(getActiveToolAllowlists()).toEqual([["z"]]));
      });
      expect(getActiveToolAllowlists()).toEqual([["a", "b"]]);
    });
  });
});

describe("BaseAgent allowlist: advertising", () => {
  it("filters enabled tools; no implicit control-tool exemptions", () => {
    const { agent, tools } = setup();
    tools.enableTools(["*"]);
    agent.setToolAllowlist(["readFile"]);
    expect(toolNames(agent.getEnabledTools())).toEqual(["readFile"]);
    expect(toolNames(agent.request([]).tools!)).toEqual(["readFile"]);
    agent.setToolAllowlist([...AGENT_CONTROL_TOOLS, "read*"]);
    expect(toolNames(agent.getEnabledTools()).sort()).toEqual(
      ["finalAnswer", "readFile", "waitForInput"].sort()
    );
  });

  it("enableTools cannot widen beyond the allowlist (lazy/hidden)", () => {
    const { agent, tools } = setup();
    agent.setToolAllowlist(["readFile"]);
    tools.enableTools(["execCommand", "writeFile", "readFile"]);
    expect(toolNames(agent.getEnabledTools())).toEqual(["readFile"]);
    expect(agent.isToolEnabled("execCommand")).toBe(false);
  });

  it("filters the deferred catalog for tool-addition models", () => {
    const { agent } = setup();
    (agent.getModelInfo as jest.Mock).mockReturnValue({ info: { toolAdditions: true } });
    agent.setToolAllowlist(["readFile"]);
    expect(toolNames(agent.getCatalogTools())).toEqual(["readFile"]);
    const sent = toolNames(agent.request([{ role: "user", content: "x" }]).tools!);
    expect(sent).toEqual(["readFile"]);
  });

  it("unrestricted when unset", () => {
    const { agent, tools } = setup();
    tools.enableTools(["*"]);
    expect(agent.getEnabledTools().length).toBeGreaterThan(3);
    agent.setToolAllowlist(["readFile"]);
    agent.setToolAllowlist(undefined);
    expect(agent.getToolAllowlist()).toBeUndefined();
  });
});

describe("BaseAgent allowlist: dispatch", () => {
  it("runs allowed tools and denies hidden/forbidden ones before execution", async () => {
    const { agent, tools, ran } = setup();
    tools.enableTools(["readFile"]);
    agent.setToolAllowlist(["readFile"]);

    const ok = await agent.dispatch(call("readFile"));
    expect(ok[0].content).toContain("ran readFile");

    // forbidden AND registered-but-hidden: model hallucinates the name
    const denied = await agent.dispatch(call("execCommand", {}, "c2"));
    expect(denied[0].content).toMatch(/not in this session's tool allowlist/);
    expect(ran).toEqual(["readFile"]);
  });

  it("denies even after the tool is enabled/pinned in the service", async () => {
    const { agent, tools, ran } = setup();
    tools.enableTools(["*"]);
    agent.setToolAllowlist(["readFile"]);
    const denied = await agent.dispatch(call("writeFile"));
    expect(denied[0].content).toMatch(/allowlist/);
    expect(ran).toEqual([]);
  });

  it("[] denies everything including finalAnswer", async () => {
    const { agent, tools, ran } = setup();
    tools.enableTools(["*"]);
    agent.setToolAllowlist([]);
    const r = await agent.dispatch(call("finalAnswer", { answer: "x" }));
    expect(r[0].content).toMatch(/allowlist/);
    expect(ran).toEqual([]);
  });

  it("ToolsService guard blocks nested dispatch inside an allowlist context", async () => {
    const { tools, ran } = setup();
    tools.enableTools(["*"]);
    await runWithToolAllowlist(["readFile"], async () => {
      const bad = await tools.callTool(call("execCommand"), ["execCommand"]);
      expect(bad.toolMessages[0].content).toMatch(/allowlist/);
      expect(() => tools.getFunction("execCommand")()).toThrow(/allowlist/);
      const good = await tools.callTool(call("readFile"), ["readFile"]);
      expect(good.functionResp).toContain("ran readFile");
    });
    expect(ran).toEqual(["readFile"]);
  });

  it("restricts MinimalToolsService hidden dispatch and the callTool meta-tool", async () => {
    const { agent, ran } = setup(new MinimalToolsService());
    agent.setToolAllowlist(["callTool", "inspectTools", "readFile"]);

    // direct call of a hidden tool by name
    const direct = await agent.dispatch(call("execCommand"));
    expect(direct[0].content).toMatch(/allowlist/);

    // via the meta-tool: not resolvable, nothing runs
    const viaMeta = await agent.dispatch(call("callTool", { name: "execCommand", args: {} }, "c2"));
    expect(viaMeta[0].content).toMatch(/not found/);
    // glob/suffix resolution can't reach a forbidden tool either
    const viaGlob = await agent.dispatch(call("callTool", { name: "exec*", args: {} }, "c3"));
    expect(viaGlob[0].content).toMatch(/not found/);

    const allowedMeta = await agent.dispatch(call("callTool", { name: "readFile", args: {} }, "c4"));
    expect(allowedMeta[0].content).toContain("ran readFile");

    const inspected = await agent.dispatch(call("inspectTools", { patterns: ["*"] }, "c5"));
    const text = String(inspected[0].content);
    expect(text).toContain("readFile");
    expect(text).not.toContain("execCommand");
    expect(ran).toEqual(["readFile"]);
  });

  it("filters listAvailableTools output", async () => {
    const { tools } = setup();
    const out = await runWithToolAllowlist(["readFile", "listAvailableTools"], async () =>
      (tools as LazyToolsService).listAvailableTools()
    );
    expect([...out.enabled, ...out.disabled].sort()).toEqual(["listAvailableTools", "readFile"]);
  });
});

describe("independent interactive roles", () => {
  class Conv extends BaseAgent {
    name = "Conv";
    description = "test";
    async getInitialMessages(text: string) {
      return [{ role: "user" as const, content: text }];
    }
    async selectHealthyModel() {}
  }
  const finalResp = {
    usd_cost: 0,
    choices: [
      {
        message: {
          role: "assistant",
          content: "",
          tool_calls: [call("finalAnswer", { answer: "ok" })],
        },
      },
    ],
  };
  function conv(seen: any) {
    const tools = new ToolsService();
    tools.defineTools([tool("finalAnswer")], { finalAnswer: (a: any) => a?.answer ?? "ok" });
    const agent = new Conv({ Tools: tools, Events: new EventService() } as any);
    agent.setModel("test");
    jest.spyOn(agent, "getModelInfo").mockReturnValue({ info: {} } as any);
    jest.spyOn(agent as any, "createAgentCompletion").mockImplementation(async () => {
      seen.layers = getActiveToolAllowlists();
      return finalResp;
    });
    return agent;
  }
  const input = { id: "1", timestamp: 1, kind: "user" as const, content: "go" };

  it("applies toolAllowlist and inherits the caller's allowlist by default (fail closed)", async () => {
    const seen: any = {};
    const agent = conv(seen);
    await runWithToolAllowlist(["operatorOnly", "finalAnswer"], async () => {
      const h = new BaseInteractiveAgentHandle(agent, {
        initialInput: input,
        toolAllowlist: ["finalAnswer"],
      });
      await h.done;
    });
    expect(agent.getToolAllowlist()).toEqual(["finalAnswer"]);
    expect(seen.layers).toEqual([["operatorOnly", "finalAnswer"]]);
  });

  it("inheritToolAllowlist:false detaches a trusted independent role", async () => {
    const seen: any = {};
    const agent = conv(seen);
    await runWithToolAllowlist(["operatorOnly"], async () => {
      const h = new BaseInteractiveAgentHandle(agent, {
        initialInput: input,
        toolAllowlist: ["finalAnswer"],
        inheritToolAllowlist: false,
      });
      await h.done;
    });
    expect(seen.layers).toBeUndefined();
  });

  it("throws when a toolAllowlist is supplied to an agent that cannot enforce it", () => {
    const agent: any = {
      setInteractiveInput: () => {},
      agentEvents: undefined,
    };
    expect(
      () =>
        new BaseInteractiveAgentHandle(agent, {
          initialInput: input,
          toolAllowlist: ["x"],
        })
    ).toThrow(/cannot enforce/);
  });
});


it('limits lazy glob enablement and checks every parallel recipient', () => {
  const { tools } = setup();
  runWithToolAllowlist(['readFile', 'multi_tool_use.parallel'], () => {
    tools.enableTools(['*']);
    expect(toolNames(tools.getTools())).not.toContain('execCommand');
    expect(toolNames(tools.getTools())).toContain('readFile');
    const recipients = ['readFile', 'execCommand'].map(name => ({ recipient_name: `functions.${name}`, parameters: {} }));
    expect(() => tools.checkToolPolicy('multi_tool_use.parallel', [recipients])).toThrow(/execCommand/);
  });
});
