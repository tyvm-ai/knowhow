import * as fs from "fs";
import * as path from "path";

/** Error with a machine-readable code; typed tools turn these into `{ error, message }` results. */
export class TypedToolError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "TypedToolError";
  }
}

/** Resolve the worker root once (realpath, so symlinked checkouts compare correctly). */
export function resolveRoot(root: string = process.cwd()) {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function isInside(root: string, target: string) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** lstat-based existence: a dangling symlink "exists" (it must not be silently treated as missing). */
function lexists(p: string) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Deepest existing ancestor of `p`, realpath'd, plus the not-yet-existing tail. Dangling symlinks are rejected. */
function realpathPrefix(p: string) {
  let existing = p;
  const tail: string[] = [];
  while (!lexists(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    tail.unshift(path.basename(existing));
    existing = parent;
  }
  try {
    return path.join(fs.realpathSync(existing), ...tail);
  } catch {
    throw new TypedToolError("path_outside_root", "path is a dangling or unresolvable symlink");
  }
}

/**
 * Resolve a user-supplied path against the worker root and make sure it stays inside the root
 * *after* symlink resolution. Rejects NUL bytes, non-strings, `..` escapes and absolute paths outside the root.
 * Works for paths that do not exist yet (the deepest existing ancestor is checked).
 */
export function confinePath(root: string, p: unknown, opts: { allowEmpty?: boolean } = {}) {
  if (typeof p !== "string") throw new TypedToolError("bad_path", "path must be a string");
  if (p.includes("\0")) throw new TypedToolError("bad_path", "path contains a NUL byte");
  if (p === "" && !opts.allowEmpty) throw new TypedToolError("bad_path", "path is required");
  const abs = path.resolve(root, p);
  if (!isInside(root, abs)) {
    throw new TypedToolError("path_outside_root", `path escapes the worker root: ${p}`);
  }
  const real = realpathPrefix(abs);
  if (!isInside(root, real)) {
    throw new TypedToolError("path_outside_root", `path resolves (via symlink) outside the worker root: ${p}`);
  }
  return abs;
}

/** Root-relative, forward-slash form of an absolute path inside root. */
export function toRelative(root: string, abs: string) {
  return path.relative(root, abs).split(path.sep).join("/");
}

/** True when any segment of the root-relative path is `.git`. */
export function touchesGitDir(root: string, abs: string) {
  return toRelative(root, abs).split("/").includes(".git");
}

const REF_RE = /^[A-Za-z0-9._/@+-]+$/; // no ':' (refspecs), no whitespace, no shell metacharacters

/** Branch / remote / ref name: no leading `-` or `+`, no `..`, no `//`, no trailing `/` or `.lock`, no `@{`. */
export function isSafeRef(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    REF_RE.test(name) &&
    !name.startsWith("-") &&
    !name.startsWith("+") &&
    !name.startsWith("/") &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.includes("@{") &&
    !name.endsWith("/") &&
    !name.endsWith(".lock") &&
    !name.endsWith(".")
  );
}

export function assertRef(name: unknown, what = "ref"): string {
  if (!isSafeRef(name)) throw new TypedToolError("bad_ref", `invalid ${what}: ${JSON.stringify(name)}`);
  return name;
}
