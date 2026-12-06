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
const mockRunNpm = jest.fn();
jest.mock("../../../src/services/modules/npmSpec", () => ({
  ...jest.requireActual("../../../src/services/modules/npmSpec"),
  runNpm: (...args: unknown[]) => mockRunNpm(...args),
}));

import { readModulesLock } from "../../../src/services/modules/moduleLock";
import { ModulesService } from "../../../src/services/modules";
import {
  isFirstPartyModule,
  verifyFirstPartyIntegrity,
} from "../../../src/services/modules/firstParty";

const INTEGRITY = "sha512-GOOD";

function installFake(root: string, name: string, version: string, integrity: string | null = INTEGRITY, body = "") {
  const kh = path.join(root, ".knowhow");
  const dir = path.join(kh, "node_modules", ...name.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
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
  return { kh };
}

describe("first-party auto-trust (one release)", () => {
  describe("verifyFirstPartyIntegrity", () => {
    const installed = { version: "1.0.0", integrity: INTEGRITY };
    it("recognises only @tyvm/* names", () => {
      expect(isFirstPartyModule("@tyvm/knowhow-module-github")).toBe(true);
      expect(isFirstPartyModule("@tyvmx/evil")).toBe(false);
      expect(isFirstPartyModule("@evil/@tyvm/x")).toBe(false);
      expect(isFirstPartyModule("tyvm-thing")).toBe(false);
    });
    it("trusts when the registry integrity matches", () => {
      expect(verifyFirstPartyIntegrity("@tyvm/m", installed, { fetchIntegrity: () => INTEGRITY }).trusted).toBe(true);
    });
    it("does not trust a mismatch, an unreachable registry or a missing local integrity", () => {
      expect(verifyFirstPartyIntegrity("@tyvm/m", installed, { fetchIntegrity: () => "sha512-OTHER" }).trusted).toBe(false);
      expect(verifyFirstPartyIntegrity("@tyvm/m", installed, { fetchIntegrity: () => undefined }).trusted).toBe(false);
      expect(
        verifyFirstPartyIntegrity("@tyvm/m", { version: "1.0.0" }, { fetchIntegrity: () => INTEGRITY }).trusted
      ).toBe(false);
    });
    it("never trusts third-party modules, and can be switched off", () => {
      const fetchIntegrity = jest.fn(() => INTEGRITY);
      expect(verifyFirstPartyIntegrity("left-pad", installed, { fetchIntegrity }).trusted).toBe(false);
      expect(fetchIntegrity).not.toHaveBeenCalled();
      expect(
        verifyFirstPartyIntegrity("@tyvm/m", installed, { fetchIntegrity, env: { KNOWHOW_FIRST_PARTY_AUTOTRUST: "0" } as any })
          .trusted
      ).toBe(false);
    });
  });

  describe("ModulesService", () => {
    let root: string;
    let stderr: jest.SpyInstance;
    let warn: jest.SpyInstance;
    const ctx = () => ({ Events: { log: jest.fn() } } as any);
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "kh-firstparty-"));
      (global as any).__loaded = [];
      mockRunNpm.mockReset();
      stderr = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
      warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      delete process.env.KNOWHOW_MODULES_LOCK;
      delete process.env.KNOWHOW_FIRST_PARTY_AUTOTRUST;
    });
    afterEach(() => {
      stderr.mockRestore();
      warn.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
      delete (global as any).__loaded;
    });
    const load = (kh: string, name: string) =>
      new ModulesService().loadModulesFrom({ modules: [name] }, ctx(), [path.join(kh, "node_modules")]);

    it("loads an unlocked @tyvm module whose integrity matches the registry, and records the lock", async () => {
      mockRunNpm.mockReturnValue(Buffer.from(JSON.stringify(INTEGRITY)));
      const { kh } = installFake(root, "@tyvm/auto-mod", "1.0.0");
      await load(kh, "@tyvm/auto-mod");
      expect((global as any).__loaded).toEqual(["@tyvm/auto-mod"]);
      expect(readModulesLock(kh).modules["@tyvm/auto-mod"]).toMatchObject({
        version: "1.0.0",
        integrity: INTEGRITY,
        source: "first-party-auto",
      });
      // argv-only registry query for the exact installed version
      expect(mockRunNpm.mock.calls[0][0]).toEqual(["view", "@tyvm/auto-mod@1.0.0", "dist.integrity", "--json"]);
    });

    it("refuses an unlocked @tyvm module whose integrity differs from the registry", async () => {
      mockRunNpm.mockReturnValue(Buffer.from(JSON.stringify("sha512-REGISTRY")));
      const { kh } = installFake(root, "@tyvm/bad-mod", "1.0.0", INTEGRITY, "global.__EXECUTED_FP = true;");
      delete (global as any).__EXECUTED_FP;
      await load(kh, "@tyvm/bad-mod");
      expect((global as any).__EXECUTED_FP).toBeUndefined();
      expect(readModulesLock(kh).modules["@tyvm/bad-mod"]).toBeUndefined();
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toMatch(/refusing to load/);
    });

    it("refuses when the registry cannot be reached", async () => {
      mockRunNpm.mockImplementation(() => {
        throw new Error("ENOTFOUND");
      });
      const { kh } = installFake(root, "@tyvm/offline-mod", "1.0.0");
      await load(kh, "@tyvm/offline-mod");
      expect((global as any).__loaded).toEqual([]);
      expect(readModulesLock(kh).modules["@tyvm/offline-mod"]).toBeUndefined();
    });

    it("keeps the strict lock for third-party modules (no registry query at all)", async () => {
      mockRunNpm.mockReturnValue(Buffer.from(JSON.stringify(INTEGRITY)));
      const { kh } = installFake(root, "third-party-mod", "1.0.0");
      await load(kh, "third-party-mod");
      expect((global as any).__loaded).toEqual([]);
      expect(mockRunNpm).not.toHaveBeenCalled();
      expect(readModulesLock(kh).modules["third-party-mod"]).toBeUndefined();
    });
  });
});
