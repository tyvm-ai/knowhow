import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ALL_CAPABILITIES,
  capabilitiesKey,
  describeCapabilities,
  diffCapabilities,
  normalizeCapabilities,
  parseCapabilities,
  readModuleCapabilities,
} from "../../../src/services/modules/capabilities";

const none = { shell: false, network: false, filesOutsideProject: false, secrets: false };

describe("module capabilities", () => {
  it("undeclared means EVERYTHING", () => {
    for (const pkg of [{}, { knowhow: {} }, { knowhow: { capabilities: null } }, { knowhow: { capabilities: [] } }, null, "x"]) {
      const r = parseCapabilities(pkg);
      expect(r.declared).toBe(false);
      expect(r.capabilities).toEqual(ALL_CAPABILITIES);
    }
  });

  it("declared: missing names are false, listed ones are honoured", () => {
    const r = parseCapabilities({ knowhow: { capabilities: { shell: true } } });
    expect(r.declared).toBe(true);
    expect(r.capabilities).toEqual({ ...none, shell: true });
  });

  it("a non-boolean value fails towards MORE capability", () => {
    const r = parseCapabilities({ knowhow: { capabilities: { shell: "no", secrets: 0 } } });
    expect(r.capabilities.shell).toBe(true);
    expect(r.capabilities.secrets).toBe(true);
  });

  it("network hosts are lowercased, deduplicated and sorted; '*' means any", () => {
    const a = parseCapabilities({ knowhow: { capabilities: { network: ["B.com", "a.com", "b.com", " "] } } });
    expect(a.capabilities.network).toEqual(["a.com", "b.com"]);
    expect(parseCapabilities({ knowhow: { capabilities: { network: ["a.com", "*"] } } }).capabilities.network).toBe(true);
    expect(parseCapabilities({ knowhow: { capabilities: { network: [] } } }).capabilities.network).toBe(false);
  });

  it("the same declaration always gives the same key (order independent)", () => {
    const x = parseCapabilities({ knowhow: { capabilities: { secrets: true, network: ["b", "a"], shell: false } } });
    const y = parseCapabilities({ knowhow: { capabilities: { shell: false, network: ["a", "b"], secrets: true } } });
    expect(capabilitiesKey(x.capabilities)).toBe(capabilitiesKey(y.capabilities));
  });

  it("normalizeCapabilities: garbage or missing -> granted", () => {
    expect(normalizeCapabilities(undefined)).toEqual(ALL_CAPABILITIES);
    expect(normalizeCapabilities("x")).toEqual(ALL_CAPABILITIES);
    expect(normalizeCapabilities([])).toEqual(ALL_CAPABILITIES);
    expect(normalizeCapabilities({ shell: false })).toEqual({ ...ALL_CAPABILITIES, shell: false });
    expect(normalizeCapabilities(none)).toEqual(none);
  });

  describe("diffCapabilities", () => {
    it("no change", () => {
      expect(diffCapabilities(none, none)).toEqual({ added: [], removed: [], grows: false });
    });
    it("added capabilities grow", () => {
      const d = diffCapabilities(none, { ...none, shell: true, secrets: true, network: true });
      expect(d.grows).toBe(true);
      expect(d.added).toEqual(expect.arrayContaining(["shell", "secrets", "network: any host"]));
    });
    it("narrowing is not growth", () => {
      const d = diffCapabilities(ALL_CAPABILITIES, none);
      expect(d.grows).toBe(false);
      expect(d.removed).toEqual(expect.arrayContaining(["shell", "secrets", "filesOutsideProject", "network"]));
    });
    it("new network host grows; dropping a host does not; any host -> hosts narrows", () => {
      expect(diffCapabilities({ ...none, network: ["a.com"] }, { ...none, network: ["a.com", "b.com"] }).grows).toBe(true);
      expect(diffCapabilities({ ...none, network: ["a.com", "b.com"] }, { ...none, network: ["a.com"] }).grows).toBe(false);
      expect(diffCapabilities({ ...none, network: true }, { ...none, network: ["a.com"] }).grows).toBe(false);
      expect(diffCapabilities({ ...none, network: ["a.com"] }, { ...none, network: true }).grows).toBe(true);
      expect(diffCapabilities(none, { ...none, network: ["a.com"] }).grows).toBe(true);
    });
  });

  it("describeCapabilities", () => {
    expect(describeCapabilities(none)).toBe("none");
    expect(describeCapabilities({ ...none, shell: true, network: ["a.com"] })).toBe("shell, network (a.com)");
  });

  it("readModuleCapabilities reads package.json; unreadable -> everything, undeclared", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kh-cap-"));
    try {
      expect(readModuleCapabilities(dir)).toEqual({ capabilities: ALL_CAPABILITIES, declared: false });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ knowhow: { capabilities: { network: true } } }));
      expect(readModuleCapabilities(dir)).toEqual({ capabilities: { ...none, network: true }, declared: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("every first-party module in this repo declares capabilities", () => {
    const pkgs = path.resolve(__dirname, "../../../..");
    const dirs = fs.readdirSync(pkgs).filter((d) => d.startsWith("knowhow-module-"));
    if (dirs.length === 0) return; // published package layout: nothing to check
    for (const d of dirs) {
      const f = path.join(pkgs, d, "package.json");
      if (!fs.existsSync(f)) continue;
      const decl = parseCapabilities(JSON.parse(fs.readFileSync(f, "utf8")));
      expect({ module: d, declared: decl.declared }).toEqual({ module: d, declared: true });
    }
  });
});
