import fs from "fs";
import os from "os";
import path from "path";
import {
  jwtRefForApi,
  loadJwtForApi,
  loadJwtForApiSync,
  loadJwtForRemote,
  loadJwtFromRef,
  sanitizeJwt,
  storeJwtForApi,
  tryLoadJwtForApiSync,
} from "../../../src/auth/jwtStore";
import {
  setJwtVaultForTests,
  VaultLockedError,
  jwtSecretName,
  jwtScopedRef,
  jwtScopedSecretName,
} from "../../../src/auth/jwtVault";

const PROD = "https://api.knowhow.tyvm.ai";
const ORG_A = "50175dca-32e6-4e2e-a43f-310fca5739bb";
const ORG_B = "8c007a71-0000-0000-0000-000000000000";
function fakeJwt(claims: Record<string, unknown>) {
  return [
    Buffer.from('{"alg":"none"}').toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "sig",
  ].join(".");
}
function writeProjectConfig(dir: string, orgId: string) {
  fs.mkdirSync(path.join(dir, ".knowhow"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".knowhow", "knowhow.json"),
    JSON.stringify({ remotes: { origin: { name: "origin", apiUrl: PROD, orgId } } })
  );
}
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

  it("never prompts for a background ({ prompt: false }) write when the group is locked or missing", async () => {
    const getPassphrase = jest.fn(async () => "test-passphrase");
    setJwtVaultForTests(new VaultProvider({ dir: path.join(workDir, "secrets"), getPassphrase }));
    // Missing group: no "New passphrase" prompt, no group created.
    await expect(storeJwtForApi("bg-token", PROD, undefined, { prompt: false })).rejects.toThrow(VaultLockedError);
    expect(getPassphrase).not.toHaveBeenCalled();

    await storeJwtForApi("fg-token", PROD); // foreground write creates the group (prompts)
    // Fresh process view: the group exists but is locked.
    delete process.env.KNOWHOW_SECRETS_SESSION;
    const locked = jest.fn(async () => "test-passphrase");
    setJwtVaultForTests(new VaultProvider({ dir: path.join(workDir, "secrets"), getPassphrase: locked }));
    await expect(storeJwtForApi("bg-token", PROD, undefined, { prompt: false })).rejects.toThrow(VaultLockedError);
    expect(locked).not.toHaveBeenCalled();
  });

  it("writes in the background ({ prompt: false }) when the group is already unlocked", async () => {
    await storeJwtForApi("fg-token", PROD);
    await storeJwtForApi("bg-token", PROD, undefined, { prompt: false });
    expect(loadJwtForApiSync(PROD)).toBe("bg-token");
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

  it("names scoped entries by API host + org", () => {
    expect(jwtScopedSecretName(PROD, ORG_A)).toBe("JWT_API_KNOWHOW_TYVM_AI_50175DCA_32E6_4E2E_A43F_310FCA5739BB");
    expect(jwtScopedSecretName("http://localhost:4000/", "o1")).toBe("JWT_LOCALHOST_4000_O1");
    expect(jwtRefForApi(PROD, ORG_A)).toBe(jwtScopedRef(PROD, ORG_A));
  });

  it("stores two orgs on the same server in separate entries (by the token's own org claim)", async () => {
    const a = fakeJwt({ org: ORG_A, tag: "a" });
    const b = fakeJwt({ org: ORG_B, tag: "b" });
    expect(await storeJwtForApi(a, PROD)).toBe(jwtScopedRef(PROD, ORG_A));
    expect(await storeJwtForApi(b, PROD)).toBe(jwtScopedRef(PROD, ORG_B));

    expect(loadJwtForApiSync(PROD, undefined, ORG_A)).toBe(a);
    expect(loadJwtForApiSync(PROD, undefined, ORG_B)).toBe(b);
    expect(await loadJwtForApi(PROD, ORG_A)).toBe(a);
    // Storing org B never touched the legacy shared entry either.
    expect(await loadJwtFromRef("vault://knowhow/JWT_ORIGIN")).toBe("");
  });

  it("two projects with the same remote name but different orgs read different tokens", async () => {
    const a = fakeJwt({ org: ORG_A });
    const b = fakeJwt({ org: ORG_B });
    await storeJwtForApi(a, PROD);
    await storeJwtForApi(b, PROD);

    const projA = path.join(workDir, "projA");
    const projB = path.join(workDir, "projB");
    writeProjectConfig(projA, ORG_A);
    writeProjectConfig(projB, ORG_B);

    process.chdir(projA);
    expect(loadJwtForApiSync(PROD)).toBe(a);
    expect((await loadJwtForRemote({ name: "origin", apiUrl: PROD, orgId: ORG_A })).jwt).toBe(a);
    process.chdir(projB);
    expect(loadJwtForApiSync(PROD)).toBe(b);
    expect((await loadJwtForRemote({ name: "origin", apiUrl: PROD, orgId: ORG_B })).jwt).toBe(b);
  });

  it("uses a legacy JWT_ORIGIN only when its org claim matches, never another org's", async () => {
    const foreign = fakeJwt({ org: ORG_B });
    await storeJwtForApi(foreign, PROD, "vault://knowhow/JWT_ORIGIN");

    writeProjectConfig(workDir, ORG_A);
    expect(loadJwtForApiSync(PROD)).toBe("");
    expect(await loadJwtForApi(PROD)).toBe("");
    expect((await loadJwtForRemote({ name: "origin", apiUrl: PROD, orgId: ORG_A })).jwt).toBe("");

    const mine = fakeJwt({ org: ORG_A });
    await storeJwtForApi(mine, PROD, "vault://knowhow/JWT_ORIGIN");
    expect(loadJwtForApiSync(PROD)).toBe(mine);
    const viaRemote = await loadJwtForRemote({ name: "origin", apiUrl: PROD, orgId: ORG_A });
    expect(viaRemote).toEqual({ jwt: mine, ref: "vault://knowhow/JWT_ORIGIN" });

    // A claimless legacy token is not trusted for a known org.
    await storeJwtForApi("opaque-token", PROD, "vault://knowhow/JWT_ORIGIN");
    expect(loadJwtForApiSync(PROD)).toBe("");
  });

  it("prefers the scoped entry over the legacy one", async () => {
    writeProjectConfig(workDir, ORG_A);
    const legacy = fakeJwt({ org: ORG_A, tag: "legacy" });
    const scoped = fakeJwt({ org: ORG_A, tag: "scoped" });
    await storeJwtForApi(legacy, PROD, "vault://knowhow/JWT_ORIGIN");
    await storeJwtForApi(scoped, PROD);
    expect(loadJwtForApiSync(PROD)).toBe(scoped);
    expect(await loadJwtFromRef("vault://knowhow/JWT_ORIGIN")).toBe(legacy);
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
