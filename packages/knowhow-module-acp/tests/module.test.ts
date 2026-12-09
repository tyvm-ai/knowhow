import { Command } from "commander";
import { createExternalAgent, listExternalRuntimes, unregisterExternalRuntime } from "@tyvm/knowhow/sdk";
import acpModule, { AcpAgent, ACP_RUNTIME_NAMES } from "../src";

describe("knowhow-module-acp register()", () => {
  beforeEach(() => {
    for (const name of ACP_RUNTIME_NAMES) unregisterExternalRuntime(name);
  });

  it("explains how to enable ACP runtimes when the module isn't loaded", () => {
    expect(listExternalRuntimes()).toEqual(["claude-code"]);
    expect(() => createExternalAgent({ name: "C", runtime: "codex", instructions: "" } as any)).toThrow(
      /@tyvm\/knowhow-module-acp/
    );
  });

  it("adds the `acp` command and the ACP runtimes, idempotently", async () => {
    const program = new Command();
    await acpModule.register!({ config: {} as any, context: { Program: program } } as any);
    await acpModule.register!({ config: {} as any, context: { Program: program } } as any);
    await acpModule.init({ config: {} as any, context: { Program: program } } as any);

    const acp = program.commands.filter((c) => c.name() === "acp");
    expect(acp).toHaveLength(1);
    expect(acp[0].options.map((o) => o.long)).toEqual(["--agent", "--model", "--provider"]);

    expect(listExternalRuntimes().sort()).toEqual(["acp", "claude-code", "claude-code-acp", "codex", "gemini"]);
    const agent = createExternalAgent({ name: "G", runtime: "gemini", instructions: "" } as any);
    expect(agent).toBeInstanceOf(AcpAgent);
    // core runtime untouched
    expect(createExternalAgent({ name: "X", instructions: "" } as any)).toBeUndefined();
  });

  it("registers without a Program (service-only pass)", async () => {
    await acpModule.register!({ config: {} as any, context: {} } as any);
    expect(listExternalRuntimes()).toEqual(expect.arrayContaining(ACP_RUNTIME_NAMES));
  });
});
