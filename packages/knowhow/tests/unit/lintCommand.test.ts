import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { buildLintInvocation, safeFileArg, splitArgv } from "../../src/utils/lintCommand";

const HOSTILE = [
  'a"; touch pwned; `x`.ts',
  "$(touch pwned).ts",
  "sp ace.ts",
  "new\nline.ts",
  "-rf.ts",
  "a'b.ts",
  "x;touch pwned;.ts",
];

describe("lint command construction (sf4)", () => {
  it("rejects NUL and empty paths", () => {
    expect(() => safeFileArg("a\0b.ts")).toThrow(/NUL/);
    expect(() => safeFileArg("")).toThrow();
  });

  it("prefixes a leading '-' so the file is never an option", () => {
    expect(safeFileArg("-rf.ts")).toBe("./-rf.ts");
  });

  it("splitArgv honours quotes and does no expansion", () => {
    expect(splitArgv(`eslint --fix "my dir/$1" 'a b'`)).toEqual(["eslint", "--fix", "my dir/$1", "a b"]);
  });

  it("posix: file is a positional argument, never part of the script", () => {
    for (const f of HOSTILE) {
      const inv = buildLintInvocation("npx eslint $1", f, "linux");
      expect(inv.file).toBe("/bin/sh");
      expect(inv.args[0]).toBe("-c");
      expect(inv.args[1]).not.toContain(f);
      expect(inv.args[1]).toBe('npx eslint "$1"');
      expect(inv.args[3]).toBe(safeFileArg(f));
    }
  });

  it("windows: argv-only, file is exactly one element", () => {
    for (const f of HOSTILE) {
      const inv = buildLintInvocation("eslint --fix $1", f, "win32");
      expect(inv.file).toBe("eslint");
      expect(inv.args).toEqual(["--fix", safeFileArg(f)]);
    }
  });

  it("really runs with hostile names without executing them", () => {
    if (process.platform === "win32") return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-"));
    try {
      for (const f of HOSTILE) {
        const inv = buildLintInvocation('printf "%s" $1', f);
        const out = execFileSync(inv.file, inv.args, { cwd: dir, encoding: "utf8" });
        expect(out).toBe(safeFileArg(f));
      }
      expect(fs.existsSync(path.join(dir, "pwned"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps shell features of the trusted template (&&) working", () => {
    if (process.platform === "win32") return;
    const inv = buildLintInvocation('printf a && printf "%s" $1', "x y.ts");
    expect(execFileSync(inv.file, inv.args, { encoding: "utf8" })).toBe("ax y.ts");
  });
});
