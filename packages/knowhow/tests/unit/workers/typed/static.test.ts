import * as fs from "fs";
import * as path from "path";
import { typedToolDefinitions, typedTools, TYPED_TOOL_NAMES } from "../../../../src/workers/typed";
import { resolveWorkerToolNames, WORKER_RAW_SHELL_TOOLS } from "../../../../src/workers/toolAccess";

const dir = path.join(__dirname, "../../../../src/workers/typed");
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));

describe("typed tools never reach a shell (static)", () => {
  it.each(files)("%s has no shell execution primitives", (f) => {
    const src = fs
      .readFileSync(path.join(dir, f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(src).not.toMatch(/shell\s*:\s*true/);
    expect(src).not.toMatch(/\bexecSync\s*\(/);
    expect(src).not.toMatch(/\bspawnSync\s*\(/);
    expect(src).not.toMatch(/(?<![.\w])exec\s*\(/); // bare exec(); RegExp#exec is fine
    expect(src).not.toMatch(/\bexecCommand\b/);
    expect(src).not.toMatch(/child_process["']\)?\s*\.exec\b/);
  });

  it("only execFile with shell:false is used", () => {
    const git = fs.readFileSync(path.join(dir, "git.ts"), "utf8");
    expect(git).toMatch(/execFile\(/);
    expect(git).toMatch(/shell:\s*false/);
  });
});

describe("typed tool registry", () => {
  const expected = [
    "kh_fs_list", "kh_fs_read", "kh_fs_write", "kh_git_status", "kh_git_diff", "kh_git_branch_list",
    "kh_git_checkout", "kh_git_pull", "kh_git_push", "kh_git_commit", "kh_git_remotes",
    "kh_git_remote_rename", "kh_git_unpushed", "kh_git_repo_info", "kh_download_file",
    "kh_fs_stat", "kh_fs_read_range", "kh_media_download", "kh_media_upload",
  ];

  it("exposes every kh_* tool from the contract, with a definition and an implementation", () => {
    expect([...TYPED_TOOL_NAMES].sort()).toEqual([...expected].sort());
    expect(typedToolDefinitions.map((d) => d.function.name).sort()).toEqual([...expected].sort());
    for (const n of expected) expect(typeof (typedTools as any)[n]).toBe("function");
  });

  it("definitions are non-positional typed objects with required fields declared in properties", () => {
    for (const d of typedToolDefinitions) {
      const p: any = d.function.parameters;
      expect(p.type).toBe("object");
      expect(p.positional).toBe(false);
      for (const r of p.required ?? []) expect(Object.keys(p.properties)).toContain(r);
    }
  });

  it("typed tools survive the no-full-access filter (they are not raw shell tools)", () => {
    for (const n of expected) expect(WORKER_RAW_SHELL_TOOLS).not.toContain(n);
    const kept = resolveWorkerToolNames(undefined, [...expected, "execCommand"], false);
    for (const n of expected) expect(kept).toContain(n);
    expect(kept).not.toContain("execCommand");
  });
});
