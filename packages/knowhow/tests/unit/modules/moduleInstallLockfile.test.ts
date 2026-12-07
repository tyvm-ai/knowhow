import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  execFileSync: jest.fn(),
  execSync: jest.fn(),
}));
jest.mock("../../../src/config", () => ({
  getConfig: jest.fn(),
  getGlobalConfig: jest.fn(),
  updateConfig: jest.fn(),
  updateGlobalConfig: jest.fn(),
}));

import { installModuleDependenciesFromLockfile, npmInstallToKnowhow } from "../../../src/commands/modules";
import { readModulesLock, recordModuleLock } from "../../../src/services/modules/moduleLock";

const execFileSync = childProcess.execFileSync as unknown as jest.Mock;

function fakeInstalled(kh: string, name: string, pkgExtra: object = {}, lockfile?: string) {
  const dir = path.join(kh, "node_modules", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", ...pkgExtra }));
  if (lockfile !== undefined) fs.writeFileSync(path.join(dir, "package-lock.json"), lockfile);
  return dir;
}

describe("module transitive dependencies (sf4)", () => {
  let kh: string;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    kh = fs.mkdtempSync(path.join(os.tmpdir(), "kh-modci-"));
    execFileSync.mockReset();
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(kh, { recursive: true, force: true });
  });

  it("no lockfile shipped: warns, runs no npm ci", () => {
    fakeInstalled(kh, "nolock");
    expect(installModuleDependenciesFromLockfile(kh, "nolock")).toBe("no-lockfile");
    expect(execFileSync).not.toHaveBeenCalled();
    expect(warn.mock.calls.join("")).toMatch(/ships no npm-shrinkwrap.json/);
  });

  it("lockfile shipped: npm ci inside the module dir, argv only, scripts off", () => {
    const dir = fakeInstalled(kh, "haslock", {}, "{}");
    expect(installModuleDependenciesFromLockfile(kh, "haslock")).toBe("ci");
    const [, args, opts] = execFileSync.mock.calls[0];
    expect(args).toEqual(["ci", "--omit=dev", "--omit=peer", "--ignore-scripts"]);
    expect(opts.cwd).toBe(dir);
    expect(opts.shell).toBeFalsy();
  });

  it("allowScripts switches the script flags", () => {
    fakeInstalled(kh, "haslock2", {}, "{}");
    installModuleDependenciesFromLockfile(kh, "haslock2", { allowScripts: true });
    expect(execFileSync.mock.calls[0][1]).toEqual(
      expect.arrayContaining(["ci", "--foreground-scripts", "--ignore-scripts=false"])
    );
    expect(execFileSync.mock.calls[0][1]).not.toContain("--ignore-scripts");
  });

  it("npm ci failure throws (module is not locked)", () => {
    fakeInstalled(kh, "failci", {}, "{}");
    execFileSync.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => installModuleDependenciesFromLockfile(kh, "failci")).toThrow(/NOT locked/);
  });

  const v3 = (deps: Record<string, string> = {}, extra: object = {}) =>
    JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.0", dependencies: deps, ...extra } } });

  it("v3 lockfile: npm ci in a staging dir against the lockfile's root deps (not the published dev/peer deps)", () => {
    const dir = fakeInstalled(
      kh,
      "staged",
      { dependencies: { a: "^1.0.0" }, devDependencies: { typescript: "^5" }, peerDependencies: { "@tyvm/knowhow": "*" } },
      v3({ a: "^1.0.0" })
    );
    let stagedPkg: any;
    execFileSync.mockImplementation((_cmd: string, _args: string[], opts: any) => {
      stagedPkg = JSON.parse(fs.readFileSync(path.join(opts.cwd, "package.json"), "utf8"));
      expect(fs.existsSync(path.join(opts.cwd, "package-lock.json"))).toBe(true);
      fs.mkdirSync(path.join(opts.cwd, "node_modules", "a"), { recursive: true });
      return Buffer.from("");
    });
    expect(installModuleDependenciesFromLockfile(kh, "staged")).toBe("ci");
    const [, args, opts] = execFileSync.mock.calls[0];
    expect(args).toEqual(["ci", "--omit=dev", "--omit=peer", "--ignore-scripts"]);
    expect(opts.cwd).toMatch(/\.kh-ci-staged-/);
    expect(opts.shell).toBeFalsy();
    expect(stagedPkg).toEqual({ name: "staged", version: "1.0.0", dependencies: { a: "^1.0.0" } });
    expect(fs.existsSync(path.join(dir, "node_modules", "a"))).toBe(true);
    // module's own files untouched, stage cleaned up
    expect(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).devDependencies).toBeDefined();
    expect(fs.readdirSync(path.dirname(dir)).filter((f) => f.startsWith(".kh-ci-"))).toEqual([]);
  });

  it("v3 lockfile whose runtime deps differ from package.json: throws NOT locked, no npm ci", () => {
    fakeInstalled(kh, "mismatch", { dependencies: { a: "^2.0.0" } }, v3({ a: "^1.0.0" }));
    expect(() => installModuleDependenciesFromLockfile(kh, "mismatch")).toThrow(/NOT locked/);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("install refuses to lock a package that grew capabilities, and keeps the old approval", () => {
    fakeInstalled(kh, "growing", { knowhow: { capabilities: {} } });
    recordModuleLock(kh, "growing");
    // the npm install "updates" the package: now it wants shell
    execFileSync.mockImplementation(() => {
      fakeInstalled(kh, "growing", { knowhow: { capabilities: { shell: true } } });
      return Buffer.from("");
    });
    expect(() => npmInstallToKnowhow("growing", kh)).toThrow(/\+ shell[\s\S]*knowhow modules trust growing/);
    expect(readModulesLock(kh).modules["growing"].capabilities!.shell).toBe(false);
  });

  it("install of a narrower or equal package locks it", () => {
    fakeInstalled(kh, "stable", { knowhow: { capabilities: { shell: true } } });
    recordModuleLock(kh, "stable");
    execFileSync.mockImplementation(() => {
      fakeInstalled(kh, "stable", { knowhow: { capabilities: {} } });
      return Buffer.from("");
    });
    npmInstallToKnowhow("stable", kh);
    expect(readModulesLock(kh).modules["stable"].capabilities!.shell).toBe(false);
  });
});
