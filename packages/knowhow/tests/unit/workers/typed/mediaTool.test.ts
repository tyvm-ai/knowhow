import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";

const runArgv = jest.fn();
jest.mock("../../../../src/workers/typed/git", () => ({
  runArgv: (...a: any[]) => (runArgv as any)(...a),
}));

const httpsRequest = jest.fn();
jest.mock("https", () => ({ request: (...a: any[]) => (httpsRequest as any)(...a) }));

import { resolveRoot } from "../../../../src/workers/typed/confine";
import { typedTools } from "../../../../src/workers/typed";
import { buildYtDlpArgs, mediaWorkDir } from "../../../../src/workers/typed/mediaTool";

let tmp: string;
const oldTmpdir = process.env.TMPDIR;
beforeEach(() => {
  tmp = resolveRoot(fs.mkdtempSync(path.join(os.tmpdir(), "kh-media-")));
  process.env.TMPDIR = tmp;
  runArgv.mockReset();
  httpsRequest.mockReset();
});
afterEach(() => {
  process.env.TMPDIR = oldTmpdir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function okYtDlp(opts: { filePath?: (dir: string) => string; write?: boolean } = {}) {
  runArgv.mockImplementation(async (_file: string, args: string[]) => {
    if (args.includes("--version")) return { code: 0, stdout: "2024.01.01\n", stderr: "", truncated: false };
    const o = args[args.indexOf("-o") + 1];
    const dir = path.dirname(o);
    const fp = opts.filePath ? opts.filePath(dir) : path.join(dir, "abc.m4a");
    if (opts.write !== false) fs.writeFileSync(fp, "audio-bytes");
    return {
      code: 0,
      stdout: `noise\nKHRESULT\tabc\tm4a\t12.5\t${fp}\tMy\tTitle\n`,
      stderr: "",
      truncated: false,
    };
  });
}

describe("kh_media_download", () => {
  it("happy path: argv only, url after `--`, result inside the work dir", async () => {
    okYtDlp();
    const r: any = await typedTools.kh_media_download({ url: "https://youtu.be/abc", jobId: "job-1" });
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ id: "abc", ext: "m4a", durationSec: 12.5, title: "My\tTitle", bytes: 11 });
    expect(r.dir).toBe(mediaWorkDir("job-1"));
    expect(r.filePath.startsWith(r.dir + path.sep)).toBe(true);
    const call = runArgv.mock.calls.find((c) => !c[1].includes("--version"))!;
    expect(call[0]).toBe("yt-dlp");
    const args: string[] = call[1];
    expect(args[args.length - 2]).toBe("--");
    expect(args[args.length - 1]).toBe("https://youtu.be/abc");
    expect(args).toContain("--max-filesize");
    expect(call[2].timeoutMs).toBeGreaterThan(0);
  });

  it("falls back to python3 -m yt_dlp", async () => {
    runArgv.mockImplementation(async (file: string, args: string[]) => {
      if (file === "yt-dlp") return { code: 1, stdout: "", stderr: "ENOENT", truncated: false };
      if (args.includes("--version")) return { code: 0, stdout: "1\n", stderr: "", truncated: false };
      const dir = path.dirname(args[args.indexOf("-o") + 1]);
      fs.writeFileSync(path.join(dir, "x.webm"), "v");
      return { code: 0, stdout: `KHRESULT\tx\twebm\tNA\t${path.join(dir, "x.webm")}\tT\n`, stderr: "", truncated: false };
    });
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j2", audioOnly: false });
    expect(r.error).toBeUndefined();
    expect(r.durationSec).toBeUndefined();
    const call = runArgv.mock.calls.find((c) => c[0] === "python3" && !c[1].includes("--version"))!;
    expect(call[1].slice(0, 2)).toEqual(["-m", "yt_dlp"]);
  });

  it.each([
    ["leading dash", "--exec=touch /tmp/x"],
    ["dash with scheme-like", "-https://a.example"],
    ["semicolon + space", "https://a.example/v; rm -rf /"],
    ["command substitution space", "https://a.example/$(id) x"],
    ["newline", "https://a.example/v\nhttps://b.example"],
    ["NUL", "https://a.example/\0"],
    ["file scheme", "file:///etc/passwd"],
    ["ftp scheme", "ftp://a.example/x"],
    ["credentials", "https://u:p@a.example/x"],
    ["not a url", "hello"],
    ["empty", ""],
  ])("rejects malicious url: %s", async (_n, url) => {
    const r: any = await typedTools.kh_media_download({ url, jobId: "j3" });
    expect(r.error).toBe("bad_url");
    expect(runArgv).not.toHaveBeenCalled();
  });

  it.each(["../x", "a/b", "a b", "", "x".repeat(37), "a;b"])("rejects jobId %j", async (jobId) => {
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId });
    expect(r.error).toBe("bad_args");
    expect(runArgv).not.toHaveBeenCalled();
  });

  it("rejects unknown keys and bad types", async () => {
    let r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j", command: "id" });
    expect(r.error).toBe("bad_args");
    r = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j", audioOnly: "yes" });
    expect(r.error).toBe("bad_args");
    r = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j", maxBytes: -1 });
    expect(r.error).toBe("bad_args");
  });

  it("caps maxBytes and timeoutMs at the hard maxima", async () => {
    okYtDlp();
    await typedTools.kh_media_download({
      url: "https://a.example/v",
      jobId: "j4",
      maxBytes: 1e15,
      timeoutMs: 1e12,
    });
    const call = runArgv.mock.calls.find((c) => !c[1].includes("--version"))!;
    expect(call[1][call[1].indexOf("--max-filesize") + 1]).toBe(String(8 * 1024 * 1024 * 1024));
    expect(call[2].timeoutMs).toBe(60 * 60_000);
  });

  it("reports no_ytdlp with an install hint", async () => {
    runArgv.mockResolvedValue({ code: 1, stdout: "", stderr: "not found", truncated: false });
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j5" });
    expect(r.error).toBe("no_ytdlp");
    expect(r.message).toMatch(/brew install yt-dlp/);
  });

  it("reports a failed download and removes the work dir", async () => {
    runArgv.mockImplementation(async (_f: string, args: string[]) =>
      args.includes("--version")
        ? { code: 0, stdout: "1\n", stderr: "", truncated: false }
        : { code: 1, stdout: "", stderr: "ERROR: Unsupported URL", truncated: false }
    );
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j6" });
    expect(r.error).toBe("download_failed");
    expect(r.message).toMatch(/Unsupported URL/);
    expect(fs.existsSync(mediaWorkDir("j6"))).toBe(false);
  });

  it("rejects an unreadable result line", async () => {
    runArgv.mockImplementation(async (_f: string, args: string[]) => ({
      code: 0,
      stdout: args.includes("--version") ? "1\n" : "KHRESULT\t\t\t\t\t\n",
      stderr: "",
      truncated: false,
    }));
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j7" });
    expect(r.error).toBe("bad_result");
  });

  it("refuses a result path outside the work dir (absolute, ..)", async () => {
    const outside = path.join(tmp, "outside.m4a");
    fs.writeFileSync(outside, "x");
    okYtDlp({ filePath: () => outside, write: false });
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j8" });
    expect(r.error).toBe("path_outside_workdir");
    expect(fs.existsSync(mediaWorkDir("j8"))).toBe(false);
  });

  it("refuses a result that is a symlink escaping the work dir", async () => {
    const outside = path.join(tmp, "secret.txt");
    fs.writeFileSync(outside, "secret");
    okYtDlp({
      write: false,
      filePath: (dir) => {
        const link = path.join(dir, "abc.m4a");
        fs.symlinkSync(outside, link);
        return link;
      },
    });
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j9" });
    expect(r.error).toBe("path_outside_workdir");
  });

  it("enforces the size limit with a post-check", async () => {
    okYtDlp();
    const r: any = await typedTools.kh_media_download({ url: "https://a.example/v", jobId: "j10", maxBytes: 5 });
    expect(r.error).toBe("too_large");
  });

  it("buildYtDlpArgs never puts the url before `--`", () => {
    const a = buildYtDlpArgs({ url: "https://x.example/a", dir: "/d", audioOnly: true, maxBytes: 10 });
    expect(a.indexOf("--")).toBeLessThan(a.indexOf("https://x.example/a"));
    expect(a.filter((x) => x === "https://x.example/a")).toHaveLength(1);
  });
});

function fakeRequest(status: number, captured: { chunks: Buffer[]; opts?: any }) {
  httpsRequest.mockImplementation((opts: any, cb: (res: any) => void) => {
    captured.opts = opts;
    const req: any = new PassThrough();
    req.on("data", (c: Buffer) => captured.chunks.push(c));
    req.on("end", () => {
      const res: any = new PassThrough();
      cb(res);
      res.statusCode = status;
      res.end();
    });
    Object.defineProperty(req, "statusCode", { value: status });
    req.destroy = (e?: Error) => {
      if (e) req.emit("error", e);
    };
    return req;
  });
}

function makeJobFile(jobId: string, name = "abc.m4a", content = "audio-bytes") {
  const dir = mediaWorkDir(jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

describe("kh_media_upload", () => {
  it("streams the file with https PUT and removes the work dir", async () => {
    const cap = { chunks: [] as Buffer[] } as { chunks: Buffer[]; opts?: any };
    fakeRequest(200, cap);
    const dir = makeJobFile("u1");
    const r: any = await typedTools.kh_media_upload({
      jobId: "u1",
      fileName: "abc.m4a",
      uploadUrl: "https://bucket.s3.amazonaws.com/key?X-Amz-Signature=abc",
      contentType: "audio/mp4",
    });
    expect(r).toMatchObject({ uploaded: true, bytes: 11, status: 200 });
    expect(Buffer.concat(cap.chunks).toString()).toBe("audio-bytes");
    expect(cap.opts.method).toBe("PUT");
    expect(cap.opts.hostname).toBe("bucket.s3.amazonaws.com");
    expect(cap.opts.path).toBe("/key?X-Amz-Signature=abc");
    expect(cap.opts.headers["Content-Length"]).toBe(11);
    expect(fs.existsSync(dir)).toBe(false);
    expect(runArgv).not.toHaveBeenCalled();
  });

  it("fails on a non-2xx status and still removes the work dir", async () => {
    fakeRequest(403, { chunks: [] });
    const dir = makeJobFile("u2");
    const r: any = await typedTools.kh_media_upload({
      jobId: "u2",
      fileName: "abc.m4a",
      uploadUrl: "https://bucket.example/key",
    });
    expect(r.error).toBe("upload_failed");
    expect(r.message).toMatch(/403/);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it.each([
    ["http", "http://bucket.example/key"],
    ["file", "file:///etc/passwd"],
    ["dash", "-o https://x.example"],
    ["newline", "https://a.example/x\ny"],
    ["credentials", "https://u:p@a.example/x"],
  ])("rejects uploadUrl: %s", async (_n, uploadUrl) => {
    makeJobFile("u3");
    const r: any = await typedTools.kh_media_upload({ jobId: "u3", fileName: "abc.m4a", uploadUrl });
    expect(r.error).toBe("bad_url");
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it.each(["../x", "a/b", ".hidden", "", "a b", "/etc/passwd"])("rejects fileName %j", async (fileName) => {
    makeJobFile("u4");
    const r: any = await typedTools.kh_media_upload({ jobId: "u4", fileName, uploadUrl: "https://a.example/x" });
    expect(r.error).toBe("bad_args");
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it("refuses a symlinked file escaping the work dir and never uploads it", async () => {
    const outside = path.join(tmp, "secret.txt");
    fs.writeFileSync(outside, "secret");
    const dir = makeJobFile("u5", "ok.m4a");
    fs.symlinkSync(outside, path.join(dir, "link.m4a"));
    const r: any = await typedTools.kh_media_upload({ jobId: "u5", fileName: "link.m4a", uploadUrl: "https://a.example/x" });
    expect(r.error).toBe("path_outside_workdir");
    expect(httpsRequest).not.toHaveBeenCalled();
    expect(fs.existsSync(outside)).toBe(true);
  });

  it("reports a missing file and unknown keys", async () => {
    let r: any = await typedTools.kh_media_upload({ jobId: "u6", fileName: "nope.m4a", uploadUrl: "https://a.example/x" });
    expect(r.error).toBe("not_found");
    r = await typedTools.kh_media_upload({ jobId: "u6", fileName: "a.m4a", uploadUrl: "https://a.example/x", extra: 1 });
    expect(r.error).toBe("bad_args");
  });
});
