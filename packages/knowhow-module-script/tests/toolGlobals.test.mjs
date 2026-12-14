/**
 * Every registered tool (including lazily hidden ones such as execCommand) is a
 * top-level function in executeScript (ScriptExecutor) AND startScript
 * (ScriptRunService -> forked worker). Asserts real invocation + results.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { LazyToolsService } from "../../knowhow/ts_build/src/services/LazyToolsService.js";
import { ScriptExecutor } from "../ts_build/ScriptExecutor.js";
import { ScriptRunService } from "../ts_build/ScriptRunService.js";
import { planToolGlobals } from "../ts_build/toolGlobals.js";

const tool = (name, properties = {}) => ({
  type: "function",
  function: {
    name,
    description: `Mock ${name} tool`,
    parameters: { type: "object", properties, additionalProperties: true },
  },
});

function makeTools() {
  const calls = [];
  const tools = new LazyToolsService();
  tools.addTools([
    tool("execCommand", { command: { type: "string" } }),
    tool("writeFileChunk", { filePath: { type: "string" } }),
    tool("textSearch", { searchTerm: { type: "string" } }),
    tool("boom", {}),
    tool("Object", {}),
    tool("my-dash.tool", {}),
    tool("startScript", {}),
  ]);
  tools.setFunction("execCommand", ({ command }) => {
    calls.push(["execCommand", command]);
    return `ran: ${command}`;
  });
  tools.setFunction("writeFileChunk", ({ filePath }) => {
    calls.push(["writeFileChunk", filePath]);
    return "written";
  });
  tools.setFunction("textSearch", ({ searchTerm }) => {
    calls.push(["textSearch", searchTerm]);
    return `found ${searchTerm}`;
  });
  tools.setFunction("boom", () => {
    throw new Error("kaboom");
  });
  tools.setFunction("Object", () => "tool-named-Object");
  tools.setFunction("my-dash.tool", () => "dashed");
  tools.setFunction("startScript", () => "nested-start");
  // hidden from the prompt-visible list, still registered
  assert.ok(!tools.getToolNames().includes("execCommand"));
  return { tools, calls };
}

const fakeClients = {
  async createCompletion() {
    throw new Error("no inference in this test");
  },
};

async function runExec(script, opts = {}) {
  const { tools, calls } = makeTools();
  const ex = new ScriptExecutor(tools, fakeClients);
  const result = await ex.execute({ script, quotas: opts.quotas ?? {}, policy: opts.policy ?? {} });
  return { result, calls };
}

async function runAsync(script, opts = {}) {
  const { tools, calls } = makeTools();
  const service = new ScriptRunService({ persist: false });
  const record = await service.start(
    { script, quotas: opts.quotas, policy: opts.policy },
    tools,
    fakeClients
  );
  const result = await service.wait(record.runId, 20_000);
  const events = service.get(record.runId).events;
  return { result, calls, events };
}

describe("planToolGlobals", () => {
  test("splits shorthand / reserved / invalid and dedupes", () => {
    const plan = planToolGlobals(["a", "a", "callTool", "tools", "x-y", "b.c", "$ok", 5, ""]);
    assert.deepEqual(plan.shorthand, ["a", "$ok"]);
    assert.deepEqual(plan.reserved, ["callTool", "tools"]);
    assert.deepEqual(plan.invalid, ["x-y", "b.c"]);
    assert.deepEqual(plan.all, ["a", "callTool", "tools", "x-y", "b.c", "$ok"]);
  });
});

for (const [label, run] of [
  ["executeScript (ScriptExecutor)", runExec],
  ["startScript (ScriptRunService worker)", runAsync],
]) {
  describe(label, () => {
    test("execCommand is callable directly and invokes the tool", async () => {
      const { result, calls } = await run(`return await execCommand({command:'echo hello'})`);
      assert.equal(result.success, true, result.error);
      assert.equal(result.result, "ran: echo hello");
      assert.deepEqual(calls, [["execCommand", "echo hello"]]);
    });

    test("callTool, direct call and tools[name] agree", async () => {
      const { result, calls } = await run(`
        const a = await callTool('textSearch', { searchTerm: 'x' });
        const b = await textSearch({ searchTerm: 'x' });
        const c = await tools.textSearch({ searchTerm: 'x' });
        return { a, b, c };
      `);
      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.result, { a: "found x", b: "found x", c: "found x" });
      assert.equal(calls.length, 3);
    });

    test("non-identifier and builtin-colliding names are reachable via tools[...] only", async () => {
      const { result } = await run(`
        return {
          dashed: await tools['my-dash.tool'](),
          viaCallTool: await callTool('Object', {}),
          viaMap: await tools.Object({}),
          builtinIntact: typeof Object.keys === 'function',
        };
      `);
      assert.equal(result.success, true, result.error);
      assert.equal(result.result.dashed, "dashed");
      assert.equal(result.result.viaCallTool, "tool-named-Object");
      assert.equal(result.result.viaMap, "tool-named-Object");
      assert.equal(result.result.builtinIntact, true);
    });

    test("reserved helpers are not shadowed", async () => {
      const { result } = await run(`
        const kinds = [typeof callTool, typeof llm, typeof agent, typeof sleep, typeof createArtifact,
                typeof getQuotaUsage, typeof workers, typeof phone, typeof remoteAgent, typeof tools,
                typeof executeScript];
        return kinds;
      `);
      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.result, [
        "function", "function", "function", "function", "function",
        "function", "object", "object", "function", "object", "undefined",
      ]);
    });

    test("tool errors are thrown, not silently null", async () => {
      const { result } = await run(`
        try { await boom({}); return 'no throw'; } catch (e) { return String(e.message); }
      `);
      assert.equal(result.success, true, result.error);
      assert.match(result.result, /kaboom/);
    });

    test("maxToolCalls applies to direct calls", async () => {
      const { result, calls } = await run(
        `await textSearch({searchTerm:'1'});
         await textSearch({searchTerm:'2'});
         return 'done';`,
        { quotas: { maxToolCalls: 1 } }
      );
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /blocked by policy|Maximum tool calls/i);
      assert.equal(calls.length, 1);
    });

    test("an explicit policy denylist blocks direct calls and callTool", async () => {
      const { result, calls } = await run(
        `
        const errs = [];
        try { await execCommand({command:'x'}); } catch (e) { errs.push(e.message); }
        try { await callTool('execCommand', {command:'y'}); } catch (e) { errs.push(e.message); }
        return errs;
      `,
        { policy: { denylistedTools: ["executeScript", "execCommand"] } }
      );
      assert.equal(result.success, true, result.error);
      assert.equal(result.result.length, 2);
      for (const m of result.result) assert.match(m, /blocked by policy/);
      assert.equal(calls.length, 0, "denied tool must never run");
    });

    test("an allowlist excludes other tools", async () => {
      const { result, calls } = await run(
        `
        let blocked = false;
        try { await execCommand({command:'x'}); } catch (e) { blocked = /policy/.test(e.message); }
        return { blocked, ok: await textSearch({searchTerm:'q'}) };
      `,
        { policy: { allowlistedTools: ["textSearch"], denylistedTools: [] } }
      );
      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.result, { blocked: true, ok: "found q" });
      assert.deepEqual(calls, [["textSearch", "q"]]);
    });

    test("nested executeScript stays blocked even if called via callTool", async () => {
      const { result } = await run(
        `try { await callTool('executeScript', {script:'1'}); return 'ran'; } catch (e) { return e.message; }`,
        { policy: { denylistedTools: [] } }
      );
      assert.equal(result.success, true, result.error);
      assert.match(result.result, /Nested script execution is not allowed/);
    });
  });
}

describe("startScript trace", () => {
  test("worker emits tool_globals_registered listing skipped names", async () => {
    const { result, events } = await runAsync(`return 1`);
    assert.equal(result.success, true, result.error);
    const ev = events.find((e) => e.type === "tool_globals_registered");
    assert.ok(ev, "tool_globals_registered event expected");
    assert.ok(ev.data.skipped.invalidIdentifier.includes("my-dash.tool"));
    assert.ok(ev.data.skipped.collidesWithGlobal.includes("Object"));
    assert.ok(ev.data.count >= 4);
  });
});
