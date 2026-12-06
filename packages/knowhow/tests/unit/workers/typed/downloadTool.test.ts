import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const downloadFile = jest.fn(async (_c: any, _s: any, _remote: string, local: string) => {
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, "hello");
});
jest.mock("../../../../src/fileSync", () => ({ downloadFile: (...a: any[]) => (downloadFile as any)(...a) }));
jest.mock("../../../../src/services/KnowhowClient", () => ({
  KNOWHOW_API_URL: "http://x",
  KnowhowSimpleClient: class {},
}));
jest.mock("../../../../src/services/S3", () => ({ S3Service: class {} }));
jest.mock("../../../../src/login", () => ({ loadJwt: async () => "jwt" }));

import { resolveRoot } from "../../../../src/workers/typed/confine";
import { typedTools } from "../../../../src/workers/typed";

let root: string;
let cwdSpy: jest.SpyInstance;
beforeEach(() => {
  const base = resolveRoot(fs.mkdtempSync(path.join(os.tmpdir(), "kh-dl-")));
  root = path.join(base, "work");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, ".git"));
  cwdSpy = jest.spyOn(process, "cwd").mockReturnValue(root);
  downloadFile.mockClear();
});
afterEach(() => cwdSpy.mockRestore());

describe("kh_download_file", () => {
  it("downloads into the root (relative dest)", async () => {
    const r: any = await typedTools.kh_download_file({ path: "docs/a.txt", dest: "out/a.txt" });
    expect(r.error).toBeUndefined();
    expect(r.dest).toBe(path.join("out", "a.txt"));
    expect(r.bytes).toBe(5);
    expect(downloadFile.mock.calls[0][2]).toBe("docs/a.txt");
    expect(downloadFile.mock.calls[0][3]).toBe(path.join(root, "out", "a.txt"));
  });

  it.each([
    ["traversal", "../escape.txt"],
    ["absolute outside", "/tmp/escape.txt"],
    ["NUL", "a\0b"],
    ["into .git", ".git/hooks/pre-commit"],
    ["root itself", "."],
  ])("refuses dest: %s", async (_n, dest) => {
    const r: any = await typedTools.kh_download_file({ path: "docs/a.txt", dest });
    expect(r.error).toBeTruthy();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("refuses a symlink dest escaping the root", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "kh-out-"));
    fs.symlinkSync(outside, path.join(root, "link"));
    const r: any = await typedTools.kh_download_file({ path: "x", dest: "link/a.txt" });
    expect(r.error).toBeTruthy();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("rejects bad remote paths and surfaces download errors without throwing", async () => {
    expect(((await typedTools.kh_download_file({ path: "", dest: "a" })) as any).error).toBeTruthy();
    downloadFile.mockRejectedValueOnce(new Error("boom"));
    const r: any = await typedTools.kh_download_file({ path: "x", dest: "a.txt" });
    expect(r.error).toBe("download_failed");
  });
});
