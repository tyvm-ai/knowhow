/**
 * Regression: the module can be loaded from a node_modules tree that has its OWN copy of
 * @tyvm/knowhow, so the agent's live ToolsService is not `instanceof` the module's ToolsService
 * class. The handlers must still use the bound (live) ToolsService instead of falling back to the
 * module copy's empty singleton - otherwise scripts see no tool globals and callTool fails.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { LazyToolsService } from "../../knowhow/ts_build/src/services/LazyToolsService.js";
import { ToolsService } from "../../knowhow/ts_build/src/services/Tools.js";
import { executeScript } from "../ts_build/handler.js";
import { startScript, waitForScript } from "../ts_build/asyncHandlers.js";
import { isToolsService } from "../ts_build/toolsServiceGuard.js";

const fakeClients = {
  async createCompletion() {
    throw new Error("no inference in this test");
  },
};

const def = (name) => ({
  type: "function",
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});

function makeForeign() {
  const real = new LazyToolsService({ Clients: fakeClients });
  // hidden lazy tool: registered, not prompt-visible (like waitForAgentCompleted)
  real.addTools([def("waitForAgentCompleted")]);
  real.setFunction("waitForAgentCompleted", () => ({ status: "completed" }));
  assert.ok(!real.getToolNames().includes("waitForAgentCompleted"));

  // Same surface, different class identity (what a second copy of @tyvm/knowhow produces).
  const foreign = {
    callTool: (...a) => real.callTool(...a),
    getContext: () => real.getContext(),
    getToolNames: () => real.getToolNames(),
    getFunctionNames: () => real.getFunctionNames(),
    getTool: (n) => real.getTool(n),
  };
  assert.equal(foreign instanceof ToolsService, false);
  return foreign;
}

describe("isToolsService", () => {
  test("accepts real and foreign-copy services, rejects others", () => {
    assert.equal(isToolsService(new ToolsService()), true);
    assert.equal(isToolsService(makeForeign()), true);
    assert.equal(isToolsService(undefined), false);
    assert.equal(isToolsService({}), false);
    assert.equal(isToolsService("x"), false);
  });
});

describe("foreign ToolsService copy", () => {
  test("executeScript: direct global and callTool reach the live service", async () => {
    const foreign = makeForeign();
    const out = await executeScript.call(foreign, {
      script: `return { direct: await waitForAgentCompleted({}), viaCallTool: await callTool('waitForAgentCompleted', {}), mapType: typeof tools };`,
    });
    assert.equal(out.success, true, out.error);
    assert.deepEqual(out.result.direct, { status: "completed" });
    assert.deepEqual(out.result.viaCallTool, { status: "completed" });
    assert.equal(out.result.mapType, "object");
  });

  test("startScript: direct global and callTool reach the live service", async () => {
    const foreign = makeForeign();
    const started = await startScript.call(foreign, {
      script: `return { direct: await waitForAgentCompleted({}), viaCallTool: await callTool('waitForAgentCompleted', {}) };`,
    });
    assert.equal(started.success, true, started.error);
    const done = await waitForScript.call(foreign, { runId: started.runId, timeoutMs: 20000 });
    const result = done.result ?? done.run?.result ?? done;
    const text = JSON.stringify(done);
    assert.match(text, /completed/);
    assert.doesNotMatch(text, /is not defined/);
  });
});
