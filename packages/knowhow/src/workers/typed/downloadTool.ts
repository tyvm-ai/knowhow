import * as fs from "fs";
import { TypedToolError, confinePath, resolveRoot, toRelative, touchesGitDir } from "./confine";

/**
 * kh_download_file: download a Knowhow Files path into the worker root, in-process (same code as
 * `knowhow files --download`). `dest` is confined to the worker root; the remote path is only ever used
 * as an API parameter (never in a command line).
 */
export async function khDownloadFile(
  args: { path: string; dest: string },
  rootArg?: string
) {
  const root = resolveRoot(rootArg);
  if (typeof args.path !== "string" || !args.path || args.path.includes("\0")) {
    throw new TypedToolError("bad_path", "path must be a non-empty string");
  }
  const abs = confinePath(root, args.dest);
  if (abs === root || touchesGitDir(root, abs)) {
    throw new TypedToolError("forbidden_path", "dest must be a file path inside the root and outside .git");
  }
  // Lazy imports keep the worker's typed-tool module light and avoid import cycles with fileSync.
  const { downloadFile } = await import("../../fileSync");
  const { KnowhowSimpleClient, KNOWHOW_API_URL } = await import("../../services/KnowhowClient");
  const { S3Service } = await import("../../services/S3");
  const { loadJwt } = await import("../../login");
  const client = new KnowhowSimpleClient(KNOWHOW_API_URL, await loadJwt());
  try {
    await downloadFile(client, new S3Service(), args.path, abs, false);
  } catch (e: any) {
    throw new TypedToolError("download_failed", e?.message ?? String(e));
  }
  return { dest: toRelative(root, abs), bytes: fs.existsSync(abs) ? fs.statSync(abs).size : 0 };
}
