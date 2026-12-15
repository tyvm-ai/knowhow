import { ToolsService } from "../../../src/services/Tools";
import {
  evaluatePolicy,
  validatePolicy,
  intersectPolicies,
  normalizeArgs,
  runWithToolPolicy,
  ToolPolicy,
} from "../../../src/services/toolPolicy";
import { addInternalTools } from "../../../src/agents/tools/addInternalTools";

const execTool = {
  type: "function" as const,
  function: {
    name: "execCommand",
    description: "",
    parameters: {
      type: "object",
      positional: true,
      properties: { command: { type: "string" }, timeout: { type: "number" } },
      required: ["command"],
    },
  },
};
const readTool = {
  type: "function" as const,
  function: {
    name: "readFile",
    description: "",
    parameters: { type: "object", properties: { filePath: { type: "string" } } },
  },
};
const parallelTool = {
  type: "function" as const,
  function: {
    name: "multi_tool_use.parallel",
    description: "",
    parameters: { type: "object", properties: { tool_uses: { type: "array" } } },
  },
};

const cwd = process.cwd();

function makeService() {
  const svc = new ToolsService();
  const calls: any[] = [];
  svc.defineTools([execTool, readTool, parallelTool] as any, {
    execCommand: (command: string) => {
      calls.push(["exec", command]);
      return `ran ${command}`;
    },
    readFile: (args: any) => {
      calls.push(["read", args.filePath]);
      return `read ${args.filePath}`;
    },
  });
  const fns: any = {};
  for (const n of ["execCommand", "readFile"]) fns[n] = (...a: any[]) => svc.getFunction(n)(...a);
  svc.setFunction("multi_tool_use.parallel", addInternalTools(fns)["multi_tool_use.parallel"]);
  return { svc, calls };
}

const call = (name: string, args: any) => ({
  id: "c1",
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

describe("toolPolicy matcher", () => {
  const policy: ToolPolicy = {
    rules: [
      { tool: "readFile", allow: [{ filePath: ["a.txt", "b.txt"] }] },
      { tool: "execCommand", allow: [{ command: "gh pr list", cwd: "/repo", timeout: "*" }] },
      { tool: "listWorkers" },
    ],
  };

  it("exact literals and lists, default deny", () => {
    expect(evaluatePolicy(policy, "readFile", { filePath: "a.txt" }).allowed).toBe(true);
    expect(evaluatePolicy(policy, "readFile", { filePath: "a.txt.bak" }).allowed).toBe(false);
    expect(evaluatePolicy(policy, "readFile", {}).allowed).toBe(false);
    expect(evaluatePolicy(policy, "writeFile", { filePath: "a.txt" }).allowed).toBe(false);
    expect(evaluatePolicy(policy, "listWorkers", { anything: 1 }).allowed).toBe(true);
  });

  it("no prefix matching and pinned cwd", () => {
    expect(evaluatePolicy(policy, "execCommand", { command: "gh pr list", cwd: "/repo" }).allowed).toBe(true);
    expect(evaluatePolicy(policy, "execCommand", { command: "gh pr list; rm -rf /", cwd: "/repo" }).allowed).toBe(false);
    expect(evaluatePolicy(policy, "execCommand", { command: "gh pr list", cwd: "/other" }).allowed).toBe(false);
  });

  it("ignores reserved args", () => {
    expect(
      evaluatePolicy(policy, "readFile", { filePath: "a.txt", __grantId: "g", __sessionId: "s", _ctx: {} }).allowed
    ).toBe(true);
  });

  it("worker_N_ prefix and workerId", () => {
    const p: ToolPolicy = { rules: [{ tool: "readFile", workerId: "w1" }] };
    const resolve = (n: string) => (n.startsWith("worker_0_") ? { base: n.slice(9), workerId: "w1" } : undefined);
    expect(evaluatePolicy(p, "worker_0_readFile", {}, { resolveToolName: resolve }).allowed).toBe(true);
    expect(evaluatePolicy(p, "worker_0_readFile", {}).allowed).toBe(false);
  });

  it("validates required pins", () => {
    expect(validatePolicy({ rules: [{ tool: "execCommand" }] }).length).toBeGreaterThan(0);
    expect(validatePolicy({ rules: [{ tool: "execCommand", allow: [{ command: "ls" }] }] }).length).toBeGreaterThan(0);
    expect(validatePolicy({ rules: [{ tool: "execCommand", allow: [{ command: "*", cwd: "/" }] }] }).length).toBeGreaterThan(0);
    expect(validatePolicy({ rules: [{ tool: "execCommand", allow: [{ command: "ls", cwd: "/" }] }] })).toEqual([]);
    expect(validatePolicy({ rules: [{ tool: "readFile", allow: [{ filePath: { $re: "x" } }] }] }).length).toBeGreaterThan(0);
  });

  it("intersection only narrows", () => {
    const outer: ToolPolicy = { rules: [{ tool: "readFile" }] };
    const inner: ToolPolicy = { rules: [{ tool: "readFile" }, { tool: "writeFile" }] };
    const both = intersectPolicies(outer, inner)!;
    expect(evaluatePolicy(both, "readFile", {}).allowed).toBe(true);
    expect(evaluatePolicy(both, "writeFile", {}).allowed).toBe(false);
  });

  it("normalizes positional args", () => {
    expect(normalizeArgs(execTool, ["ls", 5])).toEqual({ command: "ls", timeout: 5 });
    expect(normalizeArgs(readTool, [{ filePath: "x", _ctx: {} }])).toEqual({ filePath: "x" });
  });
});


describe("ToolsService.registerPolicy", () => {
  const policy: ToolPolicy = {
    rules: [
      { tool: "readFile", allow: [{ filePath: "ok.txt" }] },
      { tool: "execCommand", allow: [{ command: "gh pr list", cwd }] },
      { tool: "multi_tool_use.parallel" },
    ],
  };

  it("enforces on callTool and getFunction (positional)", async () => {
    const { svc, calls } = makeService();
    svc.registerPolicy(policy, { id: "p" });
    await expect(svc.callTool(call("readFile", { filePath: "ok.txt" }) as any)).resolves.toBeDefined();
    const denied = await svc.callTool(call("readFile", { filePath: "secret.txt" }) as any).catch((e) => e);
    expect(JSON.stringify(denied)).toMatch(/denied|policy/i);
    expect(svc.getFunction("execCommand")("gh pr list")).toBe("ran gh pr list");
    expect(() => svc.getFunction("execCommand")("rm -rf /")).toThrow(/policy/i);
    expect(calls.filter((c) => c[1] === "secret.txt" || c[1] === "rm -rf /")).toEqual([]);
  });

  it("covers overrides", () => {
    const { svc } = makeService();
    svc.registerOverride("readFile", (args: any[]) => `override ${args[0].filePath}`);
    svc.registerPolicy(policy, { id: "p" });
    expect(svc.getFunction("readFile")({ filePath: "ok.txt" })).toBe("override ok.txt");
    expect(() => svc.getFunction("readFile")({ filePath: "no.txt" })).toThrow(/policy/i);
  });

  it("checks each parallel sub-call", async () => {
    const { svc, calls } = makeService();
    svc.registerPolicy(policy, { id: "p" });
    const fn = svc.getFunction("multi_tool_use.parallel");
    await expect(
      Promise.resolve().then(() =>
        fn([
          { recipient_name: "functions.readFile", parameters: { filePath: "ok.txt" } },
          { recipient_name: "functions.readFile", parameters: { filePath: "bad.txt" } },
        ])
      )
    ).rejects.toThrow(/policy/i);
    expect(calls.find((c) => c[1] === "bad.txt")).toBeUndefined();
  });

  it("removePolicy restores access", () => {
    const { svc } = makeService();
    svc.registerPolicy(policy, { id: "p" });
    expect(() => svc.getFunction("readFile")({ filePath: "x" })).toThrow();
    svc.removePolicy("p");
    expect(svc.getFunction("readFile")({ filePath: "x" })).toBe("read x");
  });

  it("ALS policy applies only inside its run, with concurrent isolation", async () => {
    const { svc } = makeService();
    const narrow: ToolPolicy = { rules: [{ tool: "readFile", allow: [{ filePath: "a" }] }] };
    const results = await Promise.all([
      runWithToolPolicy(narrow, async () => {
        await new Promise((r) => setTimeout(r, 10));
        let err: any;
        try {
          svc.getFunction("readFile")({ filePath: "b" });
        } catch (e) {
          err = e;
        }
        return [svc.getFunction("readFile")({ filePath: "a" }), !!err];
      }),
      (async () => {
        await new Promise((r) => setTimeout(r, 5));
        return [svc.getFunction("readFile")({ filePath: "b" }), false];
      })(),
    ]);
    expect(results).toEqual([
      ["read a", true],
      ["read b", false],
    ]);
  });

  it("nested ALS runs can only narrow", async () => {
    const { svc } = makeService();
    const outer: ToolPolicy = { rules: [{ tool: "readFile", allow: [{ filePath: "a" }] }] };
    const wider: ToolPolicy = { rules: [{ tool: "readFile" }, { tool: "execCommand", allow: [{ command: "ls", cwd }] }] };
    await runWithToolPolicy(outer, () =>
      runWithToolPolicy(wider, async () => {
        expect(svc.getFunction("readFile")({ filePath: "a" })).toBe("read a");
        expect(() => svc.getFunction("readFile")({ filePath: "b" })).toThrow();
        expect(() => svc.getFunction("execCommand")("ls")).toThrow();
      })
    );
  });
});
