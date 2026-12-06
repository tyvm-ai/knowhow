import fs from "fs";
import os from "os";
import path from "path";
import {
  enforceOwnerOnly,
  enforceKnowhowSecretFiles,
  isCliManagedJwtFile,
  looksLikeSecretRef,
  readTokenFile,
  _resetTokenFileWarnings,
} from "../../../src/services/secrets/tokenFiles";
import { migrateSecrets } from "../../../src/commands/config";
import { defaultIsRef } from "../../../src/services/secrets/migrateConfigSecrets";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";
import { SecretsService } from "../../../src/services/secrets/SecretsService";
import { SESSION_ENV } from "../../../src/services/secrets/session";

const TOKEN = "tok_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const posix = process.platform !== "win32";
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;

describe("CLI-5 token files", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kh-tokfile-"));
    _resetTokenFileWarnings();
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test("classifiers", () => {
    expect(looksLikeSecretRef("vault://mcp/X")).toBe(true);
    expect(looksLikeSecretRef("keychain://svc/acct")).toBe(true);
    expect(looksLikeSecretRef(".knowhow/.jwt")).toBe(false);
    expect(looksLikeSecretRef("/abs/path")).toBe(false);
    expect(isCliManagedJwtFile("/x/.knowhow/.jwt")).toBe(true);
    expect(isCliManagedJwtFile("/x/.knowhow/.jwt.local")).toBe(true);
    expect(isCliManagedJwtFile("/x/token.txt")).toBe(false);
  });

  (posix ? test : test.skip)("enforceOwnerOnly repairs widened files and warns once", () => {
    const f = path.join(tmp, "tok");
    fs.writeFileSync(f, TOKEN);
    fs.chmodSync(f, 0o644);
    const warn = jest.fn();
    const r = enforceOwnerOnly(f, warn);
    expect(r).toEqual(expect.objectContaining({ widened: true, repaired: true }));
    expect(modeOf(f)).toBe(0o600);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain(TOKEN);
    // already 0600 -> silent
    expect(enforceOwnerOnly(f, warn).widened).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("enforceOwnerOnly ignores missing files", () => {
    expect(enforceOwnerOnly(path.join(tmp, "nope"), jest.fn()).widened).toBe(false);
  });

  (posix ? test : test.skip)("enforceKnowhowSecretFiles covers .jwt*, grafana.secret only", () => {
    const names = [".jwt", ".jwt.local", "grafana.secret", "knowhow.json"];
    for (const n of names) {
      fs.writeFileSync(path.join(tmp, n), "x");
      fs.chmodSync(path.join(tmp, n), 0o644);
    }
    const widened = enforceKnowhowSecretFiles(tmp, jest.fn()).map((f) => path.basename(f)).sort();
    expect(widened).toEqual([".jwt", ".jwt.local", "grafana.secret"]);
    expect(modeOf(path.join(tmp, "knowhow.json"))).toBe(0o644);
    expect(modeOf(path.join(tmp, ".jwt"))).toBe(0o600);
  });

  test("readTokenFile reads plain files and resolves references through the resolver", async () => {
    const f = path.join(tmp, "tok");
    fs.writeFileSync(f, `${TOKEN}\n`, { mode: 0o600 });
    const resolver = jest.fn(async () => "from-vault\n");
    expect(await readTokenFile(f, resolver, jest.fn())).toBe(TOKEN);
    expect(resolver).not.toHaveBeenCalled();
    expect(await readTokenFile("vault://mcp/GH", resolver)).toBe("from-vault");
    expect(resolver).toHaveBeenCalledWith("vault://mcp/GH");
  });

  describe("migrate-secrets for authorization_token_file", () => {
    let configPath: string;
    let vault: VaultProvider;
    let tokenPath: string;
    let jwtPath: string;
    const cfg = () => ({
      mcps: [
        { name: "remote", url: "https://x.example/mcp", authorization_token_file: "token.txt" },
        { name: "web", url: "https://y.example/mcp", authorization_token_file: ".jwt" },
        { name: "refd", url: "https://z.example/mcp", authorization_token_file: "vault://mcp/OTHER" },
        { name: "gone", url: "https://g.example/mcp", authorization_token_file: "missing.txt" },
      ],
    });

    beforeEach(() => {
      fs.mkdirSync(path.join(tmp, ".knowhow"));
      configPath = path.join(tmp, ".knowhow", "knowhow.json");
      tokenPath = path.join(tmp, "token.txt");
      jwtPath = path.join(tmp, ".jwt");
      fs.writeFileSync(tokenPath, `${TOKEN}\n`);
      fs.writeFileSync(jwtPath, "jwt.value.here");
      fs.writeFileSync(configPath, JSON.stringify(cfg(), null, 2));
      vault = new VaultProvider({ dir: path.join(tmp, "secrets"), getPassphrase: async () => "test-passphrase" });
    });

    const run = (extra: any = {}) =>
      migrateSecrets({ configPath, vault, isRef: defaultIsRef, baseDir: tmp, ...extra });

    test("dry run reports the file, writes nothing, prints no contents", async () => {
      const before = fs.readFileSync(configPath, "utf8");
      const res = await run();
      expect(res.applied).toBe(false);
      expect(res.moves.map((m) => m.path)).toEqual(["mcps[remote].authorization_token_file"]);
      expect(fs.readFileSync(configPath, "utf8")).toBe(before);
      expect(fs.existsSync(path.join(tmp, "secrets"))).toBe(false);
      const out = res.lines.join("\n") + JSON.stringify(res);
      expect(out).not.toContain(TOKEN);
      expect(out).toContain("secrets migrate-jwt");
      expect(out).toContain("file not readable");
    });

    test("--apply stores contents in vault and rewrites entry to a vault ref", async () => {
      const res = await run({ apply: true });
      expect(res.applied).toBe(true);
      const text = fs.readFileSync(configPath, "utf8");
      expect(text).not.toContain(TOKEN);
      const out = JSON.parse(text);
      expect(out.mcps[0].authorization_token_file).toBe("vault://mcp/REMOTE_TOKEN");
      expect(out.mcps[1].authorization_token_file).toBe(".jwt"); // login token file: left to migrate-jwt
      expect(out.mcps[2].authorization_token_file).toBe("vault://mcp/OTHER");
      expect((await vault.readGroup("mcp")).REMOTE_TOKEN).toBe(TOKEN);
      const printed = res.lines.join("\n") + JSON.stringify(res);
      expect(printed).not.toContain(TOKEN);
      expect(printed).toContain(`plaintext token file ${tokenPath}`);
      // the plaintext file is left for the user to delete
      expect(fs.existsSync(tokenPath)).toBe(true);
      expect(fs.readFileSync(jwtPath, "utf8")).toBe("jwt.value.here");
    });

    test("--apply is idempotent", async () => {
      await run({ apply: true });
      const res = await run({ apply: true });
      expect(res.moves).toEqual([]);
    });
  });

  describe("McpService resolves a vault reference in authorization_token_file", () => {
    test("end to end through SecretsService", async () => {
      const dir = path.join(tmp, "secrets");
      const saved = process.env[SESSION_ENV];
      delete process.env[SESSION_ENV];
      try {
        const secrets = new SecretsService({ vault: { dir, getPassphrase: async () => "pw" } });
        await secrets.vault.setMany("mcp", { REMOTE_TOKEN: TOKEN });
        const token = await readTokenFile("vault://mcp/REMOTE_TOKEN", (ref) =>
          secrets.resolve(ref) as Promise<string>
        );
        expect(token).toBe(TOKEN);
      } finally {
        if (saved !== undefined) process.env[SESSION_ENV] = saved;
      }
    });
  });
});
