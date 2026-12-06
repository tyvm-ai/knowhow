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
