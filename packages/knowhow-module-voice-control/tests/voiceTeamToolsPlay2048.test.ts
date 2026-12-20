import { ToolsService } from "@tyvm/knowhow/sdk";
import { installVoiceTeamTools, automationTelemetry } from "../src/voiceTeamTools";
import "../src/play2048Policy";

const play2048Telemetry = (result: unknown, name = "play2048") => automationTelemetry(result, name);

const board = [2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2, 4, 2, 4, 2, 2];
const summary = (over: any = {}) => ({
  name: "play2048", dryRun: false, stopped: "completed", elapsedMs: 1200, actionCount: 9,
  logs: [{ t: 1, data: { n: 1 } }, { t: 2, data: { stop: "maxMoves", moves: 7, cur: board } }], ...over,
});

async function run(result: unknown, name = "play2048") {
  const trace = jest.fn();
  const shared = new ToolsService();
  shared.addTools([{ type: "function", function: { name: "computerUseRunAutomation", description: "r",
    parameters: { type: "object", positional: true, properties: { name: { type: "string" } } } } }] as any);
  shared.addFunctions({ computerUseRunAutomation: async () => result } as any);
  const agent: any = { tools: shared };
  installVoiceTeamTools(agent, {
    trace, handoff: () => ({ state: "READY", target: "t", targetUrl: "", checks: "ok", missing: "", recovery: "",
      launch: { name: "play2048", params: {} } }), fast: jest.fn(), commands: jest.fn(), engineer: jest.fn(), status: jest.fn(), cancel: jest.fn(),
  } as any);
  return { trace, agent };
}

describe("play2048Telemetry", () => {
  it("reports real summary shape with moves, dryRun:false and retained fields", () => {
    expect(play2048Telemetry(JSON.stringify(summary()))).toEqual({
      name: "play2048", dryRun: false, elapsedMs: 1200, actionCount: 9, stop: "maxMoves", maxTile: 1024, moves: 7,
    });
  });

  it("falls back to summary.stopped and omits unknown maxTile/moves", () => {
    const t: any = play2048Telemetry(JSON.stringify(summary({ logs: [] })));
    expect(t.stop).toBe("completed");
    expect(t.maxTile).toBeUndefined();
    expect(t.moves).toBeUndefined();
  });

  it("rejects invalid moves and short boards", () => {
    const t: any = play2048Telemetry(summary({ logs: [{ data: { stop: "x", moves: -1, cur: [2, 4] } }] }));
    expect(t.moves).toBeUndefined();
    expect(t.maxTile).toBeUndefined();
  });

  it("includes optional profile from logs, sanitized", () => {
    const logs = [{ data: { profile: { planMs: 5, captureMs: 3, bad: {}, nan: NaN, label: "fast" } } }, { data: { stop: "s", moves: 1 } }];
    expect((play2048Telemetry(summary({ logs })) as any).profile).toEqual({ planMs: 5, captureMs: 3, label: "fast" });
    expect(play2048Telemetry(summary())).not.toHaveProperty("profile");
  });

  it.each([
    ["malformed json", "{nope", true],
    ["non-object", "42", false],
    ["array", [], false],
    ["dry run", summary({ dryRun: true }), false],
    ["missing dryRun", summary({ dryRun: undefined }), false],
    ["error", summary({ error: "boom" }), false],
    ["wrong name", summary({ name: "other" }), false],
    ["no logs array", summary({ logs: undefined }), false],
    ["bad elapsed", summary({ elapsedMs: "1" }), false],
    ["bad actionCount", summary({ actionCount: null }), false],
  ])("fails closed: %s", (_l, input: any, throws) => {
    if (throws) expect(() => play2048Telemetry(input)).toThrow();
    else expect(play2048Telemetry(typeof input === "string" ? input : input)).toBeUndefined();
  });
});

describe("play2048 wrapper trace", () => {
  const call = (agent: any) => agent.tools.getFunction("computerUseRunAutomation")("play2048", 1000, {});

  it("traces valid runs and returns the raw result untouched", async () => {
    const raw = JSON.stringify(summary());
    const { trace, agent } = await run(raw);
    expect(await call(agent)).toBe(raw);
    expect(trace).toHaveBeenCalledTimes(1);
    expect(trace.mock.calls[0][0]).toContain('"moves":7');
    expect(trace.mock.calls[0][0]).toContain('"dryRun":false');
  });

  it.each([
    ["malformed", "{nope"],
    ["dry run", JSON.stringify(summary({ dryRun: true }))],
    ["error", JSON.stringify(summary({ error: "x" }))],
  ])("does not trace %s results and still returns them", async (_l, raw) => {
    const { trace, agent } = await run(raw);
    expect(await call(agent)).toBe(raw);
    expect(trace).not.toHaveBeenCalled();
  });
});
