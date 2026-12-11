import * as fs from "fs";
import * as os from "os";
import * as path from "path";

jest.mock("../../../src/config", () => ({
  getConfig: jest.fn(),
  getGlobalConfig: jest.fn(),
  updateConfig: jest.fn(),
  updateGlobalConfig: jest.fn(),
}));

import { builtinSetupReason, removeStalePeerCli } from "../../../src/commands/modules";

const MOD = "@tyvm/knowhow-module-terminal";

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kh-setup-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "knowhow-modules", private: true }));
  return dir;
}

function install(dir: string, name: string, version: string) {
  const pkgDir = path.join(dir, "node_modules", ...name.split("/"));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
  fs.writeFileSync(path.join(pkgDir, "index.js"), "module.exports = {};");
}

function lock(dir: string, name: string, version: string) {
  const lockPath = path.join(dir, "modules.lock.json");
  const cur = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, "utf8")) : { lockfileVersion: 1, modules: {} };
  cur.modules[name] = { version, lockedAt: new Date().toISOString(), source: "install" };
  fs.writeFileSync(lockPath, JSON.stringify(cur));
}

describe("builtinSetupReason", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeDir();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it("installs a missing module", () => {
    expect(builtinSetupReason(MOD, `${MOD}@0.0.21`, dir)).toBe("not installed");
  });

  it("upgrades an installed module older than the target version", () => {
    install(dir, MOD, "0.0.20");
    lock(dir, MOD, "0.0.20");
    expect(builtinSetupReason(MOD, `${MOD}@0.0.21`, dir)).toMatch(/outdated \(0\.0\.20 -> 0\.0\.21\)/);
  });

  it("re-locks a module whose lock entry is missing", () => {
    install(dir, MOD, "0.0.21");
    expect(builtinSetupReason(MOD, `${MOD}@0.0.21`, dir)).toMatch(/not recorded/);
  });

  it("re-locks a module whose lock entry has a different version (the 0.0.21-installed/0.0.20-approved case)", () => {
    install(dir, MOD, "0.0.21");
    lock(dir, MOD, "0.0.20");
    expect(builtinSetupReason(MOD, `${MOD}@0.0.21`, dir)).toMatch(/has 0\.0\.20, installed is 0\.0\.21/);
  });

  it("is a no-op when installed, up to date and locked", () => {
    install(dir, MOD, "0.0.21");
    lock(dir, MOD, "0.0.21");
    expect(builtinSetupReason(MOD, `${MOD}@0.0.21`, dir)).toBeNull();
  });

  it("does not upgrade when the registry was unreachable (target is @latest)", () => {
    install(dir, MOD, "0.0.20");
    lock(dir, MOD, "0.0.20");
    expect(builtinSetupReason(MOD, `${MOD}@latest`, dir)).toBeNull();
  });

  it("respects an exact config pin", () => {
    install(dir, MOD, "0.0.21");
    lock(dir, MOD, "0.0.21");
    expect(builtinSetupReason(`${MOD}@0.0.20`, `${MOD}@0.0.20`, dir)).toMatch(/does not match/);
    expect(builtinSetupReason(`${MOD}@0.0.21`, `${MOD}@0.0.21`, dir)).toBeNull();
  });

  it("reinstalls with --allow-scripts", () => {
    install(dir, MOD, "0.0.21");
    lock(dir, MOD, "0.0.21");
    expect(builtinSetupReason(MOD, `${MOD}@0.0.21`, dir, { allowScripts: true })).toMatch(/allow-scripts/);
  });
});

describe("removeStalePeerCli", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeDir();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it("removes a nested @tyvm/knowhow whose version differs from the running CLI, and its package.json dep", () => {
    install(dir, "@tyvm/knowhow", "0.0.146");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "knowhow-modules", dependencies: { "@tyvm/knowhow": "^0.0.146", [MOD]: "^0.0.21" } })
    );
    expect(removeStalePeerCli(dir, "0.0.183")).toBe(true);
    expect(fs.existsSync(path.join(dir, "node_modules", "@tyvm", "knowhow"))).toBe(false);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    expect(pkg.dependencies).toEqual({ [MOD]: "^0.0.21" });
  });

  it("keeps a nested copy that matches the running CLI", () => {
    install(dir, "@tyvm/knowhow", "0.0.183");
    expect(removeStalePeerCli(dir, "0.0.183")).toBe(false);
    expect(fs.existsSync(path.join(dir, "node_modules", "@tyvm", "knowhow"))).toBe(true);
  });

  it("does nothing when there is no nested copy", () => {
    expect(removeStalePeerCli(dir, "0.0.183")).toBe(false);
  });
});
