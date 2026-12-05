import { SecretsService } from "../../../../src/services/secrets/SecretsService";
import { pushSecret, RemoteSecretsApi, RemoteSecretExistsError, defaultRemoteName } from "../../../../src/services/secrets/remote";

describe("secrets push", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  const api = (existing: { id: string; name: string }[] = []) => {
    const calls: any[] = [];
    const impl: RemoteSecretsApi = {
      list: jest.fn(async (scope) => { calls.push(["list", scope]); return existing; }),
      create: jest.fn(async (scope, name, value) => { calls.push(["create", scope, name, value]); return { id: "new-id" }; }),
      update: jest.fn(async (scope, id, value) => { calls.push(["update", scope, id, value]); }),
    };
    return { impl, calls };
  };

  it("derives the remote name from the reference", () => {
    expect(defaultRemoteName("vault://ai/OPENAI_API_KEY")).toBe("OPENAI_API_KEY");
    expect(defaultRemoteName("env://FOO")).toBe("FOO");
  });

  it("creates a new remote secret", async () => {
    process.env.FAKE_PUSH = "fake-value";
    const { impl, calls } = api();
    const r = await pushSecret({ secrets: new SecretsService(), api: impl, ref: "env://FAKE_PUSH" });
    expect(r).toMatchObject({ action: "created", name: "FAKE_PUSH", scope: "org" });
    expect(calls).toContainEqual(["create", "org", "FAKE_PUSH", "fake-value"]);
  });

  it("refuses to overwrite without force", async () => {
    process.env.FAKE_PUSH = "fake-value";
    const { impl } = api([{ id: "s1", name: "REMOTE" }]);
    await expect(
      pushSecret({ secrets: new SecretsService(), api: impl, ref: "env://FAKE_PUSH", name: "REMOTE" })
    ).rejects.toBeInstanceOf(RemoteSecretExistsError);
    expect(impl.update).not.toHaveBeenCalled();
    expect(impl.create).not.toHaveBeenCalled();
  });

  it("overwrites with force via update, user scope", async () => {
    process.env.FAKE_PUSH = "fake-value";
    const { impl, calls } = api([{ id: "s1", name: "REMOTE" }]);
    const r = await pushSecret({
      secrets: new SecretsService(), api: impl, ref: "env://FAKE_PUSH", name: "REMOTE", force: true, scope: "user",
    });
    expect(r.action).toBe("updated");
    expect(calls).toContainEqual(["list", "user"]);
    expect(calls).toContainEqual(["update", "user", "s1", "fake-value"]);
  });

  it("fails before calling the API when the local secret is missing", async () => {
    delete process.env.FAKE_PUSH_MISSING;
    const { impl } = api();
    await expect(
      pushSecret({ secrets: new SecretsService(), api: impl, ref: "env://FAKE_PUSH_MISSING" })
    ).rejects.toThrow(/Missing secret/);
    expect(impl.list).not.toHaveBeenCalled();
  });
});
