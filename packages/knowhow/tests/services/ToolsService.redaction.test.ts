import { ToolsService } from "../../src/services/Tools";
import { SecretRedactor } from "../../src/services/secrets/Redactor";
import { Tool, ToolCall } from "../../src/clients/types";

const SECRET = "fake-tool-secret-value-abcdef";

describe("ToolsService.callTool secret redaction", () => {
  const tool: Tool = {
    type: "function",
    function: {
      name: "execCommand",
      description: "run",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  };
  const call: ToolCall = {
    id: "call_1",
    type: "function",
    function: { name: "execCommand", arguments: JSON.stringify({ command: `curl -H "x: ${SECRET}"` }) },
  };

  const make = () => {
    const redactor = new SecretRedactor({ env: false, patterns: false });
    redactor.add("vault://tools/API_TOKEN", SECRET);
    const service = new ToolsService({ Secrets: { redactor } as any });
    service.addTool(tool);
    return { service, redactor };
  };

  it("runs with the real arguments but redacts the output", async () => {
    const { service } = make();
    const fn = jest.fn().mockResolvedValue(`env:\nAPI_TOKEN=${SECRET}\n`);
    service.setFunction("execCommand", fn);
    const res = await service.callTool(call);
    expect(fn.mock.calls[0][0].command).toContain(SECRET);
    expect(res.toolMessages[0].content).toBe("env:\nAPI_TOKEN=[REDACTED:vault://tools/API_TOKEN]\n");
    expect(JSON.stringify(res.functionResp)).not.toContain(SECRET);
    expect(res.functionArgs.command).toContain(SECRET);
  });

  it("redacts errors and objects", async () => {
    const { service } = make();
    service.setFunction("execCommand", jest.fn().mockRejectedValue(new Error(`failed with ${SECRET}`)));
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    const err = await service.callTool(call);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    log.mockRestore();
    expect(err.toolMessages[0].content).toBe("ERROR: failed with [REDACTED:vault://tools/API_TOKEN]");

    service.setFunction("execCommand", jest.fn().mockResolvedValue({ nested: { token: SECRET } }));
    const obj = await service.callTool(call);
    expect(obj.toolMessages[0].content).not.toContain(SECRET);
    expect(obj.functionResp).toEqual({ nested: { token: "[REDACTED:vault://tools/API_TOKEN]" } });
  });

  it("can be disabled", async () => {
    const { service, redactor } = make();
    redactor.setEnabled(false);
    service.setFunction("execCommand", jest.fn().mockResolvedValue(SECRET));
    const res = await service.callTool(call);
    expect(res.toolMessages[0].content).toBe(SECRET);
  });
});
