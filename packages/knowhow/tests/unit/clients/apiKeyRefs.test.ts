import { AIClient } from "../../../src/clients/index";
import { HttpClient } from "../../../src/clients/http";
import { SecretsService } from "../../../src/services/secrets/SecretsService";

describe("ModelProvider apiKey / header references", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  const make = () => {
    const c = new AIClient();
    c.setSecrets(new SecretsService({ vault: { dir: "/nonexistent-knowhow-test" } }));
    return c;
  };

  it("resolves apiKey and header refs in memory without touching process.env", async () => {
    process.env.FAKE_PROVIDER_KEY = "fake-key";
    process.env.FAKE_HEADER = "fake-header";
    const c = make();
    const resolved = await c.resolveProviderSecrets({
      provider: "custom",
      url: "http://localhost:1",
      apiKey: "env://FAKE_PROVIDER_KEY",
      headers: { "X-Test": "env://FAKE_HEADER", "X-Plain": "literal" },
    });
    expect(resolved.apiKey).toBe("fake-key");
    expect(resolved.headers).toEqual({ "X-Test": "fake-header", "X-Plain": "literal" });
    expect(Object.keys(process.env).filter((k) => process.env[k] === "fake-key")).toEqual(["FAKE_PROVIDER_KEY"]);
  });

  it("returns entries without references unchanged", async () => {
    const entry = { provider: "openai", envKey: "OPENAI_API_KEY" };
    expect(await make().resolveProviderSecrets(entry)).toBe(entry);
  });

  it("apiKey takes precedence over envKey for clientClass providers", () => {
    delete process.env.OPENAI_API_KEY;
    const client = make().resolveClient({ provider: "openai", apiKey: "fake-direct" });
    expect(client).toBeTruthy();
  });

  it("sets Authorization for custom url providers", () => {
    const client = make().resolveClient({ provider: "custom", url: "http://localhost:1", apiKey: "fake-k" }) as HttpClient;
    expect((client as any).headers.Authorization).toBe("Bearer fake-k");
  });

  it("skips (warns, no crash) a provider whose apiKey ref is missing", async () => {
    delete process.env.FAKE_MISSING_KEY;
    const c = make();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    await c.registerModelProviders([{ provider: "custom-missing", url: "http://localhost:1", apiKey: "env://FAKE_MISSING_KEY" }]);
    expect(warn.mock.calls.some((args) => String(args[0]).includes("Skipping model provider 'custom-missing'"))).toBe(true);
    expect(c.clients["custom-missing"]).toBeUndefined();
    warn.mockRestore();
  });
});
