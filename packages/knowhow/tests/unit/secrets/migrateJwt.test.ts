import fs from "fs";
import os from "os";
import path from "path";
import { migrateJwt, remoteNameForJwtFile } from "../../../src/services/secrets/migrateJwt";
import { setJwtVaultForTests } from "../../../src/auth/jwtVault";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";

const TOKENS = {
  origin: "origin.token.AAAA-secret",
  dev: "dev.token.BBBB-secret",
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
    expect(output).toContain("vault://knowhow/JWT_DEV");
  });

  it("apply imports into the vault, rewrites knowhow.json and deletes the files", async () => {
    const result = await migrateJwt({ knowhowDir: dir, apply: true });

    const values = await vaultValues();
    expect(values.JWT_ORIGIN).toBe(TOKENS.origin);
    expect(values.JWT_DEV).toBe(TOKENS.dev);
    expect(values.JWT_LOCAL).toBe(TOKENS.local); // sanitized: stray "-n " removed
    expect(values.JWT_PROD).toBe(TOKENS.prod); // odd file with no configured remote still imported
    expect(values.GRAFANA_SECRET).toBe(TOKENS.grafana);

    expect(fs.readdirSync(dir)).toEqual(["knowhow.json"]);

    const config = readConfig();
    expect(config.remotes.origin).toEqual({
      name: "origin",
      apiUrl: "https://api.knowhow.tyvm.ai",
      jwtRef: "vault://knowhow/JWT_ORIGIN",
      orgId: "o1",
    });
    expect(config.remotes.dev.jwtRef).toBe("vault://knowhow/JWT_DEV");
    expect(config.remotes.local.jwtRef).toBe("vault://knowhow/JWT_LOCAL");
    expect(config.mcps[0].authorization_token_file).toBe("vault://knowhow/JWT_ORIGIN");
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
    expect((await vaultValues()).JWT_DEV).toBe(TOKENS.dev);
  });

  it("keeps a file whose value differs from the vault unless --overwrite", async () => {
    await migrateJwt({ knowhowDir: dir, apply: true });
    fs.writeFileSync(path.join(dir, ".jwt.dev"), "newer-dev-token");

    const kept = await migrateJwt({ knowhowDir: dir, apply: true });
    expect(kept.moves[0].status).toBe("conflict");
    expect(fs.existsSync(path.join(dir, ".jwt.dev"))).toBe(true);
    expect((await vaultValues()).JWT_DEV).toBe(TOKENS.dev);
    expect(kept.lines.join("\n")).not.toContain("newer-dev-token");

    await migrateJwt({ knowhowDir: dir, apply: true, overwrite: true });
    expect((await vaultValues()).JWT_DEV).toBe("newer-dev-token");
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

  it("reports an empty dir without error", async () => {
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty);
    const result = await migrateJwt({ knowhowDir: empty });
    expect(result.lines.join("\n")).toMatch(/Nothing to migrate/);
  });
});
