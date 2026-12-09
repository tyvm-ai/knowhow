import fs from "fs";
import os from "os";
import path from "path";
import { migrateJwt, remoteNameForJwtFile } from "../../../src/services/secrets/migrateJwt";
import { setJwtVaultForTests } from "../../../src/auth/jwtVault";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";

/** Unsigned JWT-shaped token with an org claim (migration only reads the claim to pick the vault entry). */
const fakeJwt = (claims: Record<string, unknown>, sig = "sig") =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${sig}`;

const PROD = "JWT_API_KNOWHOW_TYVM_AI_O1";
const DEV = "JWT_API_DEV_KNOWHOW_TYVM_AI_O_DEV";

const TOKENS = {
  origin: "origin.token.AAAA-secret", // opaque: org comes from remotes.origin.orgId (o1)
  dev: fakeJwt({ userId: "u", org: "o-dev" }, "BBBB-secret"), // org learned from the token
  local: "local.token.CCCC-secret",
  prod: "prod.token.DDDD-secret",
  grafana: "grafana-secret-EEEE",
};

describe("knowhow secrets migrate-jwt", () => {
  const savedSession = process.env.KNOWHOW_SECRETS_SESSION;
  let root: string;
  let dir: string;
  let vault: VaultProvider;

  const readConfig = () => JSON.parse(fs.readFileSync(path.join(dir, "knowhow.json"), "utf8"));
  const vaultValues = async (): Promise<Record<string, string>> =>
    vault.hasGroup("knowhow") ? await vault.readGroup("knowhow") : {};

  beforeEach(() => {
    delete process.env.KNOWHOW_SECRETS_SESSION;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-migrate-jwt-"));
    dir = path.join(root, ".knowhow");
    fs.mkdirSync(dir);
    vault = new VaultProvider({ dir: path.join(root, "secrets"), getPassphrase: async () => "pw" });
    setJwtVaultForTests(vault);
    fs.writeFileSync(path.join(dir, ".jwt"), TOKENS.origin + "\n");
    fs.writeFileSync(path.join(dir, ".jwt.dev"), TOKENS.dev);
    fs.writeFileSync(path.join(dir, ".jwt.local"), "-n " + TOKENS.local);
    fs.writeFileSync(path.join(dir, ".jwt.prod"), TOKENS.prod);
    fs.writeFileSync(path.join(dir, "grafana.secret"), TOKENS.grafana + "\n");
    fs.writeFileSync(
      path.join(dir, "knowhow.json"),
      JSON.stringify({
        activeRemote: "dev",
        remotes: {
          origin: { name: "origin", apiUrl: "https://api.knowhow.tyvm.ai", jwtPath: ".knowhow/.jwt", orgId: "o1" },
          dev: { name: "dev", apiUrl: "https://api.dev.knowhow.tyvm.ai", jwtPath: ".knowhow/.jwt.dev" },
          local: { name: "local", apiUrl: "http://localhost:4000", jwtPath: ".knowhow/.jwt.local" },
        },
        mcps: [
          { name: "knowhow-web", url: "https://x/mcp", authorization_token_file: ".knowhow/.jwt" },
          { name: "other", url: "https://y/mcp", authorization_token_file: "vault://mcp/OTHER" },
        ],
      })
    );
  });

  afterEach(() => {
    setJwtVaultForTests(undefined);
    if (savedSession === undefined) delete process.env.KNOWHOW_SECRETS_SESSION;
    else process.env.KNOWHOW_SECRETS_SESSION = savedSession;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("maps file names to remote names", () => {
    expect(remoteNameForJwtFile(".jwt")).toBe("origin");
    expect(remoteNameForJwtFile(".jwt.dev")).toBe("dev");
    expect(remoteNameForJwtFile(".jwt.api.example-8443")).toBe("api.example-8443");
    expect(remoteNameForJwtFile("knowhow.json")).toBeUndefined();
  });

  it("dry run reports everything, writes nothing and never prints a value", async () => {
    const before = fs.readFileSync(path.join(dir, "knowhow.json"), "utf8");
    const result = await migrateJwt({ knowhowDir: dir });

    expect(result.applied).toBe(false);
    expect(result.moves.map((m) => m.status)).toEqual(["import", "import", "import", "import"]);
    expect(fs.readdirSync(dir).sort()).toEqual(
      [".jwt", ".jwt.dev", ".jwt.local", ".jwt.prod", "grafana.secret", "knowhow.json"].sort()
    );
    expect(fs.readFileSync(path.join(dir, "knowhow.json"), "utf8")).toBe(before);
    expect(vault.hasGroup("knowhow")).toBe(false);
    const output = result.lines.join("\n");
    for (const v of Object.values(TOKENS)) expect(output).not.toContain(v);
    expect(output).toMatch(/Dry run/);
    expect(output).toContain(`vault://knowhow/${DEV}`);
  });

  it("apply imports into the vault, rewrites knowhow.json and deletes the files", async () => {
    const result = await migrateJwt({ knowhowDir: dir, apply: true });

    const values = await vaultValues();
    expect(values[PROD]).toBe(TOKENS.origin); // server + org, never the remote name
    expect(values[DEV]).toBe(TOKENS.dev);
    expect(values.JWT_ORIGIN).toBeUndefined();
    expect(values.JWT_DEV).toBeUndefined();
    expect(values.JWT_LOCAL).toBe(TOKENS.local); // no org known: legacy name (org-checked fallback); "-n " removed
    expect(values.JWT_PROD).toBe(TOKENS.prod); // odd file with no configured remote still imported
    expect(values.GRAFANA_SECRET).toBe(TOKENS.grafana);

    expect(fs.readdirSync(dir)).toEqual(["knowhow.json"]);

    const config = readConfig();
    expect(config.remotes.origin).toEqual({
      name: "origin",
      apiUrl: "https://api.knowhow.tyvm.ai",
      orgId: "o1",
    });
    expect(config.remotes.dev).toEqual({ name: "dev", apiUrl: "https://api.dev.knowhow.tyvm.ai", orgId: "o-dev" });
    expect(config.remotes.local.jwtRef).toBeUndefined();
    expect(config.mcps[0].authorization_token_file).toBe(`vault://knowhow/${PROD}`);
    expect(config.mcps[1].authorization_token_file).toBe("vault://mcp/OTHER");
    expect(config.grafana).toEqual({ secret: "vault://knowhow/GRAFANA_SECRET" });
    expect(JSON.stringify(config)).not.toContain("jwtPath");
    expect(JSON.stringify(config)).not.toContain(".jwt");

    const output = result.lines.join("\n");
    for (const v of Object.values(TOKENS)) expect(output).not.toContain(v);
    expect(output).toMatch(/Applied/);
  });

  it("is idempotent: a second run has nothing to do", async () => {
    await migrateJwt({ knowhowDir: dir, apply: true });
    const again = await migrateJwt({ knowhowDir: dir, apply: true });
    expect(again.moves).toEqual([]);
    expect(again.configChanges).toEqual([]);
    expect(again.lines.join("\n")).toMatch(/Nothing to migrate/);
    expect((await vaultValues())[DEV]).toBe(TOKENS.dev);
  });

  it("keeps a file whose value differs from the vault unless --overwrite", async () => {
    await migrateJwt({ knowhowDir: dir, apply: true });
    const newer = fakeJwt({ org: "o-dev", n: 2 }, "newer-dev-token");
    fs.writeFileSync(path.join(dir, ".jwt.dev"), newer);

    const kept = await migrateJwt({ knowhowDir: dir, apply: true });
    expect(kept.moves[0].status).toBe("conflict");
    expect(fs.existsSync(path.join(dir, ".jwt.dev"))).toBe(true);
    expect((await vaultValues())[DEV]).toBe(TOKENS.dev);
    expect(kept.lines.join("\n")).not.toContain("newer-dev-token");

    await migrateJwt({ knowhowDir: dir, apply: true, overwrite: true });
    expect((await vaultValues())[DEV]).toBe(newer);
    expect(fs.existsSync(path.join(dir, ".jwt.dev"))).toBe(false);
  });

  it("does not touch the files or the config when the vault write fails", async () => {
    const before = fs.readFileSync(path.join(dir, "knowhow.json"), "utf8");
    setJwtVaultForTests(
      new VaultProvider({
        dir: path.join(root, "secrets"),
        getPassphrase: async () => {
          throw new Error("No TTY available");
        },
      })
    );
    await expect(migrateJwt({ knowhowDir: dir, apply: true })).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, ".jwt"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "grafana.secret"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, "knowhow.json"), "utf8")).toBe(before);
  });

  it("never collides across orgs: another project's origin token lands in its own entry", async () => {
    await migrateJwt({ knowhowDir: dir, apply: true });
    // A second project: same remote name `origin`, same server, different org.
    const other = path.join(root, "other", ".knowhow");
    fs.mkdirSync(other, { recursive: true });
    const otherToken = fakeJwt({ org: "o2" }, "OTHER-secret");
    fs.writeFileSync(path.join(other, ".jwt"), otherToken);
    fs.writeFileSync(
      path.join(other, "knowhow.json"),
      JSON.stringify({ remotes: { origin: { name: "origin", apiUrl: "https://api.knowhow.tyvm.ai", jwtPath: ".knowhow/.jwt" } } })
    );
    const result = await migrateJwt({ knowhowDir: other, apply: true });
    expect(result.moves.map((m) => m.status)).toEqual(["import"]);
    const values = await vaultValues();
    expect(values.JWT_API_KNOWHOW_TYVM_AI_O2).toBe(otherToken);
    expect(values[PROD]).toBe(TOKENS.origin); // untouched
    expect(JSON.parse(fs.readFileSync(path.join(other, "knowhow.json"), "utf8")).remotes.origin.orgId).toBe("o2");
  });

  it("upgrades legacy vault refs: copies a matching-org JWT_<REMOTE> and points MCPs at their own server's entry", async () => {
    for (const f of [".jwt", ".jwt.dev", ".jwt.local", ".jwt.prod", "grafana.secret"]) fs.rmSync(path.join(dir, f));
    const prodToken = fakeJwt({ org: "o1" }, "PROD-secret");
    const foreign = fakeJwt({ org: "someone-else" }, "FOREIGN-secret");
    await vault.setMany("knowhow", { JWT_ORIGIN: prodToken, JWT_DEV: foreign });
    fs.writeFileSync(
      path.join(dir, "knowhow.json"),
      JSON.stringify({
        remotes: {
          origin: { name: "origin", apiUrl: "https://api.knowhow.tyvm.ai", jwtRef: "vault://knowhow/JWT_ORIGIN", orgId: "o1" },
          dev: { name: "dev", apiUrl: "https://api.dev.knowhow.tyvm.ai", orgId: "o-dev" },
        },
        mcps: [
          { name: "prod-proxy", url: "https://api.knowhow.tyvm.ai/mcp", authorization_token_file: "vault://knowhow/JWT_ORIGIN" },
          // Mixed up: a dev-server MCP pointing at the prod remote's token. The URL's host wins.
          { name: "dev-proxy", url: "https://api.dev.knowhow.tyvm.ai/mcp", authorization_token_file: "vault://knowhow/JWT_ORIGIN" },
          { name: "other", url: "https://y/mcp", authorization_token_file: "vault://mcp/OTHER" },
        ],
      })
    );

    const result = await migrateJwt({ knowhowDir: dir, apply: true });
    const values = await vaultValues();
    expect(values[PROD]).toBe(prodToken); // copied (org matches)
    expect(values.JWT_ORIGIN).toBe(prodToken); // legacy entry kept
    expect(values[DEV]).toBeUndefined(); // another org's token is never copied
    const config = readConfig();
    expect(config.remotes.origin.jwtRef).toBeUndefined();
    expect(config.mcps[0].authorization_token_file).toBe(`vault://knowhow/${PROD}`);
    expect(config.mcps[1].authorization_token_file).toBe(`vault://knowhow/${DEV}`);
    expect(config.mcps[2].authorization_token_file).toBe("vault://mcp/OTHER");
    const output = result.lines.join("\n");
    expect(output).toMatch(/JWT_DEV holds no token for org o-dev/);
    for (const v of [prodToken, foreign]) expect(output).not.toContain(v);

    const again = await migrateJwt({ knowhowDir: dir, apply: true });
    expect(again.configChanges).toEqual([]);
    expect(again.moves).toEqual([]);
  });

  it("reports an empty dir without error", async () => {
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty);
    const result = await migrateJwt({ knowhowDir: empty });
    expect(result.lines.join("\n")).toMatch(/Nothing to migrate/);
  });
});
