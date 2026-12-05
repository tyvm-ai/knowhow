import { SecretRedactionProcessor } from "../../src/processors/SecretRedactionProcessor";
import { SecretRedactor } from "../../src/services/secrets/Redactor";
import { MessageProcessor } from "../../src/services/MessageProcessor";
import { Message } from "../../src/clients/types";

const SECRET = "fake-processor-secret-123456";

describe("SecretRedactionProcessor", () => {
  const make = () => {
    const r = new SecretRedactor({ env: false, patterns: false });
    r.add("vault://ai/KEY", SECRET);
    return { r, p: new SecretRedactionProcessor(r) };
  };

  it("redacts every message in place", async () => {
    const { p } = make();
    const messages: Message[] = [
      { role: "user", content: `use ${SECRET}` },
      { role: "tool", tool_call_id: "1", content: `out ${SECRET}` } as any,
    ];
    await p.createProcessor()(messages, messages);
    expect(messages[0].content).toBe("use [REDACTED:vault://ai/KEY]");
    expect((messages[1] as any).content).toBe("out [REDACTED:vault://ai/KEY]");
  });

  it("leaves pending tool calls untouched so tools run with the real arguments", async () => {
    const { p } = make();
    const args = JSON.stringify({ command: `echo ${SECRET}` });
    const messages: Message[] = [
      { role: "user", content: `earlier ${SECRET}` },
      {
        role: "assistant",
        content: `calling with ${SECRET}`,
        tool_calls: [{ id: "1", type: "function", function: { name: "execCommand", arguments: args } }],
      },
    ];
    await p.createProcessor({ skipPendingToolCalls: true })(messages, messages);
    expect(messages[0].content).toBe("earlier [REDACTED:vault://ai/KEY]");
    expect(messages[1].content).toBe("calling with [REDACTED:vault://ai/KEY]");
    expect(messages[1].tool_calls![0].function.arguments).toBe(args);

    // later stages redact the executed call in the transcript
    await p.createProcessor()(messages, messages);
    expect(messages[1].tool_calls![0].function.arguments).not.toContain(SECRET);
  });

  it("does nothing when disabled", async () => {
    const { r, p } = make();
    r.setEnabled(false);
    const messages: Message[] = [{ role: "user", content: SECRET }];
    await p.createProcessor()(messages, messages);
    expect(messages[0].content).toBe(SECRET);
  });

  it("works through the MessageProcessor pipeline", async () => {
    const { p } = make();
    const mp = new MessageProcessor();
    mp.registerProcessor("pre_call", p.createProcessor(), 1000);
    const out = await mp.processMessages([{ role: "user", content: `x ${SECRET}` }], "pre_call");
    expect(out[0].content).toBe("x [REDACTED:vault://ai/KEY]");
  });
});
