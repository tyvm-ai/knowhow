import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resolveRoot } from "../../../../src/workers/typed/confine";
import { typedTools } from "../../../../src/workers/typed";

let root: string;
let outside: string;
let cwdSpy: jest.SpyInstance;
const BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

beforeEach(() => {
  const base = resolveRoot(fs.mkdtempSync(path.join(os.tmpdir(), "kh-range-")));
  root = path.join(base, "work");
  outside = path.join(base, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, "a.mp4"), BYTES);
  fs.writeFileSync(path.join(root, "notes.txt"), "hi");
  fs.writeFileSync(path.join(root, ".git", "x.mp4"), "g");
  fs.writeFileSync(path.join(outside, "s.mp4"), "secret");
  cwdSpy = jest.spyOn(process, "cwd").mockReturnValue(root);
});
afterEach(() => cwdSpy.mockRestore());

describe("kh_fs_stat", () => {
  it("returns size, mtime and mime", async () => {
    const r: any = await typedTools.kh_fs_stat({ path: "a.mp4" });
    expect(r).toMatchObject({ path: "a.mp4", size: 256, mime: "video/mp4" });
    expect(typeof r.mtimeMs).toBe("number");
  });
  it("refuses directories, escapes, .git and missing files", async () => {
    expect(((await typedTools.kh_fs_stat({ path: "." })) as any).error).toBeTruthy();
    expect(((await typedTools.kh_fs_stat({ path: "../outside/s.mp4" })) as any).error).toBe("path_outside_root");
    expect(((await typedTools.kh_fs_stat({ path: ".git/x.mp4" })) as any).error).toBe("forbidden_path");
    expect(((await typedTools.kh_fs_stat({ path: "nope.mp4" })) as any).error).toBe("read_failed");
    expect(((await typedTools.kh_fs_stat({ path: "a\0.mp4" })) as any).error).toBe("bad_path");
  });
});

describe("kh_fs_read_range", () => {
  it("reads a middle range as base64", async () => {
    const r: any = await typedTools.kh_fs_read_range({ path: "a.mp4", offset: 10, length: 5 });
    expect(r).toMatchObject({ size: 256, offset: 10, length: 5, mime: "video/mp4" });
    expect(Buffer.from(r.data, "base64")).toEqual(BYTES.subarray(10, 15));
  });
  it("clamps at EOF and returns empty past EOF", async () => {
    const r: any = await typedTools.kh_fs_read_range({ path: "a.mp4", offset: 250, length: 100 });
    expect(r.length).toBe(6);
    expect(Buffer.from(r.data, "base64")).toEqual(BYTES.subarray(250));
    const e: any = await typedTools.kh_fs_read_range({ path: "a.mp4", offset: 256, length: 10 });
    expect(e).toMatchObject({ length: 0, data: "" });
  });
  it("caps a single read at 4 MB", async () => {
    fs.writeFileSync(path.join(root, "big.webm"), Buffer.alloc(5 * 1024 * 1024, 1));
    const r: any = await typedTools.kh_fs_read_range({ path: "big.webm", offset: 0, length: 1e9 });
    expect(r.length).toBe(4 * 1024 * 1024);
    expect(r.mime).toBe("video/webm");
  });
  it.each([
    [{ offset: -1, length: 5 }],
    [{ offset: 1.5, length: 5 }],
    [{ offset: 0, length: 0 }],
    [{ offset: "x", length: 5 }],
  ])("rejects bad numbers %j", async (n) => {
    expect(((await typedTools.kh_fs_read_range({ path: "a.mp4", ...n })) as any).error).toBe("bad_args");
  });
  it("only serves video types", async () => {
    expect(((await typedTools.kh_fs_read_range({ path: "notes.txt", offset: 0, length: 2 })) as any).error).toBe(
      "unsupported_type"
    );
  });
  it("refuses traversal, symlink escapes, .git and directories", async () => {
    fs.symlinkSync(path.join(outside, "s.mp4"), path.join(root, "link.mp4"));
    fs.symlinkSync(outside, path.join(root, "dirlink"));
    const bad = ["../outside/s.mp4", "link.mp4", "dirlink/s.mp4", ".git/x.mp4", "."];
    for (const p of bad) {
      const r: any = await typedTools.kh_fs_read_range({ path: p, offset: 0, length: 5 });
      expect(r.error).toBeTruthy();
      expect(r.data).toBeUndefined();
    }
  });
  it("refuses non-regular files named like videos (directory)", async () => {
    fs.mkdirSync(path.join(root, "dir.mp4"));
    const r: any = await typedTools.kh_fs_read_range({ path: "dir.mp4", offset: 0, length: 5 });
    expect(r.error).toBe("not_a_file");
  });
});
