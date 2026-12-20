import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  observeAgent,
  observeAgentDefinition,
  stateKey,
  _activeObserverCount,
} from "../../../src/agents/tools/observeAgent";
import {
  waitForInput,
  waitForInputDefinition,
} from "../../../src/agents/tools/waitForAgentMessage";
import { includedTools as definitions } from "../../../src/agents/tools/list";
import * as toolsIndex from "../../../src/agents/tools";
import { agentTasks } from "../../../src/services/AgentTaskService";

/** Minimal stand-in for BaseAgent.observe/stopObserving (same dedupe semantics). */
function fakeCaller(taskId = "caller-1") {
  const delivered: string[] = [];
  const teardowns = new Map<string, () => void>();
  let seq = 0;
  const pending: any[] = [];
  const caller: any = {
    currentTaskId: taskId,
    delivered,
    pending,
    teardowns,
    observe(source: any, opts: any = {}) {
      const id = `obs_${++seq}`;
      let last: string | undefined;
      let updates = 0;
      const emit = (d: unknown) => {
        const str = typeof d === "string" ? d : JSON.stringify(d);
        if (opts.onlyOnChange !== false && str === last) return;
        last = str;
        updates++;
        delivered.push(str);
        if (opts.maxUpdates && updates >= opts.maxUpdates) caller.stopObserving(id);
      };
      const td = source.start(emit);
      if (typeof td === "function") teardowns.set(id, td);
      return id;
    },
    stopObserving(id?: string) {
      for (const [k, fn] of [...teardowns]) {
        if (!id || id === k) {
          fn();
          teardowns.delete(k);
        }
      }
      return "stopped";
    },
    peekPendingMessages: () => [...pending],
  };
  return caller;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 5000) {
  const t = Date.now();
  while (!fn() && Date.now() - t < ms) await sleep(25);
}

describe("observeAgent", () => {
  let tmp: string;
  let cwd: string;
  let agentsDir: string;
  const makeTask = (id: string, meta: any) => {
    const d = path.join(agentsDir, id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "metadata.json"), JSON.stringify({ taskId: id, startTime: new Date().toISOString(), ...meta }));
  };

  beforeEach(() => {
    cwd = process.cwd();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "observe-agent-"));
    process.chdir(tmp);
    agentsDir = path.join(tmp, ".knowhow", "processes", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
  });
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("is registered as a tool definition and exported", () => {
    expect(observeAgentDefinition.function.name).toBe("observeAgent");
    const names = (definitions as any[]).map((d) => d.function?.name);
    expect(names).toContain("observeAgent");
    expect(names).toContain("waitForInput");
    expect(typeof (toolsIndex as any).observeAgent).toBe("function");
    expect(typeof (toolsIndex as any).waitForInput).toBe("function");
  });

  it("exposes both tools through the tools index and the included tool list", () => {
    for (const name of ["observeAgent", "waitForInput"]) {
      const defs = (definitions as any[]).filter((d) => d.function?.name === name);
      expect(defs).toHaveLength(1);
      expect(typeof (toolsIndex as any)[name]).toBe("function");
    }
  });

  it("observes a live agentTasks entry via push (subscribe) and dedupes", async () => {
    const id = "live-child-1";
    const live: any = { name: "live" };
    const unregister = agentTasks.register(id, live, { status: "running" });
    const caller = fakeCaller();
    try {
      const out = await observeAgent({ taskId: id, intervalMs: 5000, _ctx: { caller } });
      expect(out).toMatch(/Observing agent/);
      await until(() => caller.delivered.length >= 1);
      expect(JSON.parse(caller.delivered[0]).status).toBe("running");

      agentTasks.updateStatus(id, "waiting");
      await until(() => caller.delivered.length >= 2, 2000);
      expect(JSON.parse(caller.delivered[1]).status).toBe("waiting");

      // same status again must not redeliver
      agentTasks.updateStatus(id, "waiting");
      await sleep(200);
      expect(caller.delivered).toHaveLength(2);

      agentTasks.unregister(id, "completed", { finalAnswer: "live done" });
      await until(() => caller.delivered.length >= 3, 2000);
      const last = JSON.parse(caller.delivered[2]);
      expect(last.status).toBe("completed");
      expect(last.finalAnswer).toBe("live done");
      await until(() => _activeObserverCount() === 0);
      expect(_activeObserverCount()).toBe(0);
    } finally {
      unregister();
      caller.stopObserving();
    }
  });

  it("errors without taskId or caller", async () => {
    expect(await observeAgent({ taskId: "" } as any)).toMatch(/taskId is required/);
    expect(await observeAgent({ taskId: "x", _ctx: {} })).toMatch(/no calling agent/);
  });

  it("returns immediately and delivers deduped status changes then completion, and cleans up", async () => {
    makeTask("child-1", { status: "running" });
    const caller = fakeCaller();
    const started = Date.now();
    const msg = await observeAgent({
      taskId: "child-1",
      intervalMs: 250,
      _ctx: { caller },
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(msg).toMatch(/Observing agent child-1/);

    await until(() => caller.delivered.length >= 1);
    expect(JSON.parse(caller.delivered[0]).status).toBe("running");

    // unchanged status is not redelivered
    await sleep(700);
    expect(caller.delivered).toHaveLength(1);

    makeTask("child-1", { status: "completed", result: "all done", totalCostUsd: 0.5 });
    await until(() => caller.delivered.length >= 2);
    const last = JSON.parse(caller.delivered[1]);
    expect(last.status).toBe("completed");
    expect(last.terminal).toBe(true);
    expect(last.finalAnswer).toBe("all done");

    await until(() => _activeObserverCount() === 0);
    expect(_activeObserverCount()).toBe(0);
    await sleep(600);
    expect(caller.delivered).toHaveLength(2);
  });

  it("dedupes repeated observe calls for the same target", async () => {
    makeTask("child-2", { status: "running" });
    const caller = fakeCaller();
    await observeAgent({ taskId: "child-2", intervalMs: 250, _ctx: { caller } });
    const again = await observeAgent({ taskId: "child-2", intervalMs: 250, _ctx: { caller } });
    expect(again).toMatch(/Already observing/);
    expect(caller.teardowns.size).toBe(1);
    caller.stopObserving();
    expect(_activeObserverCount()).toBe(0);
  });

  it("completion-only mode skips intermediate statuses", async () => {
    makeTask("child-3", { status: "running" });
    const caller = fakeCaller();
    await observeAgent({
      taskId: "child-3",
      intervalMs: 250,
      includeStatusUpdates: false,
      _ctx: { caller },
    });
    await sleep(600);
    expect(caller.delivered).toHaveLength(0);
    makeTask("child-3", { status: "failed", result: "x" });
    await until(() => caller.delivered.length >= 1);
    expect(JSON.parse(caller.delivered[0]).status).toBe("failed");
    caller.stopObserving();
  });

  it("reports waiting as attention", async () => {
    makeTask("child-4", { status: "waiting" });
    const caller = fakeCaller();
    await observeAgent({ taskId: "child-4", intervalMs: 250, _ctx: { caller } });
    await until(() => caller.delivered.length >= 1);
    const u = JSON.parse(caller.delivered[0]);
    expect(u.attention).toBe(true);
    expect(u.terminal).toBe(false);
    caller.stopObserving();
  });

  it("reports not_found after the startup grace", async () => {
    const caller = fakeCaller();
    await observeAgent({
      taskId: "ghost",
      intervalMs: 250,
      startupGraceMs: 0,
      _ctx: { caller },
    });
    await until(() => caller.delivered.length >= 1);
    const u = JSON.parse(caller.delivered[0]);
    expect(u.status).toBe("not_found");
    expect(u.terminal).toBe(true);
  });

  it("notifies an optional target agent via its input.txt", async () => {
    makeTask("child-5", { status: "completed", result: "fine" });
    makeTask("peer-1", { status: "running" });
    const caller = fakeCaller();
    await observeAgent({
      taskId: "child-5",
      notifyTaskId: "peer-1",
      intervalMs: 250,
      _ctx: { caller },
    });
    const input = path.join(agentsDir, "peer-1", "input.txt");
    await until(() => fs.existsSync(input) && fs.readFileSync(input, "utf8").length > 0);
    const body = fs.readFileSync(input, "utf8");
    expect(body).toContain("[observeAgent]");
    expect(body).toContain("child-5");
  });

  it("stateKey ignores non-terminal noise when completion-only", () => {
    const s: any = { taskId: "a", status: "running", terminal: false, attention: false };
    expect(stateKey(s, false)).toBe("");
    expect(stateKey(s, true)).not.toBe("");
  });
});

describe("waitForInput", () => {
  it("is an unfiltered alias definition", () => {
    expect(waitForInputDefinition.function.name).toBe("waitForInput");
  });

  it("has no default timeout and wakes quickly on any message", async () => {
    const caller = fakeCaller();
    setTimeout(() => caller.pending.push({ role: "user", content: "hello" }), 150);
    const t = Date.now();
    const res = JSON.parse(await waitForInput({ _ctx: { caller } }));
    expect(res.status).toBe("message");
    expect(Date.now() - t).toBeLessThan(600);
  });

  it("does not time out by default (still waiting after 1s) and can be aborted", async () => {
    const caller = fakeCaller();
    const ac = new AbortController();
    const p = waitForInput({ _ctx: { caller, signal: ac.signal } });
    let settled = false;
    p.then(() => (settled = true));
    await sleep(1000);
    expect(settled).toBe(false);
    const t = Date.now();
    ac.abort();
    const res = JSON.parse(await p);
    expect(res.status).toBe("interrupted");
    expect(Date.now() - t).toBeLessThan(200);
  });

  it("honors an explicit timeoutMs", async () => {
    const res = JSON.parse(
      await waitForInput({ timeoutMs: 150, _ctx: { caller: fakeCaller() } })
    );
    expect(res.status).toBe("timeout");
  });

  it("errors without an agent caller", async () => {
    const res = JSON.parse(await waitForInput({ timeoutMs: 50 }));
    expect(res.status).toBe("error");
    expect(res.error).toMatch(/waitForInput/);
  });
});
