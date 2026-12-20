import { ToolsService } from "@tyvm/knowhow/sdk";
import { installVoiceTeamTools, VoiceTeamControls } from "../src/voiceTeamTools";

const NAMES = ["voiceFast", "voiceCommands", "voiceEngineer", "voiceStatus", "voiceCancel"];

function controls(): jest.Mocked<VoiceTeamControls> {
  return {
    fast: jest.fn(async (p: string) => `fast:${p}`),
    commands: jest.fn((q: string, offset: number) => `${q}:${offset}`),
    engineer: jest.fn(async (r: string) => `eng:${r}`),
    status: jest.fn(() => "idle"),
    cancel: jest.fn(async () => "cancelled"),
  };
}

const call = (tools: any, name: string, args: any) =>
  tools.callTool({ id: "1", type: "function", function: { name, arguments: JSON.stringify(args) } }, tools.getToolNames());

describe("installVoiceTeamTools", () => {
  it("registers callable tools that route to the controls", async () => {
    const shared = new ToolsService();
    const agent: any = { tools: shared };
    const c = controls();
    installVoiceTeamTools(agent, c);
    expect(agent.tools.getToolNames()).toEqual(expect.arrayContaining(NAMES));
    const r = await call(agent.tools, "voiceFast", { phrase: "scroll down" });
    expect(c.fast).toHaveBeenCalledWith("scroll down");
    expect(JSON.stringify(r)).toContain("fast:scroll down");
    await call(agent.tools, "voiceCommands", { query: "monitor" });
    expect(c.commands).toHaveBeenCalledWith("monitor", 0);
    await call(agent.tools, "voiceEngineer", { request: "build it" });
    expect(c.engineer).toHaveBeenCalledWith("build it");
    await call(agent.tools, "voiceStatus", {});
    expect(c.status).toHaveBeenCalled();
    await call(agent.tools, "voiceCancel", {});
    expect(c.cancel).toHaveBeenCalled();
  });

  it("does not leak controls into the shared tools service or other agents", () => {
    const shared = new ToolsService();
    const a: any = { tools: shared };
    const other: any = { tools: shared };
    installVoiceTeamTools(a, controls());
    expect(a.tools).not.toBe(shared);
    expect(shared.getToolNames()).toEqual([]);
    expect(shared.getFunctionNames()).toEqual([]);
    expect(other.tools.getToolNames()).toEqual([]);
  });

  it("scopes two sessions independently", async () => {
    const shared = new ToolsService();
    const a: any = { tools: shared };
    const b: any = { tools: shared };
    const ca = controls();
    const cb = controls();
    installVoiceTeamTools(a, ca);
    installVoiceTeamTools(b, cb);
    await call(a.tools, "voiceStatus", {});
    expect(ca.status).toHaveBeenCalledTimes(1);
    expect(cb.status).not.toHaveBeenCalled();
  });

  it("rejects blank params and agents without tools", async () => {
    const agent: any = { tools: new ToolsService() };
    installVoiceTeamTools(agent, controls());
    const c = controls();
    installVoiceTeamTools(agent, c);
    const r: any = await call(agent.tools, "voiceFast", { phrase: " " });
    expect(JSON.stringify(r.toolMessages)).toMatch(/phrase is required/);
    expect(c.fast).not.toHaveBeenCalled();
    expect(() => installVoiceTeamTools({}, controls())).toThrow();
  });

  it("describes fast as exact-phrase/explicit-mode and engineer as delegate/feedback", () => {
    const agent: any = { tools: new ToolsService() };
    installVoiceTeamTools(agent, controls());
    const d = (n: string) => agent.tools.getTool(n).function.description;
    expect(d("voiceFast")).toMatch(/EXACTLY[\s\S]*ONLY when the user explicitly/);
    expect(d("voiceEngineer")).toMatch(/Delegate[\s\S]*feedback/);
  });

  it("works as an AgentService configure hook shape (idempotent re-install)", async () => {
    const agent: any = { tools: new ToolsService() };
    const configure = (a: any) => installVoiceTeamTools(a, c2);
    const c1 = controls();
    const c2 = controls();
    installVoiceTeamTools(agent, c1);
    const scoped = agent.tools;
    configure(agent);
    expect(agent.tools).toBe(scoped);
    expect(agent.tools.getToolNames().filter((n: string) => n === "voiceFast")).toHaveLength(1);
    await call(agent.tools, "voiceStatus", {});
    expect(c2.status).toHaveBeenCalled();
  });
});
