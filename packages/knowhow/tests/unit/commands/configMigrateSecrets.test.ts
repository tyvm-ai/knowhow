import fs from "fs";
import os from "os";
import path from "path";
import { migrateSecrets } from "../../../src/commands/config";
import {
  defaultIsRef,
  findLiteralSecrets,
  planMigration,
} from "../../../src/services/secrets/migrateConfigSecrets";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";
import {
  warnLiteralSecrets,
  _resetLiteralSecretWarnings,
  writeConfigFileSecure,
} from "../../../src/config";

const GH = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const OPENAI = "sk-" + "Zy9Xw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe";
const HDR = "Bearer abcDEF123456789xyzLONGTOKENvalue";
const BEARER = "tok_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0";

function makeConfig() {
  return {
    modelProviders: [{ provider: "openai", apiKey: OPENAI }],
    mcps: [
      {
        name: "github",
        command: "npx",
        args: ["-y", "x@1.0.0"],
        env: {
          GITHUB_TOKEN: GH,
          PATH: "/usr/local/bin:/usr/bin",
          ANDROID_HOME: "/Users/me/Library/Android/sdk",
          ALREADY: "vault://mcp/ALREADY",
          FROM_ENV: "env://SOME_TOKEN",
        },
        authorization_token: BEARER,
        headers: { Authorization: HDR, "X-Trace": "abc" },
      },
      { name: "browser", command: "npx", args: ["-y", "@playwright/mcp@0.0.86"] },
    ],
  };
}

const ALL_VALUES = [GH, OPENAI, HDR, BEARER];

describe("findLiteralSecrets / planMigration", () => {
  test("finds literals, skips refs, paths and non-secrets", () => {
    const paths = findLiteralSecrets(makeConfig(), { includeModelProviders: true }).map((f) => f.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "mcps[github].env.GITHUB_TOKEN",
        "mcps[github].authorization_token",
        "mcps[github].headers.Authorization",
        "modelProviders[openai].apiKey",
      ])
    );
    expect(paths.some((p) => p.includes("PATH") || p.includes("ANDROID_HOME"))).toBe(false);
    expect(paths.some((p) => p.includes("ALREADY") || p.includes("FROM_ENV"))).toBe(false);
    expect(paths.some((p) => p.includes("X-Trace"))).toBe(false);
  });

  test("model providers are opt-in", () => {
    const paths = findLiteralSecrets(makeConfig()).map((f) => f.path);
    expect(paths.some((p) => p.startsWith("modelProviders"))).toBe(false);
  });

  test("values are not enumerable (cannot leak via JSON/log)", () => {
    const findings = findLiteralSecrets(makeConfig(), { includeModelProviders: true });
    const serialized = JSON.stringify(findings);
    for (const v of ALL_VALUES) expect(serialized).not.toContain(v);
    expect(findings[0].value).toBeTruthy(); // still readable explicitly
  });

  test("plan names are unique, sanitized refs", () => {
    const cfg: any = { mcps: [{ name: "my server", env: { API_TOKEN: GH } }, { name: "my-server", env: { API_TOKEN: OPENAI } }] };
    const plan = planMigration(findLiteralSecrets(cfg), { group: "mcp" });
    const refs = plan.moves.map((m) => m.ref);
    expect(new Set(refs).size).toBe(2);
    for (const r of refs) expect(r).toMatch(/^vault:\/\/mcp\/[A-Za-z0-9_.-]+$/);
  });

  test("defaultIsRef", () => {
    expect(defaultIsRef("vault://a/B")).toBe(true);
    expect(defaultIsRef("op://vault/item/field")).toBe(true);
    expect(defaultIsRef(GH)).toBe(false);
  });
});

describe("migrateSecrets", () => {
  let tmp: string;
  let configPath: string;
  let vault: VaultProvider;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kh-migrate-"));
    fs.mkdirSync(path.join(tmp, ".knowhow"));
    configPath = path.join(tmp, ".knowhow", "knowhow.json");
    fs.writeFileSync(configPath, JSON.stringify(makeConfig(), null, 2));
    vault = new VaultProvider({
      dir: path.join(tmp, "secrets"),
      getPassphrase: async () => "test-passphrase",
    });
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const run = (extra: any = {}) =>
    migrateSecrets({ configPath, vault, isRef: defaultIsRef, includeModelProviders: true, ...extra });

  test("dry run writes nothing and prints no values", async () => {
    const before = fs.readFileSync(configPath, "utf8");
    const res = await run();
    expect(res.applied).toBe(false);
    expect(res.moves.length).toBe(4);
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
    expect(fs.existsSync(configPath + ".bak")).toBe(false);
    expect(fs.existsSync(path.join(tmp, "secrets"))).toBe(false);
    const out = res.lines.join("\n") + JSON.stringify(res);
    for (const v of ALL_VALUES) expect(out).not.toContain(v);
    expect(out).toContain("mcps[github].env.GITHUB_TOKEN");
  });

  test("--apply stores values in vault and rewrites config to refs", async () => {
    const res = await run({ apply: true });
    expect(res.applied).toBe(true);

    const text = fs.readFileSync(configPath, "utf8");
    for (const v of ALL_VALUES) expect(text).not.toContain(v);
    const cfg = JSON.parse(text);
    const gh = cfg.mcps[0];
    expect(gh.env.GITHUB_TOKEN).toBe("vault://mcp/GITHUB_GITHUB_TOKEN");
    expect(gh.authorization_token).toMatch(/^vault:\/\/mcp\//);
    expect(gh.headers.Authorization).toMatch(/^vault:\/\/mcp\//);
    expect(gh.headers["X-Trace"]).toBe("abc");
    expect(cfg.modelProviders[0].apiKey).toMatch(/^vault:\/\/mcp\//);
    // untouched
    expect(gh.env.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(gh.env.ANDROID_HOME).toBe("/Users/me/Library/Android/sdk");
    expect(gh.env.ALREADY).toBe("vault://mcp/ALREADY");
    expect(gh.env.FROM_ENV).toBe("env://SOME_TOKEN");
    expect(cfg.mcps[1]).toEqual(makeConfig().mcps[1]);

    const stored = await vault.readGroup("mcp");
    expect(stored.GITHUB_GITHUB_TOKEN).toBe(GH);
    expect(Object.values(stored)).toEqual(expect.arrayContaining(ALL_VALUES));

    const out = res.lines.join("\n") + JSON.stringify(res);
    for (const v of ALL_VALUES) expect(out).not.toContain(v);
    for (const c of logSpy.mock.calls) for (const v of ALL_VALUES) expect(String(c.join(" "))).not.toContain(v);
  });

  test("--apply is idempotent", async () => {
    await run({ apply: true });
    const after1 = fs.readFileSync(configPath, "utf8");
    const res = await run({ apply: true });
    expect(res.moves.length).toBe(0);
    expect(res.applied).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe(after1);
  });

  test("custom group", async () => {
    await run({ apply: true, group: "custom" });
    expect(fs.readFileSync(configPath, "utf8")).toContain("vault://custom/");
    expect((await vault.readGroup("custom")).GITHUB_GITHUB_TOKEN).toBe(GH);
  });

  test("vault failure leaves the config untouched", async () => {
    const before = fs.readFileSync(configPath, "utf8");
    const failing: any = {
      readGroup: async () => ({}),
      setMany: async () => {
        throw new Error("vault down");
      },
    };
    await expect(run({ apply: true, vault: failing })).rejects.toThrow("vault down");
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
    expect(fs.existsSync(configPath + ".bak")).toBe(false);
  });

  test("missing config is a no-op", async () => {
    const res = await run({ configPath: path.join(tmp, "nope.json") });
    expect(res.moves).toEqual([]);
  });

  const posix = process.platform === "win32" ? test.skip : test;
  posix("config and .bak are written mode 0600", async () => {
    fs.chmodSync(configPath, 0o644);
    await run({ apply: true });
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(configPath + ".bak").mode & 0o777).toBe(0o600);
  });
});

describe("writeConfigFileSecure", () => {
  const posix = process.platform === "win32" ? test.skip : test;
  posix("creates 0600 file and tightens existing permissions + bak", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kh-write-"));
    const p = path.join(dir, "knowhow.json");
    try {
      fs.writeFileSync(p, "{}", { mode: 0o644 });
      fs.chmodSync(p, 0o644);
      await writeConfigFileSecure(p, { a: 1 });
      expect(fs.statSync(p).mode & 0o777).toBe(0o600);
      expect(fs.statSync(p + ".bak").mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(p, "utf8"))).toEqual({ a: 1 });

      const fresh = path.join(dir, "new.json");
      await writeConfigFileSecure(fresh, { b: 2 });
      expect(fs.statSync(fresh).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("warnLiteralSecrets (load-time warning)", () => {
  let warn: jest.SpyInstance;
  const origArgv = process.argv;
  beforeEach(() => {
    _resetLiteralSecretWarnings();
    delete process.env.KNOWHOW_SUPPRESS_SECRET_WARNING;
    process.argv = ["node", "knowhow", "chat"];
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    process.argv = origArgv;
    delete process.env.KNOWHOW_SUPPRESS_SECRET_WARNING;
  });

  test("warns once with entry paths only, never values", () => {
    const paths = warnLiteralSecrets(makeConfig(), "test.json");
    expect(paths.length).toBeGreaterThan(0);
    warnLiteralSecrets(makeConfig(), "test.json");
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain("mcps[github].env.GITHUB_TOKEN");
    expect(msg).toContain("knowhow config migrate-secrets");
    for (const v of ALL_VALUES) expect(msg).not.toContain(v);
  });

  test("no warning when everything is a reference", () => {
    const cfg: any = { mcps: [{ name: "a", env: { TOKEN: "vault://mcp/A" }, authorization_token: "env://T" }] };
    expect(warnLiteralSecrets(cfg, "refs.json")).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("suppressed by env var and for secrets/config subcommands", () => {
    process.env.KNOWHOW_SUPPRESS_SECRET_WARNING = "1";
    expect(warnLiteralSecrets(makeConfig(), "a.json")).toEqual([]);
    delete process.env.KNOWHOW_SUPPRESS_SECRET_WARNING;
    process.argv = ["node", "knowhow", "config", "migrate-secrets"];
    expect(warnLiteralSecrets(makeConfig(), "b.json")).toEqual([]);
    process.argv = ["node", "knowhow", "secrets", "audit"];
    expect(warnLiteralSecrets(makeConfig(), "c.json")).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
