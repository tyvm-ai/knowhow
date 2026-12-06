import fs from "fs";
import os from "os";
import path from "path";
import {
  jwtRefForApi,
  loadJwtForApiSync,
  loadJwtFromRef,
  sanitizeJwt,
  storeJwtForApi,
  tryLoadJwtForApiSync,
} from "../../../src/auth/jwtStore";
import { setJwtVaultForTests, VaultLockedError, jwtSecretName } from "../../../src/auth/jwtVault";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";

describe("vault-backed JWT storage", () => {
  const originalCwd = process.cwd();
  const originalEnv = { ...process.env };
  let workDir: string;
  let vault: VaultProvider;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-jwt-store-"));
    process.chdir(workDir);
    delete process.env.KNOWHOW_SECRETS_SESSION;
    vault = new VaultProvider({
      dir: path.join(workDir, "secrets"),
      getPassphrase: async () => "test-passphrase",
    });
    setJwtVaultForTests(vault);
  });

  afterEach(() => {
    setJwtVaultForTests(undefined);
    process.chdir(originalCwd);
    process.env = { ...originalEnv };
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("derives readable refs per environment", () => {
    expect(jwtRefForApi("https://api.knowhow.tyvm.ai")).toBe("vault://knowhow/JWT_ORIGIN");
    expect(jwtRefForApi("https://api.dev.knowhow.tyvm.ai")).toBe("vault://knowhow/JWT_DEV");
    expect(jwtRefForApi("http://localhost:4000")).toBe("vault://knowhow/JWT_LOCAL");
    expect(jwtSecretName("my-org.2")).toBe("JWT_MY_ORG_2");
  });

  it("keeps tokens for each API environment independent and never writes .jwt files", async () => {
    await storeJwtForApi("prod-token", "https://api.knowhow.tyvm.ai");
    await storeJwtForApi("dev-token", "https://api.dev.knowhow.tyvm.ai");
    await storeJwtForApi("local-token", "http://localhost:4000");

    expect(loadJwtForApiSync("https://api.knowhow.tyvm.ai")).toBe("prod-token");
    expect(loadJwtForApiSync("https://api.dev.knowhow.tyvm.ai")).toBe("dev-token");
    expect(loadJwtForApiSync("http://localhost:4000")).toBe("local-token");
    expect(fs.existsSync(path.join(workDir, ".knowhow"))).toBe(false);
  });

  it("does not leave the token in plaintext inside the secrets dir", async () => {
    await storeJwtForApi("super-secret-token-value", "https://api.dev.knowhow.tyvm.ai");
    const files: string[] = [];
    const walk = (d: string) =>
      fs.readdirSync(d, { withFileTypes: true }).forEach((e) =>
        e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))
      );
    walk(path.join(workDir, "secrets"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(fs.readFileSync(f, "utf8")).not.toContain("super-secret-token-value");
  });

  it("returns an empty token when nothing is stored yet", async () => {
    expect(loadJwtForApiSync("https://api.dev.knowhow.tyvm.ai")).toBe("");
    expect(await loadJwtFromRef("vault://knowhow/JWT_DEV")).toBe("");
  });

  it("throws VaultLockedError synchronously when the group is locked, tryLoad returns empty", async () => {
    await storeJwtForApi("dev-token", "https://api.dev.knowhow.tyvm.ai");
    // A fresh provider with no session handle has no key: locked.
    delete process.env.KNOWHOW_SECRETS_SESSION;
    setJwtVaultForTests(
      new VaultProvider({ dir: path.join(workDir, "secrets"), getPassphrase: async () => "x" })
    );
    expect(() => loadJwtForApiSync("https://api.dev.knowhow.tyvm.ai")).toThrow(VaultLockedError);
    expect(() => loadJwtForApiSync("https://api.dev.knowhow.tyvm.ai")).toThrow(
      /knowhow secrets unlock knowhow/
    );
    expect(tryLoadJwtForApiSync("https://api.dev.knowhow.tyvm.ai")).toBe("");
  });

  it("maps a missing TTY to a locked-vault error telling the user how to unlock", async () => {
    await storeJwtForApi("dev-token", "https://api.dev.knowhow.tyvm.ai");
    delete process.env.KNOWHOW_SECRETS_SESSION;
    setJwtVaultForTests(
      new VaultProvider({
        dir: path.join(workDir, "secrets"),
        getPassphrase: async () => {
          throw new Error("No TTY available to prompt for the passphrase");
        },
      })
    );
    await expect(loadJwtFromRef("vault://knowhow/JWT_DEV")).rejects.toThrow(/secrets unlock knowhow/);
  });

  it("stores a sanitized token", async () => {
    await storeJwtForApi("-n abc.def.ghi\n", "http://localhost:4000");
    expect(loadJwtForApiSync("http://localhost:4000")).toBe("abc.def.ghi");
  });
});

describe("sanitizeJwt", () => {
  it("trims whitespace and newlines", () => {
    expect(sanitizeJwt("  abc.def.ghi\n")).toBe("abc.def.ghi");
  });

  it("strips a stray leading -n left by `echo -n`", () => {
    expect(sanitizeJwt("-n abc.def.ghi\n")).toBe("abc.def.ghi");
  });

  it("strips wrapping quotes and a Bearer prefix", () => {
    expect(sanitizeJwt('"abc.def.ghi"')).toBe("abc.def.ghi");
    expect(sanitizeJwt("Bearer abc.def.ghi")).toBe("abc.def.ghi");
  });

  it("leaves a clean token untouched and tolerates empty input", () => {
    expect(sanitizeJwt("abc.def.ghi")).toBe("abc.def.ghi");
    expect(sanitizeJwt(undefined)).toBe("");
  });
});
