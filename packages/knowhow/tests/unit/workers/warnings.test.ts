import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  hostMountsOf,
  legacyAllowedToolsWarning,
  sandboxMountsWarning,
  warnOnce,
} from "../../../src/workers/warnings";
import { WORKER_RAW_SHELL_TOOLS } from "../../../src/workers/toolAccess";

describe("worker warnings (sf4)", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "warn-"));
    file = path.join(dir, "state", "worker-warnings.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe("legacyAllowedToolsWarning", () => {
    it("fires for configs naming a raw shell tool and names --full-access", () => {
      const w = legacyAllowedToolsWarning(["readFile", WORKER_RAW_SHELL_TOOLS[0]], false)!;
      expect(w).toContain("--full-access");
      expect(w).toContain(WORKER_RAW_SHELL_TOOLS[0]);
    });
    it("is silent for no list, safe lists and --full-access", () => {
      expect(legacyAllowedToolsWarning(undefined, false)).toBeUndefined();
      expect(legacyAllowedToolsWarning(["readFile", "startAgentTask"], false)).toBeUndefined();
      expect(legacyAllowedToolsWarning([WORKER_RAW_SHELL_TOOLS[0]], true)).toBeUndefined();
    });
    it("does not modify the configured list", () => {
      const list = ["readFile", WORKER_RAW_SHELL_TOOLS[0]];
      const copy = [...list];
      legacyAllowedToolsWarning(list, false);
      expect(list).toEqual(copy);
    });
  });

  describe("warnOnce", () => {
    it("prints once per key and persists with mode 0600", () => {
      const out: string[] = [];
      expect(warnOnce("k", "hello", (t) => out.push(t), file)).toBe(true);
      expect(warnOnce("k", "hello", (t) => out.push(t), file)).toBe(false);
      expect(out).toEqual(["hello"]);
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(warnOnce("other", "x", (t) => out.push(t), file)).toBe(true);
    });
    it("does nothing without text, and survives a missing/corrupt state file", () => {
      const out: string[] = [];
      expect(warnOnce("k", undefined, (t) => out.push(t), file)).toBe(false);
      expect(fs.existsSync(file)).toBe(false);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{not json");
      expect(warnOnce("k", "t", (t) => out.push(t), file)).toBe(true);
      expect(out).toEqual(["t"]);
    });
  });

  describe("sandbox mounts", () => {
    it("parses host:container[:mode]", () => {
      expect(hostMountsOf(["/a:/b", "/c:/d:ro", "named-volume", ""])).toEqual([
        { host: "/a", container: "/b", mode: "rw" },
        { host: "/c", container: "/d", mode: "ro" },
      ]);
      expect(hostMountsOf(undefined)).toEqual([]);
    });
    it("warns listing each mount and its mode; silent when none", () => {
      const w = sandboxMountsWarning(["/home/u/.knowhow:/root/.knowhow", "/src:/src:ro"])!;
      expect(w).toContain("/home/u/.knowhow -> /root/.knowhow (rw)");
      expect(w).toContain("/src -> /src (ro)");
      expect(sandboxMountsWarning([])).toBeUndefined();
    });
  });
});
