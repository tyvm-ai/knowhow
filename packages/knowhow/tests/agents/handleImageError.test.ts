import { BaseAgent } from "../../src/agents/base/base";
import { LazyToolsService } from "../../src/services/LazyToolsService";
import { getModelInfo } from "../../src/clients/pricing/modelInfo";
import { ProviderError } from "../../src/clients/errors";

class TestAgent extends BaseAgent {
  name = "TestAgent";
  description = "test";
  async getInitialMessages(): Promise<any[]> {
    return [];
  }
}

const imageError = () =>
  new ProviderError({
    kind: "invalid_image",
    provider: "anthropic",
    status: 400,
    message: "400 Could not process image",
    providerMessage: "Could not process image",
  });

const url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("BaseAgent.handleImageError", () => {
  const events: any = { setListener: () => {}, emit: () => {}, on: () => {} };
  const make = (client: any = {}) => {
    const agent = new TestAgent({
      Clients: {
        clients: { anthropic: client },
        getClient: () => ({ client }),
        getModelInfo: (provider: string, m: string) => getModelInfo(m, provider),
      } as any,
      Events: events,
      Tools: new LazyToolsService(),
    } as any);
    agent.setProvider("anthropic");
    return agent;
  };
  const messages: any[] = [
    { role: "user", content: [{ type: "image_url", image_url: { url } }] },
    { role: "tool", tool_call_id: "t", content: JSON.stringify({ type: "image_url", image_url: { url } }) },
  ];

  it("returns undefined for non-image errors", () => {
    expect(make().handleImageError(new Error("500 boom"), messages)).toBeUndefined();
    // Raw provider text is not string-matched by the agent; clients normalize it.
    expect(
      make().handleImageError(new Error("400 Could not process image"), messages)
    ).toBeUndefined();
  });

  it("strips the newest image first, then all, then gives up", () => {
    const agent = make();
    const first = agent.handleImageError(imageError(), messages)!;
    expect(first[1].content).toContain("[Image removed:");
    expect(first[0]).toBe(messages[0]);

    const second = agent.handleImageError(imageError(), first)!;
    expect(JSON.stringify(second)).not.toContain("data:image");

    expect(agent.handleImageError(imageError(), messages)).toBeUndefined();
  });

  it("recovers inside call() and retries with the image removed", async () => {
    const seen: any[] = [];
    const client = {
      createChatCompletion: jest.fn(async (opts: any) => {
        seen.push(opts.messages);
        if (seen.length === 1) throw imageError();
        return {
          choices: [{ message: { role: "assistant", content: "done", tool_calls: [] } }],
          usd_cost: 0,
        };
      }),
    };
    const agent = make(client);
    agent.setClient(client as any);
    agent.setModel("claude-haiku-4-5");
    jest.spyOn(agent as any, "log").mockImplementation(() => {});
    jest.spyOn(agent as any, "selectHealthyModel").mockResolvedValue(undefined);
    await agent.call("go", messages);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(seen[1])).not.toContain('\\"image_url\\"');
    expect(JSON.stringify(seen[1])).toContain("Image removed");
  });
});
