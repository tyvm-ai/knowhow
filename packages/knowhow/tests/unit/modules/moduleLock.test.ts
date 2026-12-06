import * as fs from "fs";
import * as os from "os";
import * as path from "path";

jest.mock("../../../src/config", () => ({
  getConfig: jest.fn(),
  getGlobalConfig: jest.fn(),
  getConfigSync: jest.fn().mockReturnValue({}),
}));
jest.mock("../../../src/clients", () => ({ AIClient: jest.fn(), Clients: jest.fn() }));
jest.mock("../../../src/services", () => ({
  services: jest.fn().mockReturnValue({ Clients: {}, Plugins: {}, Agents: {}, Tools: {} }),
}));

import {
  readInstalledModuleInfo,
  readModulesLock,
  recordModuleLock,
  verifyModuleLock,
  isStrictModuleLock,
  MODULES_LOCK_FILE,
} from "../../../src/services/modules/moduleLock";
import { ModulesService } from "../../../src/services/modules";

const INTEGRITY = "sha512-AAAAAAAA";

/** Create <tmp>/.knowhow/node_modules/<name> as npm would, plus package-lock.json. */
function installFake(
  root: string,
  name: string,
  version: string,
  integrity: string | null = INTEGRITY,
  body = "",
  extra: Record<string, unknown> = {},
  moduleLockfile?: string
) {
  const kh = path.join(root, ".knowhow");
  const dir = path.join(kh, "node_modules", ...name.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, main: "index.js", ...extra }));
  if (moduleLockfile !== undefined) fs.writeFileSync(path.join(dir, "package-lock.json"), moduleLockfile);
  else fs.rmSync(path.join(dir, "package-lock.json"), { force: true });
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `${body}\nmodule.exports = { init: async()=>{}, register: async()=>{ global.__loaded = (global.__loaded||[]).concat(${JSON.stringify(
      name
    )}); }, tools: [], agents: [], plugins: [], clients: [] };\n`
  );
  const lockPath = path.join(kh, "package-lock.json");
  let plock: any = { packages: {} };
  try {
    plock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {}
  plock.packages[`node_modules/${name}`] = { version, ...(integrity ? { integrity } : {}) };
  fs.writeFileSync(lockPath, JSON.stringify(plock));
  return { kh, dir, entry: path.join(dir, "index.js") };
}

describe("moduleLock", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "kh-modlock-"));
    (global as any).__loaded = [];
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    delete (global as any).__loaded;
    delete process.env.KNOWHOW_MODULES_LOCK;
  });

  it("reads installed version + integrity (scoped names too)", () => {
    const { kh } = installFake(root, "@scope/mod", "1.2.3");
    expect(readInstalledModuleInfo(kh, "@scope/mod")).toMatchObject({
      version: "1.2.3",
      integrity: INTEGRITY,
      capabilitiesDeclared: false,
    });
    expect(readInstalledModuleInfo(kh, "nope")).toBeUndefined();
  });

  it("ignores a package-lock integrity that belongs to a different version", () => {
    const { kh } = installFake(root, "mod", "1.0.0");
    const lp = path.join(kh, "package-lock.json");
    fs.writeFileSync(lp, JSON.stringify({ packages: { "node_modules/mod": { version: "0.9.0", integrity: INTEGRITY } } }));
    expect(readInstalledModuleInfo(kh, "mod")?.integrity).toBeUndefined();
  });

  it("recordModuleLock writes version+integrity with 0600 perms and verifies", () => {
    const { kh, entry } = installFake(root, "mod", "1.0.0");
    const rec = recordModuleLock(kh, "mod@1.0.0", "install");
    expect(rec).toMatchObject({ version: "1.0.0", integrity: INTEGRITY, source: "install" });
    expect(readModulesLock(kh).modules.mod.version).toBe("1.0.0");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(kh, MODULES_LOCK_FILE)).mode & 0o777).toBe(0o600);
    }
    expect(verifyModuleLock("mod", entry).status).toBe("verified");
  });

  it("detects a version change", () => {
    const { kh, entry } = installFake(root, "mod", "1.0.0");
    recordModuleLock(kh, "mod");
    installFake(root, "mod", "1.0.1");
    const v = verifyModuleLock("mod", entry);
    expect(v.status).toBe("mismatch");
    expect(v.reason).toMatch(/1\.0\.1 is installed but 1\.0\.0 was approved/);
  });

  it("detects same version with different integrity (re-resolved/tampered)", () => {
    const { kh, entry } = installFake(root, "mod", "1.0.0");
    recordModuleLock(kh, "mod");
    installFake(root, "mod", "1.0.0", "sha512-EVIL");
    expect(verifyModuleLock("mod", entry).status).toBe("mismatch");
  });

  it("detects a missing integrity once one was approved", () => {
    const { kh, entry } = installFake(root, "mod", "1.0.0");
    recordModuleLock(kh, "mod");
    installFake(root, "mod", "1.0.0", null);
    expect(verifyModuleLock("mod", entry).status).toBe("mismatch");
  });

  it("a corrupt lock file never grants trust (treated as no entry)", () => {
    const { kh, entry } = installFake(root, "mod", "1.0.0");
    fs.writeFileSync(path.join(kh, MODULES_LOCK_FILE), "{not json");
    expect(verifyModuleLock("mod", entry).status).toBe("unlocked");
  });

  it("unlocked in .knowhow, unmanaged for relative/absolute paths and plain node_modules", () => {
    const { entry } = installFake(root, "mod", "1.0.0");
    expect(verifyModuleLock("mod", entry).status).toBe("unlocked");
    expect(verifyModuleLock("./local", "/x/local.js").status).toBe("unmanaged");
    expect(verifyModuleLock("/abs/mod", "/abs/mod/index.js").status).toBe("unmanaged");
    const plain = path.join(root, "node_modules", "mod");
    fs.mkdirSync(plain, { recursive: true });
    expect(verifyModuleLock("mod", path.join(plain, "index.js")).status).toBe("unmanaged");
  });

  it("strict by default; KNOWHOW_MODULES_LOCK=warn opts out; strict still accepted", () => {
    expect(isStrictModuleLock({} as any)).toBe(true);
    expect(isStrictModuleLock({ KNOWHOW_MODULES_LOCK: "strict" } as any)).toBe(true);
    expect(isStrictModuleLock({ KNOWHOW_MODULES_LOCK: "WARN" } as any)).toBe(false);
    expect(isStrictModuleLock({ KNOWHOW_MODULES_LOCK: "" } as any)).toBe(true);
  });

  describe("ModulesService enforcement (before require)", () => {
    const ctx = () => ({ Events: { log: jest.fn() } } as any);
    let stderr: jest.SpyInstance;
    let warn: jest.SpyInstance;
    beforeEach(() => {
      stderr = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
      warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      stderr.mockRestore();
      warn.mockRestore();
    });

    it("loads a verified module", async () => {
      const { kh } = installFake(root, "lock-ok-mod", "1.0.0");
      recordModuleLock(kh, "lock-ok-mod");
      await new ModulesService().loadModulesFrom({ modules: ["lock-ok-mod"] }, ctx(), [path.join(kh, "node_modules")], { registerOnly: true });
      expect((global as any).__loaded).toEqual(["lock-ok-mod"]);
    });

    it("does NOT execute a module whose version/integrity changed", async () => {
      const { kh } = installFake(root, "lock-bad-mod", "1.0.0", INTEGRITY, "global.__EXECUTED = true;");
      recordModuleLock(kh, "lock-bad-mod");
      installFake(root, "lock-bad-mod", "1.0.0", "sha512-EVIL", "global.__EXECUTED = true;");
      delete (global as any).__EXECUTED;
      await new ModulesService().loadModulesFrom({ modules: ["lock-bad-mod"] }, ctx(), [path.join(kh, "node_modules")]);
      expect((global as any).__EXECUTED).toBeUndefined();
      expect((global as any).__loaded).toEqual([]);
      const out = stderr.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toMatch(/refusing to load/);
      expect(out).toMatch(/knowhow modules trust lock-bad-mod/);
    });

    it("KNOWHOW_MODULES_LOCK=warn: unlocked module warns, loads, and is locked on first successful load", async () => {
      process.env.KNOWHOW_MODULES_LOCK = "warn";
      const { kh } = installFake(root, "lock-legacy-mod", "2.0.0");
      expect(readModulesLock(kh).modules["lock-legacy-mod"]).toBeUndefined();
      await new ModulesService().loadModulesFrom({ modules: ["lock-legacy-mod"] }, ctx(), [path.join(kh, "node_modules")]);
      expect((global as any).__loaded).toEqual(["lock-legacy-mod"]);
      expect(warn.mock.calls.map((c) => String(c[0])).join("")).toMatch(/no recorded version\/integrity lock/);
      expect(readModulesLock(kh).modules["lock-legacy-mod"]).toMatchObject({ version: "2.0.0", source: "first-load" });
    });

    it("default (strict) refuses an unlocked module and does not lock it", async () => {
      const { kh } = installFake(root, "lock-strict-mod", "1.0.0", INTEGRITY, "global.__EXECUTED2 = true;");
      delete (global as any).__EXECUTED2;
      await new ModulesService().loadModulesFrom({ modules: ["lock-strict-mod"] }, ctx(), [path.join(kh, "node_modules")]);
      expect((global as any).__EXECUTED2).toBeUndefined();
      expect(readModulesLock(kh).modules["lock-strict-mod"]).toBeUndefined();
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toMatch(/knowhow modules trust lock-strict-mod/);
    });

    it("trust (recordModuleLock) re-approves a changed module", async () => {
      const { kh } = installFake(root, "lock-trust-mod", "1.0.0");
      recordModuleLock(kh, "lock-trust-mod");
      installFake(root, "lock-trust-mod", "1.1.0");
      recordModuleLock(kh, "lock-trust-mod", "trust");
      await new ModulesService().loadModulesFrom({ modules: ["lock-trust-mod"] }, ctx(), [path.join(kh, "node_modules")], { registerOnly: true });
      expect((global as any).__loaded).toEqual(["lock-trust-mod"]);
    });
  });
});

describe("moduleLock: capabilities + lockfile hash (sf4)", () => {
  let root: string;
  const NONE = { shell: false, network: false, filesOutsideProject: false, secrets: false };
  const decl = (c: Record<string, unknown>) => ({ knowhow: { capabilities: c } });
  const ctx = () => ({ Events: { log: jest.fn() } } as any);
  let stderr: jest.SpyInstance;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "kh-modcap-"));
    (global as any).__loaded = [];
    stderr = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    stderr.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
    delete (global as any).__loaded;
    delete process.env.KNOWHOW_MODULES_LOCK;
  });
  const out = () => stderr.mock.calls.map((c) => String(c[0])).join("");

  it("round trip: records capabilities, declared flag and lockfile hash", () => {
    const { kh } = installFake(root, "cap-mod", "1.0.0", INTEGRITY, "", decl({ shell: true }), '{"lockfileVersion":3}');
    const entry = recordModuleLock(kh, "cap-mod")!;
    expect(entry.capabilities).toEqual({ ...NONE, shell: true });
    expect(entry.capabilitiesDeclared).toBe(true);
    expect(entry.lockfileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(readModulesLock(kh).modules["cap-mod"]).toEqual(entry);
    expect(readInstalledModuleInfo(kh, "cap-mod")!.lockfileHash).toBe(entry.lockfileHash);
  });

  it("undeclared module is recorded as everything / not declared", () => {
    const { kh } = installFake(root, "undeclared-mod", "1.0.0");
    const entry = recordModuleLock(kh, "undeclared-mod")!;
    expect(entry.capabilitiesDeclared).toBe(false);
    expect(entry.capabilities).toEqual({ shell: true, network: true, filesOutsideProject: true, secrets: true });
    expect(entry.lockfileHash).toBeUndefined();
  });

  it("same capabilities verify without refresh", () => {
    const { kh, entry } = installFake(root, "same-mod", "1.0.0", INTEGRITY, "", decl({ network: ["a.com"] }));
    recordModuleLock(kh, "same-mod");
    const v = verifyModuleLock("same-mod", entry);
    expect(v.status).toBe("verified");
    expect(v.refresh).toBe(false);
  });

  it("growth is refused (status capability-growth) with a + diff", () => {
    const { kh } = installFake(root, "grow-mod", "1.0.0", INTEGRITY, "", decl({}));
    recordModuleLock(kh, "grow-mod");
    const { entry } = installFake(root, "grow-mod", "1.0.0", INTEGRITY, "", decl({ shell: true, network: true }));
    const v = verifyModuleLock("grow-mod", entry);
    expect(v.status).toBe("capability-growth");
    expect(v.diff!.added).toEqual(expect.arrayContaining(["shell", "network: any host"]));
  });

  it("an old lock entry (no capabilities) approved everything: a narrower module verifies and asks for a refresh", () => {
    const { kh, entry } = installFake(root, "old-mod", "1.0.0", INTEGRITY, "", decl({ secrets: true }));
    recordModuleLock(kh, "old-mod");
    const lock = readModulesLock(kh);
    delete lock.modules["old-mod"].capabilities;
    delete lock.modules["old-mod"].capabilitiesDeclared;
    fs.writeFileSync(path.join(kh, MODULES_LOCK_FILE), JSON.stringify(lock));
    const v = verifyModuleLock("old-mod", entry);
    expect(v.status).toBe("verified");
    expect(v.refresh).toBe(true);
    expect(v.diff!.grows).toBe(false);
  });

  it("an old lock entry + a module that stays undeclared is still verified", () => {
    const { kh, entry } = installFake(root, "old-undecl", "1.0.0");
    recordModuleLock(kh, "old-undecl");
    const lock = readModulesLock(kh);
    delete lock.modules["old-undecl"].capabilities;
    fs.writeFileSync(path.join(kh, MODULES_LOCK_FILE), JSON.stringify(lock));
    expect(verifyModuleLock("old-undecl", entry).status).toBe("verified");
  });

  it("lockfile hash mismatch / loss is refused", () => {
    const { kh, entry } = installFake(root, "lf-mod", "1.0.0", INTEGRITY, "", decl({}), '{"a":1}');
    recordModuleLock(kh, "lf-mod");
    expect(verifyModuleLock("lf-mod", entry).status).toBe("verified");
    installFake(root, "lf-mod", "1.0.0", INTEGRITY, "", decl({}), '{"a":2}');
    const changed = verifyModuleLock("lf-mod", entry);
    expect(changed.status).toBe("mismatch");
    expect(changed.reason).toMatch(/transitive dependencies\) changed/);
    installFake(root, "lf-mod", "1.0.0", INTEGRITY, "", decl({}));
    const lost = verifyModuleLock("lf-mod", entry);
    expect(lost.status).toBe("mismatch");
    expect(lost.reason).toMatch(/missing/);
  });

  describe("ModulesService", () => {
    it("refuses (does not execute) a module that grew capabilities, until trust", async () => {
      const { kh } = installFake(root, "svc-grow", "1.0.0", INTEGRITY, "", decl({}));
      recordModuleLock(kh, "svc-grow");
      installFake(root, "svc-grow", "1.0.0", INTEGRITY, "global.__EXECUTED3 = true;", decl({ shell: true }));
      delete (global as any).__EXECUTED3;
      await new ModulesService().loadModulesFrom({ modules: ["svc-grow"] }, ctx(), [path.join(kh, "node_modules")]);
      expect((global as any).__EXECUTED3).toBeUndefined();
      expect(out()).toMatch(/refusing to load/);
      expect(out()).toMatch(/\+ shell/);
      expect(out()).toMatch(/knowhow modules trust svc-grow/);
      // trust = recordModuleLock(..., "trust")
      recordModuleLock(kh, "svc-grow", "trust");
      await new ModulesService().loadModulesFrom({ modules: ["svc-grow"] }, ctx(), [path.join(kh, "node_modules")], { registerOnly: true });
      expect((global as any).__loaded).toEqual(["svc-grow"]);
    });

    it("loads a narrowed module and refreshes the lock to the narrower set", async () => {
      const { kh } = installFake(root, "svc-narrow", "1.0.0", INTEGRITY, "", decl({ shell: true, secrets: true }));
      recordModuleLock(kh, "svc-narrow");
      installFake(root, "svc-narrow", "1.0.0", INTEGRITY, "", decl({ secrets: true }));
      await new ModulesService().loadModulesFrom({ modules: ["svc-narrow"] }, ctx(), [path.join(kh, "node_modules")], { registerOnly: true });
      expect((global as any).__loaded).toEqual(["svc-narrow"]);
      expect(readModulesLock(kh).modules["svc-narrow"].capabilities).toEqual({ ...NONE, secrets: true });
    });

    it("refuses a module whose lockfile changed", async () => {
      const { kh } = installFake(root, "svc-lf", "1.0.0", INTEGRITY, "", decl({}), "A");
      recordModuleLock(kh, "svc-lf");
      installFake(root, "svc-lf", "1.0.0", INTEGRITY, "global.__EXECUTED4 = true;", decl({}), "B");
      delete (global as any).__EXECUTED4;
      await new ModulesService().loadModulesFrom({ modules: ["svc-lf"] }, ctx(), [path.join(kh, "node_modules")]);
      expect((global as any).__EXECUTED4).toBeUndefined();
      expect(out()).toMatch(/refusing to load/);
    });
  });
});
