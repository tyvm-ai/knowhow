import fs from "fs";
import os from "os";
import path from "path";
import { SecretsService } from "../../../../src/services/secrets/SecretsService";
import { SecretRedactor } from "../../../../src/services/secrets/Redactor";
import { SESSION_ENV } from "../../../../src/services/secrets/session";
import { resolveSecretValue, resolveSecretValueWithSource } from "../../../../src/services/secrets/resolveKey";

describe("resolveSecretValue", () => {
  let dir: string;
  let secrets: SecretsService;
  let redactor: SecretRedactor;
  let prompts: number;
  const savedSession = process.env[SESSION_ENV];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-resolvekey-"));
    delete process.env[SESSION_ENV];
    prompts = 0;
    redactor = new SecretRedactor({ env: false, patterns: false });
    secrets = new SecretsService({
      redactor,
      vault: { dir, getPassphrase: async () => { prompts++; return "correct horse"; } },
    });
    await secrets.vault.writeGroup("tools", { GOOGLE_SEARCH_API_KEY: "vault-google-key-123456" });
    prompts = 0;
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedSession === undefined) delete process.env[SESSION_ENV];
    else process.env[SESSION_ENV] = savedSession;
  });

  it("prefers an explicit config ref, then env, then unlocked vault", async () => {
    const env = { GOOGLE_SEARCH_API_KEY: "env-google-key-123456" };
    // config refs go through the secrets service (env:// reads process.env)
    process.env.KNOWHOW_TEST_REF_KEY = "env-key-value-123456";
    try {
      expect(
        await resolveSecretValueWithSource("GOOGLE_SEARCH_API_KEY", { ref: "env://KNOWHOW_TEST_REF_KEY", secrets, env })
      ).toEqual({ value: "env-key-value-123456", source: "env://KNOWHOW_TEST_REF_KEY" });
      expect(
        await resolveSecretValueWithSource("GOOGLE_SEARCH_API_KEY", { ref: "vault://tools/GOOGLE_SEARCH_API_KEY", secrets, env })
      ).toEqual({ value: "vault-google-key-123456", source: "vault://tools/GOOGLE_SEARCH_API_KEY" });
    } finally {
      delete process.env.KNOWHOW_TEST_REF_KEY;
    }

    expect(await resolveSecretValueWithSource("GOOGLE_SEARCH_API_KEY", { secrets, env })).toEqual({
      value: "env-google-key-123456",
      source: "env://GOOGLE_SEARCH_API_KEY",
    });

    expect(await resolveSecretValueWithSource("GOOGLE_SEARCH_API_KEY", { secrets, env: {}, groups: ["tools"] })).toEqual({
      value: "vault-google-key-123456",
      source: "vault://tools/GOOGLE_SEARCH_API_KEY",
    });
    expect(prompts).toBe(0);
  });

  it("tries names in order and returns undefined when nothing is found", async () => {
    expect(await resolveSecretValue(["A_KEY", "B_KEY"], { secrets, env: { B_KEY: "second-value-123456" } })).toBe(
      "second-value-123456"
    );
    expect(await resolveSecretValue(["NOPE_KEY"], { secrets, env: {} })).toBeUndefined();
  });

  it("never prompts for locked groups", async () => {
    secrets.vault.lock();
    expect(await resolveSecretValue("GOOGLE_SEARCH_API_KEY", { secrets, env: {} })).toBeUndefined();
    expect(prompts).toBe(0);
  });

  it("can skip the vault", async () => {
    expect(await resolveSecretValue("GOOGLE_SEARCH_API_KEY", { secrets, env: {}, vault: false })).toBeUndefined();
  });

  it("registers resolved values with the redactor and never writes process.env", async () => {
    await resolveSecretValue("SOME_KEY", { secrets, env: { SOME_KEY: "env-only-value-987654" } });
    expect(redactor.redact("x env-only-value-987654")).toBe("x [REDACTED:env://SOME_KEY]");
    expect(process.env.SOME_KEY).toBeUndefined();
  });

  it("passes literal config values through", async () => {
    expect(await resolveSecretValueWithSource("X_KEY", { ref: "literal-config-value", secrets, env: {} })).toEqual({
      value: "literal-config-value",
      source: "config",
    });
  });
});
