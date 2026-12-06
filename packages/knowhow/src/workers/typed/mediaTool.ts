import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as https from "https";
import { TypedToolError } from "./confine";
import { runArgv } from "./git";

/**
 * kh_media_download / kh_media_upload: typed replacements for the old shell-script based media pipeline
 * (yt-dlp + curl). argv arrays only (execFile, never a shell). Files live in a dedicated, per-job temp dir
 * (`<tmpdir>/knowhow-ytdl-<jobId>`) derived from a validated jobId — callers never pass a directory.
 */

export const MEDIA_RESULT_MARKER = "KHRESULT";
export const DEFAULT_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const HARD_MEDIA_MAX_BYTES = 8 * 1024 * 1024 * 1024;
export const DEFAULT_MEDIA_TIMEOUT_MS = 10 * 60_000;
export const HARD_MEDIA_TIMEOUT_MS = 60 * 60_000;
const JOB_ID_RE = /^[A-Za-z0-9-]{1,36}$/;
const MAX_URL_LENGTH = 2048;

const DOWNLOAD_KEYS = new Set(["url", "jobId", "audioOnly", "maxBytes", "timeoutMs"]);
const UPLOAD_KEYS = new Set(["jobId", "fileName", "uploadUrl", "contentType", "timeoutMs"]);

function rejectUnknownKeys(args: Record<string, unknown>, allowed: Set<string>) {
  for (const k of Object.keys(args)) {
    if (!allowed.has(k)) throw new TypedToolError("bad_args", `unknown argument: ${k}`);
  }
}

export function validateJobId(jobId: unknown): string {
  if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)) {
    throw new TypedToolError("bad_args", "jobId must match [A-Za-z0-9-]{1,36}");
  }
  return jobId;
}

/** http(s) URL only: no control chars / whitespace / NUL, no leading `-`, bounded length. */
export function validateMediaUrl(url: unknown, opts: { httpsOnly?: boolean } = {}): string {
  if (typeof url !== "string" || !url || url.length > MAX_URL_LENGTH) {
    throw new TypedToolError("bad_url", "url must be a non-empty string (max 2048 chars)");
  }
  if (/[\u0000-\u0020\u007f]/.test(url) || url.startsWith("-")) {
    throw new TypedToolError("bad_url", "url contains forbidden characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypedToolError("bad_url", "url is not a valid URL");
  }
  const okProto = opts.httpsOnly ? parsed.protocol === "https:" : parsed.protocol === "http:" || parsed.protocol === "https:";
  if (!okProto) {
    throw new TypedToolError("bad_url", opts.httpsOnly ? "url must be https" : "url must be http(s)");
  }
  if (parsed.username || parsed.password) {
    throw new TypedToolError("bad_url", "url must not contain credentials");
  }
  return url;
}

function capNumber(v: unknown, def: number, hard: number, name: string) {
  if (v === undefined || v === null) return def;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new TypedToolError("bad_args", `${name} must be a positive number`);
  }
  return Math.min(hard, Math.floor(v));
}

export function mediaWorkDir(jobId: string) {
  return path.join(fs.realpathSync(os.tmpdir()), `knowhow-ytdl-${validateJobId(jobId)}`);
}

function isInside(dir: string, target: string) {
  const rel = path.relative(dir, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Homebrew / pipx dirs are often missing from launchd/IDE-started workers' PATH. */
export function mediaEnv(): NodeJS.ProcessEnv {
  const home = os.homedir();
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), path.join(home, "bin")];
  return {
    ...process.env,
    PATH: [process.env.PATH ?? "", ...extra].filter(Boolean).join(path.delimiter),
    LC_ALL: "C.UTF-8",
  };
}

async function findYtDlp(cwd: string): Promise<{ file: string; prefix: string[] } | undefined> {
  const env = mediaEnv();
  const candidates: { file: string; prefix: string[] }[] = [
    { file: "yt-dlp", prefix: [] },
    { file: "python3", prefix: ["-m", "yt_dlp"] },
  ];
  for (const c of candidates) {
    const r = await runArgv(c.file, [...c.prefix, "--version"], { cwd, timeoutMs: 15_000, maxBytes: 4096, env });
    if (r.code === 0 && r.stdout.trim()) return c;
  }
  return undefined;
}

export function formatSelector(audioOnly: boolean) {
  return audioOnly ? "bestaudio[ext=m4a]/bestaudio/best" : "best[ext=mp4]/best";
}

export function buildYtDlpArgs(opts: { url: string; dir: string; audioOnly: boolean; maxBytes: number }) {
  return [
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "-q",
    "--no-simulate",
    "--restrict-filenames",
    "--max-filesize",
    String(opts.maxBytes),
    "-f",
    formatSelector(opts.audioOnly),
    "-o",
    path.join(opts.dir, "%(id)s.%(ext)s"),
    "--print",
    `after_move:${MEDIA_RESULT_MARKER}\t%(id)s\t%(ext)s\t%(duration)s\t%(filepath)s\t%(title)s`,
    "--",
    opts.url,
  ];
}

/** kh_media_download: yt-dlp into a per-job temp dir. Returns `{id, ext, durationSec, title, filePath, dir, bytes}`. */
export async function khMediaDownload(args: {
  url: string;
  jobId: string;
  audioOnly?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
}) {
  rejectUnknownKeys(args as Record<string, unknown>, DOWNLOAD_KEYS);
  const url = validateMediaUrl(args.url);
  const jobId = validateJobId(args.jobId);
  if (args.audioOnly !== undefined && typeof args.audioOnly !== "boolean") {
    throw new TypedToolError("bad_args", "audioOnly must be a boolean");
  }
  const audioOnly = args.audioOnly ?? true;
  const maxBytes = capNumber(args.maxBytes, DEFAULT_MEDIA_MAX_BYTES, HARD_MEDIA_MAX_BYTES, "maxBytes");
  const timeoutMs = capNumber(args.timeoutMs, DEFAULT_MEDIA_TIMEOUT_MS, HARD_MEDIA_TIMEOUT_MS, "timeoutMs");

  const dir = mediaWorkDir(jobId);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const yt = await findYtDlp(dir);
  if (!yt) {
    throw new TypedToolError(
      "no_ytdlp",
      "yt-dlp is not installed on that device. Install it (e.g. `brew install yt-dlp` or `pipx install yt-dlp`) and try again."
    );
  }
  const r = await runArgv(yt.file, [...yt.prefix, ...buildYtDlpArgs({ url, dir, audioOnly, maxBytes })], {
    cwd: dir,
    timeoutMs,
    maxBytes: 256 * 1024,
    env: mediaEnv(),
  });
  const line = r.stdout.split("\n").reverse().find((l) => l.startsWith(`${MEDIA_RESULT_MARKER}\t`));
  if (r.code !== 0 || !line) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    const tail = `${r.stderr}\n${r.stdout}`
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-4)
      .join(" | ")
      .slice(0, 400);
    throw new TypedToolError("download_failed", `Download failed on the device${tail ? `: ${tail}` : ""}`);
  }
  const [, id, ext, duration, filePath, ...titleParts] = line.split("\t");
  if (!id || !ext || !filePath) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new TypedToolError("bad_result", "Download finished but the result was unreadable");
  }
  let real: string;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    throw new TypedToolError("bad_result", "downloaded file not found");
  }
  const st = fs.statSync(real);
  if (!isInside(dir, real) || !st.isFile()) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new TypedToolError("path_outside_workdir", "downloaded file is outside the work dir");
  }
  if (st.size > maxBytes) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new TypedToolError("too_large", `downloaded file exceeds ${maxBytes} bytes`);
  }
  const durationSec = Number(duration);
  return {
    id,
    ext,
    durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
    title: titleParts.join("\t").trim() || id,
    filePath: real,
    dir,
    bytes: st.size,
  };
}


const FILE_NAME_RE = /^[A-Za-z0-9._-]{1,200}$/;

function putFile(uploadUrl: string, file: string, size: number, contentType: string | undefined, timeoutMs: number) {
  return new Promise<number>((resolve, reject) => {
    const u = new URL(uploadUrl);
    const headers: Record<string, string | number> = { "Content-Length": size };
    if (contentType) headers["Content-Type"] = contentType;
    const req = https.request(
      {
        method: "PUT",
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: `${u.pathname}${u.search}`,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("upload timed out")));
    req.on("error", reject);
    const rs = fs.createReadStream(file);
    rs.on("error", (e) => req.destroy(e));
    rs.pipe(req);
  });
}

/**
 * kh_media_upload: stream `<workdir>/<fileName>` to an https presigned PUT URL (no curl), then remove the
 * work dir (always, success or failure). The file must be a regular file directly inside the job's work dir.
 */
export async function khMediaUpload(args: {
  jobId: string;
  fileName: string;
  uploadUrl: string;
  contentType?: string;
  timeoutMs?: number;
}) {
  rejectUnknownKeys(args as Record<string, unknown>, UPLOAD_KEYS);
  const jobId = validateJobId(args.jobId);
  if (typeof args.fileName !== "string" || !FILE_NAME_RE.test(args.fileName) || args.fileName.startsWith(".")) {
    throw new TypedToolError("bad_args", "fileName must be a plain file name (no path separators)");
  }
  const uploadUrl = validateMediaUrl(args.uploadUrl, { httpsOnly: true });
  if (args.contentType !== undefined && (typeof args.contentType !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(args.contentType))) {
    throw new TypedToolError("bad_args", "contentType is invalid");
  }
  const timeoutMs = capNumber(args.timeoutMs, DEFAULT_MEDIA_TIMEOUT_MS, HARD_MEDIA_TIMEOUT_MS, "timeoutMs");
  const dir = mediaWorkDir(jobId);
  try {
    let real: string;
    try {
      real = fs.realpathSync(path.join(dir, args.fileName));
    } catch {
      throw new TypedToolError("not_found", "file not found in the work dir");
    }
    const st = fs.statSync(real);
    if (!isInside(dir, real) || !st.isFile()) {
      throw new TypedToolError("path_outside_workdir", "file is not a regular file inside the work dir");
    }
    if (st.size > HARD_MEDIA_MAX_BYTES) throw new TypedToolError("too_large", "file is too large to upload");
    let status: number;
    try {
      status = await putFile(uploadUrl, real, st.size, args.contentType, timeoutMs);
    } catch (e: any) {
      throw new TypedToolError("upload_failed", `upload failed: ${e?.message ?? String(e)}`);
    }
    if (status < 200 || status >= 300) {
      throw new TypedToolError("upload_failed", `upload failed with HTTP ${status}`);
    }
    return { uploaded: true, bytes: st.size, status };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
