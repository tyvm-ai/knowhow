import fs from "fs";
import os from "os";
import path from "path";
import { AUTH_EXIT, resolveAuthToken } from "../../../src/commands/auth";
import { summarizeJwt, formatClaims } from "../../../src/auth/claims";
import { setJwtVaultForTests } from "../../../src/auth/jwtVault";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";

const makeJwt = (payload: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.SIGNATURE-PART`;

const nowSec = () => Math.floor(Date.now() / 1000);

describe("knowhow auth token / claims", () => {
  const originalCwd = process.cwd();
  const originalEnv = { ...process.env };
  let workDir: string;
  let vault: VaultProvider;

  const newVault = () =>
    new VaultProvider({ dir: path.join(workDir, "secrets"), getPassphrase: async () => "pw" });

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-auth-cmd-"));
    process.chdir(workDir);
    delete process.env.KNOWHOW_SECRETS_SESSION;
    delete process.env.KNOWHOW_JWT;
    delete process.env.KNOWHOW_API_URL;
    fs.mkdirSync(path.join(workDir, ".knowhow"));
    fs.writeFileSync(
      path.join(workDir, ".knowhow", "knowhow.json"),
      JSON.stringify({
        activeRemote: "dev",
        remotes: {
          origin: { name: "origin", apiUrl: "https://api.knowhow.tyvm.ai", jwtRef: "vault://knowhow/JWT_ORIGIN" },
          dev: { name: "dev", apiUrl: "https://api.dev.knowhow.tyvm.ai", jwtRef: "vault://knowhow/JWT_DEV" },
        },
      })
    );
    vault = newVault();
    setJwtVaultForTests(vault);
  });

  afterEach(() => {
    setJwtVaultForTests(undefined);
    process.chdir(originalCwd);
    process.env = { ...originalEnv };
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("summarizes claims without the token or signature", () => {
    const jwt = makeJwt({ orgId: "org-1", userId: "u-1", scopes: ["a", "b"], exp: nowSec() + 3600 });
    const text = formatClaims(summarizeJwt(jwt)!).join("\n");
    expect(text).toContain("org-1");
    expect(text).toContain("u-1");
    expect(text).toContain("a, b");
    expect(text).not.toContain("SIGNATURE-PART");
    expect(text).not.toContain(jwt);
  });

  it("flags expired tokens and a missing org", () => {
    const c = summarizeJwt(makeJwt({ userId: "u", exp: nowSec() - 10 }))!;
    expect(c.expired).toBe(true);
    expect(c.org).toBeUndefined();
    expect(formatClaims(c).join("\n")).toMatch(/org:\s+\(none\)/);
    expect(formatClaims(c).join("\n")).toContain("EXPIRED");
    expect(summarizeJwt("not-a-jwt")).toBeUndefined();
  });

  it("reads the active remote, --remote dev and prod (alias of origin) from the vault", async () => {
    await vault.setMany("knowhow", { JWT_DEV: "dev-token", JWT_ORIGIN: "prod-token", JWT_PERSONAL: "personal-token" });
    expect((await resolveAuthToken({})).jwt).toBe("dev-token");
    expect((await resolveAuthToken({ remote: "dev" })).jwt).toBe("dev-token");
    expect((await resolveAuthToken({ remote: "prod" })).jwt).toBe("prod-token");
    // unknown remote name → bare vault entry (personal org)
    expect((await resolveAuthToken({ remote: "personal" })).jwt).toBe("personal-token");
    expect((await resolveAuthToken({ ref: "vault://knowhow/JWT_ORIGIN" })).jwt).toBe("prod-token");
  });

  it("KNOWHOW_JWT wins only when no --remote is requested", async () => {
    await vault.setMany("knowhow", { JWT_DEV: "dev-token" });
    process.env.KNOWHOW_JWT = "env-token";
    expect(await resolveAuthToken({})).toEqual({ jwt: "env-token", source: "KNOWHOW_JWT" });
    expect((await resolveAuthToken({ remote: "dev" })).jwt).toBe("dev-token");
  });

  it("reports not-logged-in with its own exit code", async () => {
    await vault.setMany("knowhow", { JWT_DEV: "dev-token" });
    await expect(resolveAuthToken({ remote: "prod" })).rejects.toMatchObject({
      code: AUTH_EXIT.NOT_LOGGED_IN,
      message: expect.stringContaining("knowhow login --remote prod"),
    });
  });

  it("reports a locked vault with its own exit code and the unlock command", async () => {
    await vault.setMany("knowhow", { JWT_DEV: "dev-token" });
    delete process.env.KNOWHOW_SECRETS_SESSION;
    setJwtVaultForTests(
      new VaultProvider({
        dir: path.join(workDir, "secrets"),
        getPassphrase: async () => {
          throw new Error("No TTY available");
        },
      })
    );
    await expect(resolveAuthToken({ remote: "dev" })).rejects.toMatchObject({
      code: AUTH_EXIT.LOCKED,
      message: expect.stringContaining("secrets unlock knowhow"),
    });
  });

  it("rejects a --ref that is not a vault reference", async () => {
    await expect(resolveAuthToken({ ref: ".knowhow/.jwt" })).rejects.toMatchObject({ code: AUTH_EXIT.ERROR });
  });
});
