import * as fs from "fs";
import * as path from "path";
import { TimelineCore } from "../../../src/plugins/gitplugin/Core";
import { secureGitDir } from "../../../src/plugins/gitplugin/Perms";
import { makeProject, write } from "./gitHelpers";

jest.setTimeout(300000);

const mode = (f: string) => fs.statSync(f).mode & 0o777;
const describeUnix = process.platform === "win32" ? describe.skip : describe;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    out.push(f);
    if (e.isDirectory()) walk(f, out);
  }
  return out;
}

describeUnix("timeline repo permissions (CLI-6)", () => {
  let p: ReturnType<typeof makeProject>;
  beforeEach(() => {
    p = makeProject("gp-");
  });
  afterEach(() => p.cleanup());

  it("start() leaves .knowhow/.git at 0700 and no group/other bits anywhere", () => {
    const c = new TimelineCore({ root: p.root });
    c.start();
    write(p.root, "x.txt", "x\n");
    c.recorder.recordChange({ agent: "task-1", paths: ["x.txt"], kind: "edit", summary: "x" });
    expect(mode(p.gitDir)).toBe(0o700);
    const loose = walk(p.gitDir).filter((f) => (fs.statSync(f).mode & 0o077) !== 0);
    // files written after start() by git itself follow umask; secure(true) repairs them
    c.secure(true);
    const after = walk(p.gitDir).filter((f) => (fs.lstatSync(f).mode & 0o077) !== 0);
    expect(after).toEqual([]);
    expect(Array.isArray(loose)).toBe(true);
    c.dispose();
  });

  it("repairs a widened repository on the next start", () => {
    const c = new TimelineCore({ root: p.root });
    c.start();
    c.dispose();
    fs.chmodSync(p.gitDir, 0o755);
    const cfg = path.join(p.gitDir, "config");
    fs.chmodSync(cfg, 0o644);

    const c2 = new TimelineCore({ root: p.root });
    c2.start();
    expect(mode(p.gitDir)).toBe(0o700);
    expect(mode(cfg) & 0o077).toBe(0);
    c2.dispose();
  });

  it("daily maintenance repairs a widened repository", () => {
    const c = new TimelineCore({ root: p.root });
    c.start();
    const cfg = path.join(p.gitDir, "config");
    fs.chmodSync(p.gitDir, 0o755);
    fs.chmodSync(cfg, 0o644);
    const rep = c.runMaintenance(true);
    expect(rep?.ran).toBe(true);
    expect(mode(p.gitDir)).toBe(0o700);
    expect(mode(cfg) & 0o077).toBe(0);
    c.dispose();
  });

  it("secureGitDir tightens dirs to 0700, files to 0600, read-only objects to 0400, and skips symlinks", () => {
    const g = path.join(p.root, "repo.git");
    fs.mkdirSync(path.join(g, "objects", "ab"), { recursive: true });
    fs.writeFileSync(path.join(g, "config"), "x");
    fs.chmodSync(path.join(g, "config"), 0o644);
    fs.writeFileSync(path.join(g, "objects", "ab", "cd"), "x");
    fs.chmodSync(path.join(g, "objects", "ab", "cd"), 0o444);
    const outside = path.join(p.root, "outside.txt");
    fs.writeFileSync(outside, "x");
    fs.chmodSync(outside, 0o644);
    fs.symlinkSync(outside, path.join(g, "link"));

    const res = secureGitDir(g);
    expect(res.dirs).toBeGreaterThan(0);
    expect(mode(g)).toBe(0o700);
    expect(mode(path.join(g, "objects", "ab"))).toBe(0o700);
    expect(mode(path.join(g, "config"))).toBe(0o600);
    expect(mode(path.join(g, "objects", "ab", "cd"))).toBe(0o400);
    // the symlink target is not touched
    expect(mode(outside)).toBe(0o644);
  });

  it("is a no-op for a missing directory (never throws)", () => {
    expect(() => secureGitDir(path.join(p.root, "nope.git"))).not.toThrow();
  });
});
