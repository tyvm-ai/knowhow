import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  CONTAINER_ENTRYPOINT,
  CONTAINER_MODULES_DIR,
  FORBIDDEN_KNOWHOW_ENTRIES,
  SAFE_KNOWHOW_ENTRIES,
  buildKnowhowMounts,
  buildSandboxRunArgs,
  computeModulesCacheKey,
  hasModulesToInstall,
  isForbiddenVolume,
  modulesVolumeName,
  normalizeWorkerSecrets,
  resolveWorkerSecrets,
  volumeExposesKnowhowDir,
} from "../../../src/workers/sandboxContainer";

const HOME = "/home/u";
const KH = "/home/u/.knowhow";

describe("sandbox mounts", () => {
  it("mounts only existing allow-listed entries, read-only", () => {
    const present = new Set(["knowhow.json", "package.json", "prompts", "keys", "secrets", "node_modules"]);
    const mounts = buildKnowhowMounts(KH, (p) => present.has(path.basename(p)));
    expect(mounts).toEqual([
      `${KH}/knowhow.json:/root/.knowhow/knowhow.json:ro`,
      `${KH}/package.json:/root/.knowhow/package.json:ro`,
      `${KH}/prompts:/root/.knowhow/prompts:ro`,
    ]);
  });

  it("every mount is :ro and never a forbidden entry", () => {
    const mounts = buildKnowhowMounts(KH, () => true);
    expect(mounts.length).toBe(SAFE_KNOWHOW_ENTRIES.length);
    for (const m of mounts) expect(m.endsWith(":ro")).toBe(true);
    for (const f of FORBIDDEN_KNOWHOW_ENTRIES) {
      expect(mounts.some((m) => m.includes(`/${f}:`))).toBe(false);
    }
  });
});

describe("isForbiddenVolume", () => {
  it("blocks the whole knowhow dir (legacy default), including via ~", () => {
    expect(isForbiddenVolume("~/.knowhow:/root/.knowhow", KH, HOME)).toBe(true);
    expect(isForbiddenVolume(`${KH}:/x`, KH, HOME)).toBe(true);
  });
  it("blocks secret subdirs and anything targeting /root/.knowhow", () => {
    expect(isForbiddenVolume(`${KH}/keys:/k`, KH, HOME)).toBe(true);
    expect(isForbiddenVolume("~/.knowhow/secrets:/s:ro", KH, HOME)).toBe(true);
    expect(isForbiddenVolume("/tmp/x:/root/.knowhow/node_modules", KH, HOME)).toBe(true);
  });
  it("allows unrelated volumes and allow-listed knowhow entries elsewhere", () => {
    expect(isForbiddenVolume("~/work:/work", KH, HOME)).toBe(false);
    expect(isForbiddenVolume(`${KH}/prompts:/p:ro`, KH, HOME)).toBe(false);
  });
  it("flags (but does not forbid) a parent dir that contains ~/.knowhow", () => {
    expect(isForbiddenVolume("~:/home", KH, HOME)).toBe(false);
    expect(volumeExposesKnowhowDir("~:/home", KH, HOME)).toBe(true);
    expect(volumeExposesKnowhowDir("~/work:/work", KH, HOME)).toBe(false);
  });
});

describe("modules cache key", () => {
  let dir: string;
  const env = { imageId: "sha256:aaa", arch: "arm64" };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "kh-key-"));
    fs.writeFileSync(path.join(dir, "package.json"), '{"dependencies":{"a":"1"}}');
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
    fs.writeFileSync(path.join(dir, "modules.lock.json"), "{}");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is stable, and changes with each input", () => {
    const k = computeModulesCacheKey(dir, env);
    expect(computeModulesCacheKey(dir, env)).toBe(k);
    expect(computeModulesCacheKey(dir, { ...env, imageId: "sha256:bbb" })).not.toBe(k);
    expect(computeModulesCacheKey(dir, { ...env, arch: "x64" })).not.toBe(k);
    expect(computeModulesCacheKey(dir, { ...env, nodeVersion: "v22" })).not.toBe(k);
    for (const f of ["package.json", "package-lock.json", "modules.lock.json"]) {
      const before = fs.readFileSync(path.join(dir, f), "utf8");
      fs.writeFileSync(path.join(dir, f), before + " ");
      expect(computeModulesCacheKey(dir, env)).not.toBe(k);
      fs.writeFileSync(path.join(dir, f), before);
      expect(computeModulesCacheKey(dir, env)).toBe(k);
    }
  });

  it("volume name is knowhow-modules-<12 hex>", () => {
    expect(modulesVolumeName(computeModulesCacheKey(dir, env))).toMatch(/^knowhow-modules-[0-9a-f]{12}$/);
  });

  it("hasModulesToInstall needs dependencies", () => {
    expect(hasModulesToInstall(dir)).toBe(true);
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
    expect(hasModulesToInstall(dir)).toBe(false);
    expect(hasModulesToInstall(path.join(dir, "nope"))).toBe(false);
  });
});


describe("worker.secrets", () => {
  it("defaults the env name to the last segment and supports a mapping", () => {
    expect(
      normalizeWorkerSecrets(["vault://prod/OPENAI_API_KEY", { ref: "vault://g/token", env: "MY_TOKEN" }])
    ).toEqual([
      { ref: "vault://prod/OPENAI_API_KEY", env: "OPENAI_API_KEY" },
      { ref: "vault://g/token", env: "MY_TOKEN" },
    ]);
    expect(normalizeWorkerSecrets(["env://DEMO_TOKEN"])).toEqual([{ ref: "env://DEMO_TOKEN", env: "DEMO_TOKEN" }]);
    expect(normalizeWorkerSecrets(undefined)).toEqual([]);
  });

  it("rejects reserved, invalid, duplicate and non-vault entries", () => {
    expect(() => normalizeWorkerSecrets(["vault://g/KNOWHOW_VAULT_PASSPHRASE"])).toThrow(/reserved/);
    expect(() => normalizeWorkerSecrets([{ ref: "vault://g/x", env: "knowhow_jwt" }])).toThrow(/reserved/);
    expect(() => normalizeWorkerSecrets(["vault://g/bad-name"])).toThrow(/invalid env var/);
    expect(() => normalizeWorkerSecrets(["vault://a/X", "vault://b/X"])).toThrow(/twice/);
    expect(() => normalizeWorkerSecrets(["plain-value"])).toThrow(/vault:\/\/, secret:\/\/ or env:\/\//);
  });

  it("resolves via the resolver and logs names, never values", async () => {
    const logs: string[] = [];
    const resolver = jest.fn(async (ref: string) => `value-of-${ref}`);
    const env = await resolveWorkerSecrets(["vault://g/A_KEY", { ref: "vault://g/b", env: "B" }], resolver, (l) =>
      logs.push(l)
    );
    expect(env).toEqual({ A_KEY: "value-of-vault://g/A_KEY", B: "value-of-vault://g/b" });
    expect(logs.join("\n")).toContain("A_KEY");
    expect(logs.join("\n")).not.toContain("value-of");
  });

  it("a missing secret is fatal", async () => {
    const resolver = async () => {
      throw new Error("Missing secret vault://g/NOPE");
    };
    await expect(resolveWorkerSecrets(["vault://g/NOPE"], resolver, () => {})).rejects.toThrow(/Missing secret/);
  });
});

describe("buildSandboxRunArgs", () => {
  const base = {
    containerName: "knowhow-worker-abc",
    imageName: "knowhow-worker",
    volumeSpecs: ["/home/u/proj:/workspace"],
    knowhowMounts: buildKnowhowMounts(KH, () => true),
    modulesVolume: "knowhow-modules-123456789abc",
    cacheKey: "KEY",
    installModules: true,
    env: ["KNOWHOW_API_URL=http://x", "KNOWHOW_DOCKER=true"],
    secretNames: ["KNOWHOW_JWT", "OPENAI_API_KEY"],
  };

  it("mounts the read-only subset and a writable modules volume, not ~/.knowhow", () => {
    const args = buildSandboxRunArgs(base);
    const vols = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
    expect(vols).toContain("/home/u/proj:/workspace");
    expect(vols).toContain(`knowhow-modules-123456789abc:${CONTAINER_MODULES_DIR}`);
    expect(vols).not.toContain(`${KH}:/root/.knowhow`);
    for (const v of vols.filter((v) => v.includes(":/root/.knowhow/") && !v.includes("node_modules"))) {
      expect(v.endsWith(":ro")).toBe(true);
    }
    // the rw volume is not read-only, and comes after the ro mounts
    const modIdx = vols.findIndex((v) => v.startsWith("knowhow-modules-"));
    expect(vols[modIdx].endsWith(":ro")).toBe(false);
    expect(modIdx).toBeGreaterThan(vols.findIndex((v) => v.includes("knowhow.json")));
  });

  it("passes secrets by name only and never the vault passphrase", () => {
    const args = buildSandboxRunArgs(base);
    const eVals = args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));
    expect(eVals).toContain("OPENAI_API_KEY");
    expect(eVals).toContain("KNOWHOW_JWT");
    expect(eVals.filter((e) => e.startsWith("OPENAI_API_KEY="))).toEqual([]);
    expect(args.join(" ")).not.toContain("KNOWHOW_VAULT_PASSPHRASE");
    expect(args).toContain("KH_INSTALL_MODULES=1");
  });

  it("hardens and wraps the worker command with the cache-key entrypoint", () => {
    const args = buildSandboxRunArgs({ ...base, command: ["knowhow", "worker", "--full-access"] });
    expect(args).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--security-opt", "no-new-privileges"]));
    const i = args.indexOf("-c");
    expect(args[i + 1]).toBe(CONTAINER_ENTRYPOINT);
    expect(args.slice(i + 2)).toEqual(["sh", "KEY", "knowhow", "worker", "--full-access"]);
  });

  it("skips the volume when there is nothing to install", () => {
    const args = buildSandboxRunArgs({ ...base, modulesVolume: undefined, installModules: false });
    expect(args.join(" ")).not.toContain("knowhow-modules-");
    expect(args).not.toContain("KH_INSTALL_MODULES=1");
  });
});
