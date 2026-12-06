import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import {
  TypedToolError,
  confinePath,
  resolveRoot,
  toRelative,
  touchesGitDir,
} from "./confine";

const HIDDEN = new Set(["node_modules", ".git"]);
const MAX_READ = 2 * 1024 * 1024;
const MAX_ENTRIES = 20000;

export type FsEntry = { path: string; type: "dir" | "file"; size?: number };

/** kh_fs_list: directory listing (optionally recursive), root-confined, no shell. */
export async function khFsList(
  args: { path?: string; depth?: number },
  rootArg?: string
) {
  const root = resolveRoot(rootArg);
  const start = confinePath(root, args.path ?? "", { allowEmpty: true });
  const depth = Math.min(8, Math.max(1, Math.floor(Number(args.depth ?? 1)) || 1));
  const entries: FsEntry[] = [];

  async function walk(dir: string, level: number) {
    if (entries.length >= MAX_ENTRIES) return;
    let items: fs.Dirent[];
    try {
      items = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e: any) {
      if (level === 1) throw new TypedToolError("list_failed", e?.message ?? String(e));
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const it of items) {
      if (HIDDEN.has(it.name)) continue;
      const abs = path.join(dir, it.name);
      if (it.isDirectory()) {
        entries.push({ path: toRelative(root, abs), type: "dir" });
        if (level < depth) await walk(abs, level + 1);
      } else if (it.isFile()) {
        let size: number | undefined;
        try {
          size = (await fs.promises.stat(abs)).size;
        } catch {
          /* ignore */
        }
        entries.push({ path: toRelative(root, abs), type: "file", size });
      }
      // symlinks and special files are not listed (they could point outside the root)
    }
  }
  await walk(start, 1);
  return { path: toRelative(root, start), entries, truncated: entries.length >= MAX_ENTRIES };
}

/** kh_fs_read: root-confined read with binary sniffing and a byte cap. */
export async function khFsRead(
  args: { path: string; maxBytes?: number },
  rootArg?: string
) {
  const root = resolveRoot(rootArg);
  const abs = confinePath(root, args.path);
  const max = Math.min(MAX_READ, Math.max(1, Math.floor(Number(args.maxBytes ?? MAX_READ)) || MAX_READ));
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(abs);
  } catch (e: any) {
    throw new TypedToolError("read_failed", e?.code === "ENOENT" ? `not found: ${args.path}` : e?.message ?? String(e));
  }
  if (!st.isFile()) throw new TypedToolError("not_a_file", `not a regular file: ${args.path}`);
  const fh = await fs.promises.open(abs, "r");
  try {
    const buf = Buffer.alloc(Math.min(max, st.size));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const data = buf.subarray(0, bytesRead);
    if (data.subarray(0, 8000).includes(0)) {
      return { path: toRelative(root, abs), binary: true, size: st.size };
    }
    const content = data.toString("utf8");
    const truncated = st.size > bytesRead;
    return {
      path: toRelative(root, abs),
      content,
      totalLines: truncated ? undefined : content.split("\n").length,
      truncated: truncated || undefined,
    };
  } finally {
    await fh.close();
  }
}

/** kh_fs_write: atomic (temp + rename), root-confined, parent must exist, never inside .git. */
export async function khFsWrite(
  args: { path: string; content: string },
  rootArg?: string
) {
  const root = resolveRoot(rootArg);
  if (typeof args.content !== "string") throw new TypedToolError("bad_content", "content must be a string");
  if (Buffer.byteLength(args.content) > 10 * 1024 * 1024) throw new TypedToolError("too_large", "content exceeds 10 MB");
  const abs = confinePath(root, args.path);
  if (abs === root) throw new TypedToolError("bad_path", "path is the worker root");
  if (touchesGitDir(root, abs)) throw new TypedToolError("forbidden_path", "refusing to write inside .git");
  const dir = path.dirname(abs);
  let dst: fs.Stats | undefined;
  try {
    dst = await fs.promises.lstat(abs);
  } catch {
    /* new file */
  }
  if (dst && !dst.isFile()) throw new TypedToolError("not_a_file", "target exists and is not a regular file (symlinks are not followed)");
  try {
    if (!(await fs.promises.stat(dir)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new TypedToolError("parent_missing", "parent directory does not exist");
  }
  const tmp = path.join(dir, `.kh-write-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.promises.writeFile(tmp, args.content, { mode: dst ? dst.mode & 0o777 : 0o644, flag: "wx" });
    await fs.promises.rename(tmp, abs);
  } catch (e: any) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw new TypedToolError("write_failed", e?.message ?? String(e));
  }
  return { path: toRelative(root, abs), bytes: Buffer.byteLength(args.content), created: !dst };
}
