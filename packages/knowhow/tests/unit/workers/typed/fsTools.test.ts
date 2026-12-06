import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { confinePath, isSafeRef, assertRef, resolveRoot, TypedToolError } from "../../../../src/workers/typed/confine";
import { khFsList, khFsRead, khFsWrite } from "../../../../src/workers/typed/fsTools";

let root: string;
let outside: string;

beforeEach(() => {
  root = resolveRoot(fs.mkdtempSync(path.join(os.tmpdir(), "kh-root-")));
  outside = resolveRoot(fs.mkdtempSync(path.join(os.tmpdir(), "kh-out-")));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, "src", "a.txt"), "hello\nworld\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof TypedToolError ? e.code : "other";
  }
};

describe("confinePath", () => {
  it("accepts inside paths, including not-yet-existing ones", () => {
    expect(confinePath(root, "src/a.txt")).toBe(path.join(root, "src", "a.txt"));
    expect(confinePath(root, "src/new/deep.txt")).toBe(path.join(root, "src", "new", "deep.txt"));
  });

  it.each(["../x", "src/../../x", "/etc/passwd", "a\0b"])("rejects %j", (p) => {
    expect(() => confinePath(root, p)).toThrow(TypedToolError);
  });

  it("rejects non-strings and empty paths", () => {
    expect(() => confinePath(root, 5 as any)).toThrow(TypedToolError);
    expect(() => confinePath(root, "")).toThrow(TypedToolError);
    expect(confinePath(root, "", { allowEmpty: true })).toBe(root);
  });

  it("allows a sibling-named dir prefix check to be exact (root-evil is not inside root)", () => {
    const evil = root + "-evil";
    fs.mkdirSync(evil);
    try {
      expect(() => confinePath(root, evil)).toThrow(TypedToolError);
    } finally {
      fs.rmSync(evil, { recursive: true, force: true });
    }
  });

  it("rejects a symlink pointing outside the root (file and directory, existing or not)", () => {
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
    fs.symlinkSync(outside, path.join(root, "linkdir"));
    expect(() => confinePath(root, "link.txt")).toThrow(/symlink/);
    expect(() => confinePath(root, "linkdir")).toThrow(/symlink/);
    expect(() => confinePath(root, "linkdir/new-file.txt")).toThrow(/symlink/);
  });

  it("rejects a dangling symlink", () => {
    fs.symlinkSync(path.join(outside, "nope"), path.join(root, "dangling"));
    expect(() => confinePath(root, "dangling")).toThrow(TypedToolError);
  });

  it("allows a symlink that stays inside the root", () => {
    fs.symlinkSync(path.join(root, "src"), path.join(root, "alias"));
    expect(() => confinePath(root, "alias/a.txt")).not.toThrow();
  });
});

describe("ref validation", () => {
  it.each([
    "--upload-pack=touch pwned",
    "-x",
    "a..b",
    "$(touch pwned)",
    ";touch pwned",
    "`touch pwned`",
    "+main",
    "a:b",
    "a b",
    "a\nb",
    "",
    "foo.lock",
    "a@{1}",
    "/abs",
    "x//y",
    "trailing/",
  ])("rejects %j", (name) => {
    expect(isSafeRef(name)).toBe(false);
    expect(() => assertRef(name)).toThrow(TypedToolError);
  });

  it.each(["main", "feature/foo-bar", "release-1.2.3", "origin", "user@host"])("accepts %j", (name) => {
    expect(isSafeRef(name)).toBe(true);
  });

  it("rejects non-strings", () => {
    expect(isSafeRef(undefined)).toBe(false);
    expect(isSafeRef(["main"])).toBe(false);
  });
});

describe("kh_fs_list", () => {
  it("lists entries without node_modules/.git and supports depth", async () => {
    fs.mkdirSync(path.join(root, "node_modules"));
    const flat = await khFsList({ path: "" }, root);
    expect(flat.entries.map((e) => e.path)).toEqual(["src"]);
    const deep = await khFsList({ depth: 2 }, root);
    expect(deep.entries.map((e) => e.path)).toEqual(["src", "src/a.txt"]);
    expect(deep.entries[1]).toMatchObject({ type: "file", size: 12 });
  });

  it("does not list symlinks and refuses escaping paths", async () => {
    fs.symlinkSync(outside, path.join(root, "linkdir"));
    const r = await khFsList({ path: "" }, root);
    expect(r.entries.find((e) => e.path === "linkdir")).toBeUndefined();
    expect(await code(khFsList({ path: "linkdir" }, root))).toBe("path_outside_root");
    expect(await code(khFsList({ path: ".." }, root))).toBe("path_outside_root");
  });
});

describe("kh_fs_read", () => {
  it("reads text", async () => {
    const r = await khFsRead({ path: "src/a.txt" }, root);
    expect(r).toMatchObject({ path: "src/a.txt", content: "hello\nworld\n" });
  });

  it("flags binary and truncates at maxBytes", async () => {
    fs.writeFileSync(path.join(root, "bin"), Buffer.from([1, 0, 2, 3]));
    expect(await khFsRead({ path: "bin" }, root)).toMatchObject({ binary: true, size: 4 });
    const r: any = await khFsRead({ path: "src/a.txt", maxBytes: 5 }, root);
    expect(r.content).toBe("hello");
    expect(r.truncated).toBe(true);
  });

  it("refuses escapes and directories", async () => {
    expect(await code(khFsRead({ path: "../" + path.basename(outside) + "/secret.txt" }, root))).toBe("path_outside_root");
    expect(await code(khFsRead({ path: path.join(outside, "secret.txt") }, root))).toBe("path_outside_root");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
    expect(await code(khFsRead({ path: "link.txt" }, root))).toBe("path_outside_root");
    expect(await code(khFsRead({ path: "src" }, root))).toBe("not_a_file");
    expect(await code(khFsRead({ path: "missing" }, root))).toBe("read_failed");
  });
});

describe("kh_fs_write", () => {
  it("writes atomically and leaves no temp files", async () => {
    const r = await khFsWrite({ path: "src/b.txt", content: "data" }, root);
    expect(r).toEqual({ path: "src/b.txt", bytes: 4, created: true });
    expect(fs.readFileSync(path.join(root, "src", "b.txt"), "utf8")).toBe("data");
    await khFsWrite({ path: "src/b.txt", content: "data2" }, root);
    expect(fs.readdirSync(path.join(root, "src")).sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("refuses .git, escapes, missing parents, symlink targets and non-string content", async () => {
    expect(await code(khFsWrite({ path: ".git/hooks/pre-commit", content: "x" }, root))).toBe("forbidden_path");
    expect(await code(khFsWrite({ path: ".git/config", content: "x" }, root))).toBe("forbidden_path");
    expect(await code(khFsWrite({ path: "../evil.txt", content: "x" }, root))).toBe("path_outside_root");
    expect(await code(khFsWrite({ path: "nodir/x.txt", content: "x" }, root))).toBe("parent_missing");
    fs.symlinkSync(path.join(root, "src", "a.txt"), path.join(root, "inlink"));
    expect(await code(khFsWrite({ path: "inlink", content: "x" }, root))).toBe("not_a_file");
    expect(await code(khFsWrite({ path: "x", content: 5 as any }, root))).toBe("bad_content");
    expect(fs.existsSync(path.join(root, "..", "evil.txt"))).toBe(false);
  });

  it("does not follow a symlinked directory out of the root", async () => {
    fs.symlinkSync(outside, path.join(root, "linkdir"));
    expect(await code(khFsWrite({ path: "linkdir/pwn.txt", content: "x" }, root))).toBe("path_outside_root");
    expect(fs.existsSync(path.join(outside, "pwn.txt"))).toBe(false);
  });
});
