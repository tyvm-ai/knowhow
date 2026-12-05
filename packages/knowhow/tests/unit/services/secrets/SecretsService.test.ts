import fs from "fs";
import os from "os";
import path from "path";
import { SecretsService } from "../../../../src/services/secrets/SecretsService";
import { VaultProvider } from "../../../../src/services/secrets/providers/VaultProvider";
import { SESSION_ENV } from "../../../../src/services/secrets/session";
import { CredentialProvider } from "../../../../src/services/secrets/types";

describe("SecretsService", () => {
  let dir: string;
  let passphrase: string;
  let prompts: number;
  const saved = { ...process.env };

  const make = () =>
    new SecretsService({
      vault: { dir, getPassphrase: async () => { prompts++; return passphrase; } },
    });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-secrets-"));
    passphrase = "correct horse";
    prompts = 0;
    delete process.env[SESSION_ENV];
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
  });

  it("passes through non-reference values and unknown schemes", async () => {
    const s = make();
    expect(await s.resolve("plain")).toBe("plain");
    expect(await s.resolve("https://example.com")).toBe("https://example.com");
    expect(s.isRef("https://example.com")).toBe(false);
    expect(s.isRef("env://X")).toBe(true);
  });

  it("resolves env:// and file:// references", async () => {
    process.env.TEST_SECRET_X = "from-env";
    const file = path.join(dir, "token.txt");
    fs.writeFileSync(file, "from-file\n");
    const s = make();
    expect(await s.resolveRecord({ A: "env://TEST_SECRET_X", B: `file://${file}`, C: "lit" })).toEqual({
      A: "from-env",
      B: "from-file",
      C: "lit",
    });
  });

  it("batches references per provider", async () => {
    const s = new SecretsService({ builtins: false });
    const provider: CredentialProvider = {
      scheme: "test",
      resolveMany: jest.fn(async (refs) => Object.fromEntries(refs.map((r) => [r.raw, r.path.toUpperCase()]))),
    };
    s.register(provider);
    expect(await s.resolveMany(["test://a", "x", "test://b"])).toEqual(["A", "x", "B"]);
    expect(provider.resolveMany).toHaveBeenCalledTimes(1);
  });

  it("throws a helpful error for missing vault secrets", async () => {
    const s = make();
    await s.vault.set("ai/OPENAI_API_KEY", "sk-1");
    await expect(s.resolve("vault://ai/OTHER")).rejects.toThrow(/knowhow secrets set ai\/OTHER/);
  });

  it("round-trips the vault and never stores plaintext", async () => {
    const s = make();
    await s.vault.setMany("ai", { OPENAI_API_KEY: "sk-plaintext-123", ANTHROPIC_API_KEY: "ak-456" });
    const raw = fs.readFileSync(path.join(dir, "vault", "ai.enc"), "utf8");
    expect(raw).not.toContain("sk-plaintext-123");
    const fresh = make();
    expect(await fresh.resolve("secret://ai/OPENAI_API_KEY")).toBe("sk-plaintext-123");
    expect(await fresh.vault.list()).toEqual(["ai/ANTHROPIC_API_KEY", "ai/OPENAI_API_KEY"]);
    expect(await fresh.vault.delete("ai/ANTHROPIC_API_KEY")).toBe(true);
    expect(await fresh.vault.list("ai/")).toEqual(["ai/OPENAI_API_KEY"]);
  });

  it("rejects a wrong passphrase", async () => {
    await make().vault.set("ai/K", "v");
    delete process.env[SESSION_ENV];
    passphrase = "wrong";
    await expect(make().resolve("vault://ai/K")).rejects.toThrow(/Wrong passphrase/);
  });

  it("session groups unlock once and share via KNOWHOW_SECRETS_SESSION (child agents)", async () => {
    await make().vault.set("ai/K", "v");
    expect(process.env[SESSION_ENV]).toMatch(/^[a-f0-9]{16}\.[a-f0-9]{64}$/);
    prompts = 0;
    passphrase = "wrong"; // a child process must not need the passphrase
    expect(await make().resolve("vault://ai/K")).toBe("v");
    expect(prompts).toBe(0);
  });

  it("always groups prompt on every use and are never cached", async () => {
    const s = make();
    s.vault.setGroup("chain", { unlock: "always" });
    await s.vault.set("chain/PRIVATE_KEY", "0xabc");
    expect(process.env[SESSION_ENV]).toBeUndefined();
    prompts = 0;
    expect(await s.resolve("vault://chain/PRIVATE_KEY")).toBe("0xabc");
    expect(await s.resolve("vault://chain/PRIVATE_KEY")).toBe("0xabc");
    expect(prompts).toBe(2);
  });

  it("exports and imports encrypted backups", async () => {
    const s = make();
    await s.vault.setMany("ai", { K: "v1" });
    const bundle = s.vault.exportBundle();
    expect(JSON.stringify(bundle)).not.toContain("v1");

    const other = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-secrets-"));
    try {
      delete process.env[SESSION_ENV];
      const restored = new VaultProvider({ dir: other, getPassphrase: async () => passphrase });
      expect(await restored.importBundle(JSON.parse(JSON.stringify(bundle)))).toEqual([
        { group: "ai", action: "created" },
      ]);
      expect(await restored.readGroup("ai")).toEqual({ K: "v1" });
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
