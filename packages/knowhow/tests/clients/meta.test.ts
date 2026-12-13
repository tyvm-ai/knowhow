import http from "../../src/utils/http";
import { GenericMetaClient } from "../../src/clients/meta";
import { MetaModels, MetaTextPricing } from "../../src/clients/pricing/meta";
import { getModelContextLimit } from "../../src/clients/contextLimits";

describe("GenericMetaClient", () => {
  const client = new GenericMetaClient("test-key");

  afterEach(() => jest.restoreAllMocks());

  it("has pricing + 1M context for every Muse text model", () => {
    for (const id of Object.values(MetaModels)) {
      expect(MetaTextPricing[id]).toBeDefined();
      expect(getModelContextLimit(id)).toBe(1_048_576);
    }
  });

  it("clamps reasoning effort to the model's supported levels", () => {
    expect(client.resolveReasoningEffort("muse-spark-1.3", "none")).toBe(
      "minimal"
    );
    expect(client.resolveReasoningEffort("muse-spark-1.3", "max")).toBe("max");
    expect(
      client.resolveReasoningEffort("muse-spark-1.3-contributor", "max")
    ).toBe("xhigh");
    expect(client.resolveReasoningEffort("muse-spark-1.1", "high")).toBe(
      "high"
    );
    expect(client.resolveReasoningEffort("unknown-model", "none")).toBe("none");
  });

  it("bills muse-ember-1.0 at long-context rates above 200K input", () => {
    const short = client.calculateCost("muse-ember-1.0", {
      prompt_tokens: 100_000,
      completion_tokens: 10_000,
    } as any);
    expect(short).toBeCloseTo((100_000 * 0.1 + 10_000 * 0.5) / 1e6, 10);
    const long = client.calculateCost("muse-ember-1.0", {
      prompt_tokens: 300_000,
      completion_tokens: 1_000,
    } as any);
    expect(long).toBeCloseTo((300_000 * 0.3 + 1_000 * 1.5) / 1e6, 10);
  });

  it("never sends knowhow-internal options; maps cache_key → prompt_cache_key", async () => {
    const post = jest.spyOn(http, "post").mockResolvedValue({
      status: 200,
      headers: {},
      data: {
        model: "muse-spark-1.3",
        choices: [{ message: { role: "assistant", content: "OK" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    } as any);

    await client.createChatCompletion({
      model: "muse-spark-1.3",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "none",
      cache_key: "abc123",
      long_ttl_cache: true,
      reasoning_summary: "auto",
    } as any);

    const body = post.mock.calls[0][1] as Record<string, unknown>;
    expect(body.cache_key).toBeUndefined();
    expect(body.long_ttl_cache).toBeUndefined();
    expect(body.reasoning_summary).toBeUndefined();
    expect(body.prompt_cache_key).toBe("abc123");
    expect(body.reasoning_effort).toBe("minimal");
  });
});
