/**
 * executeScript({ policy }): argument-aware tool policy for scripts.
 * Exact matches, default deny, can only narrow an outer (agentCall) policy.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { ToolsService } from "../../knowhow/ts_build/src/services/Tools.js";
import { runWithToolPolicy } from "../../knowhow/ts_build/src/services/toolPolicy.js";
import { executeScript } from "../ts_build/handler.js";

const fakeClients = {
  async createCompletion() {
    throw new Error("no inference in this test");
  },
};

function makeTools() {
  const tools = new ToolsService({ Clients: fakeClients });
  tools.addTools([
    {
      type: "function",
      function: {
        name: "readFile",
        description: "read",
        parameters: { type: "object", properties: { filePath: { type: "string" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "writeFile",
        description: "write",
        parameters: { type: "object", properties: { filePath: { type: "string" } } },
      },
    },
  ]);
  tools.setFunction("readFile", ({ filePath }) => `content of ${filePath}`);
  tools.setFunction("writeFile", ({ filePath }) => `wrote ${filePath}`);
  tools.setContext({ ...tools.getContext(), Tools: tools, Clients: fakeClients });
  return tools;
}

const tryCall = (name, args) =>
  `try { return { ok: await callTool('${name}', ${JSON.stringify(args)}) }; } catch (e) { return { err: String(e && e.message || e) }; }`;

describe("executeScript policy", () => {
  const policy = { rules: [{ tool: "readFile", allow: [{ filePath: ["a.md", "b.md"] }] }] };

  test("allows exactly matching calls", async () => {
    const out = await executeScript.call(makeTools(), { script: tryCall("readFile", { filePath: "a.md" }), policy });
    assert.equal(out.success, true, out.error);
    assert.ok(JSON.stringify(out.result).includes("content of a.md"), JSON.stringify(out.result));
  });

  test("denies other args and other tools", async () => {
    const t = makeTools();
    const bad = await executeScript.call(t, { script: tryCall("readFile", { filePath: "a.md.bak" }), policy });
    assert.ok(JSON.stringify(bad.result).match(/policy/i), JSON.stringify(bad.result));
    const other = await executeScript.call(t, { script: tryCall("writeFile", { filePath: "a.md" }), policy });
    assert.ok(JSON.stringify(other.result).match(/policy/i), JSON.stringify(other.result));
  });

  test("no policy = unchanged behaviour", async () => {
    const out = await executeScript.call(makeTools(), { script: tryCall("writeFile", { filePath: "x" }) });
    assert.ok(JSON.stringify(out.result).includes("wrote x"), JSON.stringify(out.result));
  });

  test("cannot widen an outer (agentCall) policy", async () => {
    const t = makeTools();
    const outer = { rules: [{ tool: "readFile", allow: [{ filePath: "a.md" }] }] };
    const wider = { rules: [{ tool: "readFile" }, { tool: "writeFile" }] };
    const res = await runWithToolPolicy(outer, async () => [
      await executeScript.call(t, { script: tryCall("readFile", { filePath: "b.md" }), policy: wider }),
      await executeScript.call(t, { script: tryCall("writeFile", { filePath: "a.md" }), policy: wider }),
      await executeScript.call(t, { script: tryCall("readFile", { filePath: "a.md" }), policy: wider }),
    ]);
    assert.ok(JSON.stringify(res[0].result).match(/policy/i), JSON.stringify(res[0].result));
    assert.ok(JSON.stringify(res[1].result).match(/policy/i), JSON.stringify(res[1].result));
    assert.ok(JSON.stringify(res[2].result).includes("content of a.md"), JSON.stringify(res[2].result));
  });

  test("rejects invalid policies", async () => {
    const out = await executeScript.call(makeTools(), {
      script: "return 1",
      policy: { rules: [{ tool: "execCommand" }] },
    });
    assert.equal(out.success, false);
    assert.match(out.error, /execCommand/);
  });
});
