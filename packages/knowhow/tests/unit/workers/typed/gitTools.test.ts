import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { resolveRoot } from "../../../../src/workers/typed/confine";
import { typedTools } from "../../../../src/workers/typed";

let root: string;
let remoteDir: string;
let pwnDir: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

// Typed tools resolve the root from process.cwd(); point it at the temp repo.
let cwdSpy: jest.SpyInstance;

beforeEach(() => {
  const base = resolveRoot(fs.mkdtempSync(path.join(os.tmpdir(), "kh-git-")));
  root = path.join(base, "work");
  remoteDir = path.join(base, "remote.git");
  pwnDir = base;
  fs.mkdirSync(root);
  git(base, "init", "--bare", "-b", "main", remoteDir);
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "T");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "remote", "add", "origin", remoteDir);
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-m", "init");
  git(root, "push", "-u", "origin", "main");
  cwdSpy = jest.spyOn(process, "cwd").mockReturnValue(root);
});

afterEach(() => {
  cwdSpy.mockRestore();
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

const call = (name: string, args?: unknown) => (typedTools as any)[name](args) as Promise<any>;
const noSideEffects = () => {
  for (const f of ["pwned", "p2", "p3"]) {
    expect(fs.existsSync(path.join(pwnDir, f))).toBe(false);
    expect(fs.existsSync(path.join(root, f))).toBe(false);
  }
};

describe("read-only git tools", () => {
  it("kh_git_status", async () => {
    fs.writeFileSync(path.join(root, "b.txt"), "x");
    const r = await call("kh_git_status", { branch: true });
    expect(r.output).toContain("## main");
    expect(r.output).toContain("?? b.txt");
  });

  it("kh_git_diff modes", async () => {
    fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
    expect((await call("kh_git_diff", { mode: "unstaged" })).output).toContain("+two");
    expect((await call("kh_git_diff", { mode: "staged" })).output).toBe("");
    git(root, "add", "a.txt");
    expect((await call("kh_git_diff", { mode: "staged", path: "a.txt" })).output).toContain("+two");
    expect((await call("kh_git_diff", { mode: "head" })).output).toContain("+two");
    fs.writeFileSync(path.join(root, "new.txt"), "brand new\n");
    const u = await call("kh_git_diff", { mode: "untracked", path: "new.txt" });
    expect(u.error).toBeUndefined();
    expect(u.output).toContain("+brand new");
  });

  it("kh_git_diff validates mode, path and base refs", async () => {
    expect((await call("kh_git_diff", { mode: "bogus" })).error).toBe("bad_args");
    expect((await call("kh_git_diff", { mode: "untracked" })).error).toBe("bad_args");
    expect((await call("kh_git_diff", { mode: "unstaged", path: "../x" })).error).toBe("path_outside_root");
    expect((await call("kh_git_diff", { mode: "base", remote: "origin", base: "--output=/tmp/x" })).error).toBe("bad_ref");
  });

  it("kh_git_diff truncates large output", async () => {
    fs.writeFileSync(path.join(root, "a.txt"), "x".repeat(5000) + "\n");
    const r = await call("kh_git_diff", { mode: "unstaged", maxBytes: 1024 });
    expect(r.truncated).toBe(true);
    expect(r.output.length).toBeLessThanOrEqual(1024);
  });

  it("kh_git_branch_list", async () => {
    git(root, "branch", "feature/x");
    const r = await call("kh_git_branch_list", {});
    expect(r.current).toBe("main");
    const names = r.refs.map((x: any) => x.refname);
    expect(names).toEqual(expect.arrayContaining(["main", "feature/x", "origin/main"]));
    expect(r.refs.find((x: any) => x.refname === "main").head).toBe(true);
    const f = await call("kh_git_branch_list", { fetch: true });
    expect(f.fetched).toBe(true);
  });

  it("kh_git_remotes", async () => {
    const r = await call("kh_git_remotes");
    expect(r.remotes).toEqual([{ name: "origin", fetchUrl: remoteDir, pushUrl: remoteDir }]);
  });

  it("kh_git_unpushed", async () => {
    expect(await call("kh_git_unpushed", { remote: "origin", branch: "main" })).toEqual({ unpushed: false, count: 0 });
    fs.writeFileSync(path.join(root, "c.txt"), "c");
    git(root, "add", "c.txt");
    git(root, "commit", "-m", "c");
    expect(await call("kh_git_unpushed", { remote: "origin", branch: "main" })).toEqual({ unpushed: true, count: 1 });
    expect((await call("kh_git_unpushed", { remote: "origin", branch: "--x" })).error).toBe("bad_ref");
  });

  it("kh_git_repo_info", async () => {
    fs.writeFileSync(path.join(root, "d1"), "1");
    fs.writeFileSync(path.join(root, "d2"), "2");
    const r = await call("kh_git_repo_info", { dirtyLimit: 1 });
    expect(r).toMatchObject({ branch: "main", originUrl: remoteDir, prefix: "", remote: "origin", dirtyCount: 2 });
    expect(r.root).toBe(root);
    expect(r.head).toMatch(/^[0-9a-f]{40}$/);
    expect(r.dirty).toHaveLength(1);
  });

  it("kh_git_repo_info works from a subdirectory and reports the prefix", async () => {
    fs.mkdirSync(path.join(root, "sub"));
    cwdSpy.mockReturnValue(path.join(root, "sub"));
    const r = await call("kh_git_repo_info", {});
    expect(r.prefix).toBe("sub/");
    expect(r.root).toBe(root);
  });
});

describe("mutating git tools", () => {
  it("kh_git_checkout create / switch / track", async () => {
    expect((await call("kh_git_checkout", { name: "topic", create: true })).ok).toBe(true);
    expect(git(root, "branch", "--show-current").trim()).toBe("topic");
    expect((await call("kh_git_checkout", { name: "main" })).ok).toBe(true);
    git(root, "push", "origin", "main:remote-only");
    const t = await call("kh_git_checkout", { name: "remote-only", track: { remote: "origin", fetchFirst: true } });
    expect(t.ok).toBe(true);
    expect(git(root, "branch", "--show-current").trim()).toBe("remote-only");
    const bad = await call("kh_git_checkout", { name: "does-not-exist" });
    expect(bad.error).toBe("checkout_failed");
  });

  it("kh_git_commit stages only the given paths and commits literal messages", async () => {
    fs.writeFileSync(path.join(root, "keep.txt"), "k");
    fs.writeFileSync(path.join(root, "other.txt"), "o");
    const message = "feat: $(touch ../pwned) `touch p2`; \"quoted\" 'single'\n\nbody line && touch p3";
    const r = await call("kh_git_commit", { message, paths: ["keep.txt"] });
    expect(r).toMatchObject({ committed: true });
    expect(git(root, "log", "-1", "--format=%B").trim()).toBe(message);
    expect(git(root, "status", "--porcelain")).toContain("?? other.txt");
    noSideEffects();
  });

  it("kh_git_commit treats file names literally (no glob, no shell)", async () => {
    const weird = 'x"; touch pwned; `touch p2`.txt';
    fs.writeFileSync(path.join(root, weird), "w");
    fs.writeFileSync(path.join(root, "x1.txt"), "glob victim");
    const r = await call("kh_git_commit", { message: "weird", paths: [weird] });
    expect(r.committed).toBe(true);
    expect(git(root, "ls-files", "-z").split("\0")).toContain(weird);
    expect(git(root, "status", "--porcelain")).toContain("x1.txt");
    noSideEffects();
    fs.writeFileSync(path.join(root, "g1.txt"), "g");
    const star = await call("kh_git_commit", { message: "glob", paths: ["*.txt"] });
    expect(star.committed).toBe(false); // literal '*.txt' matches no file
    expect(git(root, "status", "--porcelain")).toContain("?? g1.txt");
  });

  it("kh_git_commit validates its arguments", async () => {
    expect((await call("kh_git_commit", { message: "", paths: ["a.txt"] })).error).toBe("bad_message");
    expect((await call("kh_git_commit", { message: "m", paths: [] })).error).toBe("bad_paths");
    expect((await call("kh_git_commit", { message: "m", paths: "a.txt" })).error).toBe("bad_paths");
    expect((await call("kh_git_commit", { message: "m", paths: ["../x"] })).error).toBe("path_outside_root");
    expect((await call("kh_git_commit", { message: "m", paths: ["a.txt"], push: true, remote: "--upload-pack=x" })).error).toBe("bad_ref");
    expect((await call("kh_git_commit", { message: "m", paths: ["a.txt"], push: true, branch: "a:b" })).error).toBe("bad_ref");
    expect((await call("kh_git_commit", { message: "m".repeat(10001), paths: ["a.txt"] })).error).toBe("bad_message");
  });

  it("kh_git_commit with push, kh_git_push and kh_git_pull", async () => {
    fs.writeFileSync(path.join(root, "p.txt"), "p");
    const r = await call("kh_git_commit", { message: "pushed", paths: ["p.txt"], push: true, remote: "origin", branch: "main" });
    expect(r).toMatchObject({ committed: true, pushed: true });
    expect(git(remoteDir, "log", "-1", "--format=%s").trim()).toBe("pushed");

    // advance the remote from a second clone, then pull
    const other = path.join(path.dirname(root), "other");
    git(path.dirname(root), "clone", remoteDir, other);
    git(other, "config", "user.email", "o@example.com");
    git(other, "config", "user.name", "O");
    fs.writeFileSync(path.join(other, "o.txt"), "o");
    git(other, "add", "o.txt");
    git(other, "commit", "-m", "from other");
    git(other, "push", "origin", "main");
    const pull = await call("kh_git_pull", { remote: "origin", branch: "main" });
    expect(pull.error).toBeUndefined();
    expect(fs.existsSync(path.join(root, "o.txt"))).toBe(true);

    fs.writeFileSync(path.join(root, "q.txt"), "q");
    git(root, "add", "q.txt");
    git(root, "commit", "-m", "q");
    expect((await call("kh_git_push", { remote: "origin", branch: "main" })).error).toBeUndefined();
    expect(git(remoteDir, "log", "-1", "--format=%s").trim()).toBe("q");
  });

  it("kh_git_push and kh_git_pull never take refspecs or option-like refs", async () => {
    for (const bad of ["--upload-pack=touch pwned", "-x", "a..b", "$(touch pwned)", ";touch pwned", "+main", "main:evil", "HEAD:refs/heads/x"]) {
      expect((await call("kh_git_push", { remote: "origin", branch: bad })).error).toBe("bad_ref");
      expect((await call("kh_git_pull", { remote: "origin", branch: bad })).error).toBe("bad_ref");
      expect((await call("kh_git_push", { remote: bad, branch: "main" })).error).toBe("bad_ref");
      expect((await call("kh_git_checkout", { name: bad })).error).toBe("bad_ref");
      expect((await call("kh_git_remote_rename", { from: "origin", to: bad })).error).toBe("bad_ref");
      expect((await call("kh_git_remote_rename", { from: bad, to: "x" })).error).toBe("bad_ref");
    }
    expect(git(remoteDir, "branch", "--list").includes("evil")).toBe(false);
    noSideEffects();
  });

  it("kh_git_remote_rename", async () => {
    const r = await call("kh_git_remote_rename", { from: "origin", to: "upstream" });
    expect(r.error).toBeUndefined();
    expect(git(root, "remote").trim()).toBe("upstream");
  });
});

describe("tool wrapper", () => {
  it("returns {error,message} for bad args instead of throwing", async () => {
    expect((await call("kh_git_status", "nope")).error).toBe("bad_args");
    expect((await call("kh_git_status", [1])).error).toBe("bad_args");
    expect(await call("kh_git_status", undefined)).toHaveProperty("output");
  });

  it("returns an error outside a repository", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "kh-plain-"));
    cwdSpy.mockReturnValue(resolveRoot(plain));
    try {
      expect((await call("kh_git_repo_info", {})).error).toBe("not_a_repo");
      expect((await call("kh_git_status", {})).error).toBe("git_failed");
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});
