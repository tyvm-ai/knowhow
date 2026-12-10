import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Command } from "commander";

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
  getConfigSync: jest.fn().mockReturnValue({}),
}));
jest.mock("../../../src/clients", () => ({ AIClient: jest.fn(), Clients: jest.fn() }));
jest.mock("../../../src/services", () => ({
  services: jest.fn().mockReturnValue({ Clients: {}, Plugins: {}, Agents: {}, Tools: {} }),
}));

import { getConfig, getGlobalConfig, updateConfig } from "../../../src/config";
import { addModulesCommand, isModuleInstalled, getInstalledVersion } from "../../../src/commands/modules";
import { ModulesService } from "../../../src/services/modules";
import { recordModuleLock } from "../../../src/services/modules/moduleLock";
import {
  classifyModuleSpec,
  dedupeModuleSpecsByName,
  upsertModuleSpec,
} from "../../../src/services/modules/npmSpec";

const execFileSync = childProcess.execFileSync as unknown as jest.Mock;
const mockGetConfig = getConfig as jest.Mock;
const mockGetGlobalConfig = getGlobalConfig as jest.Mock;
const mockUpdateConfig = updateConfig as jest.Mock;

function fakeInstalled(kh: string, name: string, version: string) {
  const dir = path.join(kh, "node_modules", ...name.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `module.exports = { init: async()=>{}, register: async()=>{ global.__loaded = (global.__loaded||[]).concat(${JSON.stringify(
      name
    )}); }, tools: [], agents: [], plugins: [], clients: [] };\n`
  );
  return dir;
}

describe("module version pinning", () => {
  let root: string;
  let kh: string;
  let logs: string[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "kh-pin-"));
    kh = path.join(root, ".knowhow");
    fs.mkdirSync(kh, { recursive: true });
    execFileSync.mockReset();
    mockUpdateConfig.mockReset();
    mockGetConfig.mockReset();
    mockGetGlobalConfig.mockReset();
    (global as any).__loaded = [];
    logs = [];
    jest.spyOn(process, "cwd").mockReturnValue(root);
    jest.spyOn(console, "log").mockImplementation((...a: any[]) => void logs.push(a.join(" ")));
    jest.spyOn(console, "warn").mockImplementation((...a: any[]) => void logs.push(a.join(" ")));
    jest.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
    delete (global as any).__loaded;
  });

  describe("npmSpec helpers", () => {
    it("classifies specs", () => {
      expect(classifyModuleSpec("x")).toEqual({ kind: "unpinned", name: "x" });
      expect(classifyModuleSpec("@s/x@latest")).toEqual({ kind: "unpinned", name: "@s/x" });
      expect(classifyModuleSpec("@s/x@1.2.3")).toEqual({ kind: "exact", name: "@s/x", version: "1.2.3" });
      expect(classifyModuleSpec("x@1.2.3-beta.1")).toMatchObject({ kind: "exact", version: "1.2.3-beta.1" });
      expect(classifyModuleSpec("x@^1.2.0")).toEqual({ kind: "range", name: "x", range: "^1.2.0" });
      expect(classifyModuleSpec("x@1")).toMatchObject({ kind: "range" });
      expect(classifyModuleSpec("x@next")).toEqual({ kind: "tag", name: "x", tag: "next" });
    });

    it("upsert replaces a same-name entry (pinned or not), keeps position and local paths", () => {
      expect(upsertModuleSpec(["./local", "@s/x", "y"], "@s/x@1.0.0")).toEqual({
        modules: ["./local", "@s/x@1.0.0", "y"],
        previous: "@s/x",
        changed: true,
      });
      expect(upsertModuleSpec(["x@1.0.0"], "x@2.0.0").modules).toEqual(["x@2.0.0"]);
      expect(upsertModuleSpec(["x@1.0.0"], "x").modules).toEqual(["x"]);
      expect(upsertModuleSpec(["x@1.0.0", "x"], "x@1.0.0")).toMatchObject({ modules: ["x@1.0.0"], changed: true });
      expect(upsertModuleSpec(["x@1.0.0"], "x@1.0.0").changed).toBe(false);
      expect(upsertModuleSpec(["a"], "b").modules).toEqual(["a", "b"]);
    });

    it("dedupe by package name, first wins", () => {
      expect(dedupeModuleSpecsByName(["x@1.0.0", "y", "x", "./p", "./p"])).toEqual(["x@1.0.0", "y", "./p"]);
    });
  });

  describe("helpers take the package name", () => {
    it("getInstalledVersion / isModuleInstalled accept a pinned spec", () => {
      fakeInstalled(kh, "@tyvm/pin-helper", "1.2.3");
      expect(getInstalledVersion("@tyvm/pin-helper@1.2.3", kh)).toBe("1.2.3");
      expect(isModuleInstalled("@tyvm/pin-helper@1.2.3", kh)).toBe(true);
      expect(isModuleInstalled("@tyvm/pin-helper@9.9.9", kh)).toBe(false); // wrong exact pin = not installed
      expect(isModuleInstalled("@tyvm/pin-helper@^1.0.0", kh)).toBe(true);
      expect(isModuleInstalled("@tyvm/not-there@1.0.0", kh)).toBe(false);
    });
  });

  describe("loader", () => {
    const ctx = () => ({ Events: { log: jest.fn() } } as any);

    it("resolves and loads a pinned spec by package name", async () => {
      fakeInstalled(kh, "@tyvm/pin-load", "1.2.3");
      recordModuleLock(kh, "@tyvm/pin-load@1.2.3");
      await new ModulesService().loadModulesFrom({ modules: ["@tyvm/pin-load@1.2.3"] }, ctx(), [
        path.join(kh, "node_modules"),
      ]);
      expect((global as any).__loaded).toEqual(["@tyvm/pin-load"]);
    });

    it("warns (non-fatal) when the installed version differs from an exact pin", async () => {
      fakeInstalled(kh, "pin-warn", "1.0.0");
      recordModuleLock(kh, "pin-warn");
      await new ModulesService().loadModulesFrom({ modules: ["pin-warn@2.0.0"] }, ctx(), [
        path.join(kh, "node_modules"),
      ]);
      expect((global as any).__loaded).toEqual(["pin-warn"]);
      expect(logs.join("\n")).toMatch(/pin-warn@2\.0\.0 is pinned to 2\.0\.0 in your config but 1\.0\.0 is installed/);
    });

    it("still loads an unpinned spec and a local relative path is untouched", async () => {
      fakeInstalled(kh, "pin-plain", "1.0.0");
      recordModuleLock(kh, "pin-plain");
      await new ModulesService().loadModulesFrom({ modules: ["pin-plain"] }, ctx(), [path.join(kh, "node_modules")]);
      expect((global as any).__loaded).toEqual(["pin-plain"]);
    });

    it("loadModulesFromConfig does not load a local entry whose package is already global (pinned or not)", async () => {
      mockGetGlobalConfig.mockResolvedValue({ modules: ["x@1.0.0"] });
      mockGetConfig.mockResolvedValue({ modules: ["x", "y"] });
      const svc = new ModulesService();
      const calls: string[][] = [];
      jest.spyOn(svc, "loadModulesFrom").mockImplementation(async (cfg: any) => {
        calls.push(cfg.modules);
      });
      await svc.loadModulesFromConfig(ctx());
      expect(calls).toEqual([["x@1.0.0"], ["y"]]);
    });
  });

  describe("modules install / update commands", () => {
    const run = async (...args: string[]) => {
      const program = new Command();
      program.exitOverride();
      addModulesCommand(program);
      await program.parseAsync(["node", "knowhow", "modules", ...args]);
    };

    /** npm install stub: "install --prefix <dir> <spec> ..." creates the package at the requested version. */
    const stubNpm = (views: Record<string, string> = {}) => {
      execFileSync.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === "install") {
          const spec = args[3];
          const at = spec.indexOf("@", 1);
          const name = at === -1 ? spec : spec.slice(0, at);
          const version = at === -1 ? "3.0.0" : spec.slice(at + 1);
          fakeInstalled(args[2], name, version);
        } else if (args[0] === "view") {
          const key = args.slice(1).join(" ");
          if (!(key in views)) throw new Error(`unexpected npm ${key}`);
          return views[key];
        }
        return Buffer.from("");
      });
    };

    it("install name@version saves the pinned spec, replacing an existing unpinned entry", async () => {
      stubNpm();
      mockGetConfig.mockResolvedValue({ modules: ["./local", "pin-inst"] });
      await run("install", "pin-inst@1.2.3", "--yes");
      expect(execFileSync.mock.calls.find((c) => c[1][0] === "install")![1]).toContain("pin-inst@1.2.3");
      expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
      expect(mockUpdateConfig.mock.calls[0][0].modules).toEqual(["./local", "pin-inst@1.2.3"]);
    });

    it("install name replaces an existing pinned entry with the unpinned spec; same spec rewrites nothing", async () => {
      stubNpm();
      mockGetConfig.mockResolvedValue({ modules: ["pin-inst2@1.0.0"] });
      await run("install", "pin-inst2", "--yes");
      expect(mockUpdateConfig.mock.calls[0][0].modules).toEqual(["pin-inst2"]);

      mockUpdateConfig.mockReset();
      mockGetConfig.mockResolvedValue({ modules: ["pin-inst2@1.0.0"] });
      await run("install", "pin-inst2@1.0.0", "--yes");
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("install with no args installs pinned config specs at their pinned version", async () => {
      stubNpm();
      mockGetConfig.mockResolvedValue({ modules: ["pin-all@1.2.3", "pin-all", "./local"] });
      await run("install", "--yes");
      const installs = execFileSync.mock.calls.filter((c) => c[1][0] === "install").map((c) => c[1][3]);
      expect(installs).toEqual(["pin-all@1.2.3"]); // de-duplicated by name, first (pinned) entry wins
      expect(getInstalledVersion("pin-all", kh)).toBe("1.2.3");
    });

    it("update skips exact pins with a message and never touches npm", async () => {
      fakeInstalled(kh, "pin-upd", "1.2.3");
      mockGetConfig.mockResolvedValue({ modules: ["pin-upd@1.2.3"] });
      await run("update", "--yes");
      expect(logs.join("\n")).toMatch(/pin-upd: pinned at 1\.2\.3 \(skipping\)/);
      expect(execFileSync).not.toHaveBeenCalled();
    });

    it("update moves a range entry to the newest matching version without rewriting config", async () => {
      fakeInstalled(kh, "pin-range", "1.2.0");
      stubNpm({
        "pin-range@^1.2.0 version --json": '["1.2.0","1.2.5"]',
        "pin-range version time --json": JSON.stringify({ version: "2.0.0", time: { "1.2.5": new Date().toISOString() } }),
      });
      mockGetConfig.mockResolvedValue({ modules: ["pin-range@^1.2.0"] });
      await run("update", "--yes");
      expect(execFileSync.mock.calls.find((c) => c[1][0] === "install")![1]).toContain("pin-range@1.2.5");
      expect(getInstalledVersion("pin-range", kh)).toBe("1.2.5");
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });
  });
});
