import { ToolsService } from "../../../src/services/Tools";
import { compileToolRules, ToolRuleEvaluator } from "../../../src/services/toolRules";

const tool = (name: string) => ({
  type: "function" as const,
  function: {
    name,
    description: "",
    parameters: { type: "object", properties: { x: { type: "string" } } },
  },
});
const call = (name: string, args: any) => ({
  id: "c",
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});
const eq: ToolRuleEvaluator = (expr) => {
  const [k, v] = expr.split("=");
  return ({ args }) => (args as any)?.[k] === v;
};
const rule = (r: any) => ({ tool: "*", phase: "before", action: "validate", evaluator: "eq", ...r });
const rulesFor = (svc: ToolsService, rules: any[]) =>
  compileToolRules({ version: 1, rules }, svc.getToolRuleEvaluators());

function make(order: string[] = []) {
  const svc = new ToolsService();
  svc.registerToolRuleEvaluator("eq", eq);
  svc.defineTools([tool("echo")], {
    echo: (a: any) => {
      order.push("fn");
      return { v: a.x };
    },
  });
  return svc;
}

describe("Tools rules integration", () => {
  it("denies before invocation on callTool and getFunction paths, generic error", async () => {
    const order: string[] = [];
    const svc = make(order);
    svc.registerToolRules("r", rulesFor(svc, [rule({ expression: "x=ok" })]));
    const bad = await svc.callTool(call("echo", { x: "no" }));
    expect(JSON.stringify(bad)).toContain("Tool policy denied call before execution");
    expect(order).toEqual([]);
    await expect(svc.getFunction("echo")({ x: "no" })).rejects.toThrow(
      "Tool policy denied call before execution"
    );
    await expect(svc.getFunction("echo")({ x: "ok" })).resolves.toEqual({ v: "ok" });
  });

  it("runs after policy checks and outside wrappers", async () => {
    const order: string[] = [];
    const svc = make(order);
    const compiled = rulesFor(svc, [rule({ expression: "x=ok" })]);
    svc.registerWrapper("echo", (inner: any, args: any[]) => {
      order.push("wrapper");
      return inner(...args);
    });
    svc.registerToolRules("r", compiled);
    await expect(svc.getFunction("echo")({ x: "no" })).rejects.toThrow();
    expect(order).toEqual([]);
    const spy = jest.spyOn(compiled, "run");
    svc.registerPolicy(() => ({ allowed: false, reason: "nope" }), { id: "p" });
    expect(() => svc.getFunction("echo")({ x: "ok" })).toThrow(/nope/);
    expect(spy).not.toHaveBeenCalled();
    svc.removePolicy("p");
    await svc.getFunction("echo")({ x: "ok" });
    expect(order).toEqual(["wrapper", "fn"]);
  });

  it("applies to overrides without a base function", async () => {
    const svc = new ToolsService();
    svc.registerToolRuleEvaluator("eq", eq);
    svc.registerOverride("ghost", () => "overridden");
    svc.registerToolRules("r", rulesFor(svc, [rule({ expression: "x=ok" })]));
    await expect((svc.getFunction("ghost") as any)({ x: "no" })).rejects.toThrow("denied");
  });

  it("filters results (real CEL) and removal re-applies functions", async () => {
    const svc = new ToolsService();
    svc.defineTools([tool("list")], { list: () => ({ items: [1, 2, 3] }) });
    svc.registerToolRules(
      "f",
      compileToolRules({
        version: 1,
        rules: [{ tool: "list", phase: "after", action: "filter", path: ["items"], expression: "item > 1" }],
      })
    );
    await expect(svc.getFunction("list")()).resolves.toEqual({ items: [2, 3] });
    svc.removeToolRules("f");
    expect(svc.getFunction("list")()).toEqual({ items: [1, 2, 3] });
  });

  it("passes only serializable context and named args", async () => {
    const svc = new ToolsService();
    const seen: any[] = [];
    svc.registerToolRuleEvaluator("spy", () => (input) => {
      seen.push(input);
      return true;
    });
    svc.defineTools([tool("echo")], { echo: () => "ok" });
    svc.registerToolRules(
      "r",
      rulesFor(svc, [rule({ evaluator: "spy", expression: "x" })])
    );
    await svc.callTool(call("echo", { x: "1" }), undefined, {
      caller: { self: {} },
      taskId: "t1",
      parentTaskId: "t0",
    });
    expect(seen[0].context).toEqual({ taskId: "t1", parentTaskId: "t0" });
    expect(seen[0].args).toEqual({ x: "1" });
  });

  it("uses runMcp for mcp_ tools and registered MCP names", async () => {
    const svc = new ToolsService();
    const mcp = jest.fn(async (_t, _a, inv) => inv());
    const plain = jest.fn(async (_t, _a, inv) => inv());
    svc.defineTools([tool("mcp_0_a"), tool("other"), tool("named")], {
      mcp_0_a: () => ({ content: [] }),
      other: () => 1,
      named: () => ({ content: [] }),
    });
    svc.registerMcpToolNames(["named"]);
    svc.registerToolRules("fake", { applies: () => true, run: plain, runMcp: mcp } as any);
    await svc.getFunction("mcp_0_a")({});
    await svc.getFunction("named")({});
    await svc.getFunction("other")({});
    expect(mcp).toHaveBeenCalledTimes(2);
    expect(plain).toHaveBeenCalledTimes(1);
  });

  it("checks each parallel sub-call", async () => {
    // callParallel passes parameters positionally, so use a positional tool.
    const svc = new ToolsService();
    svc.registerToolRuleEvaluator("eq", eq);
    svc.defineTools(
      [{ ...tool("echo"), function: { ...tool("echo").function, parameters: { type: "object", positional: true, properties: { x: { type: "string" } } } } }],
      { echo: (x: string) => ({ v: x }) }
    );
    const { addInternalTools } = require("../../../src/agents/tools/addInternalTools");
    svc.addTool(tool("multi_tool_use.parallel"));
    const fns: any = { echo: (...a: any[]) => svc.getFunction("echo")(...a) };
    svc.setFunction("multi_tool_use.parallel", addInternalTools(fns)["multi_tool_use.parallel"]);
    svc.registerToolRules("r", rulesFor(svc, [rule({ expression: "x=ok" })]));
    const p = svc.getFunction("multi_tool_use.parallel");
    await expect(p([{ recipient_name: "functions.echo", parameters: { x: "no" } }])).rejects.toThrow("denied");
    await expect(p([{ recipient_name: "functions.echo", parameters: { x: "ok" } }])).resolves.toEqual([{ v: "ok" }]);
  });

  it("rejects the reserved evaluator name", () => {
    expect(() => new ToolsService().registerToolRuleEvaluator("cel", eq)).toThrow();
  });
});
