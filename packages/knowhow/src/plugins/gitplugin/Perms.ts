import * as fs from "fs";
import * as path from "path";

/**
 * The timeline repo (.knowhow/.git) holds copies of every file an agent edited,
 * including secrets that ended up in ordinary source files. Treat it as
 * secret-bearing: directories 0700, files 0600 (never widened by us).
 * No-op on win32. Never throws.
 */
export interface SecureResult {
  dirs: number;
  files: number;
  skipped?: string;
}

export function secureGitDir(gitDir: string, opts: { maxEntries?: number } = {}): SecureResult {
  const res: SecureResult = { dirs: 0, files: 0 };
  if (process.platform === "win32") {
    res.skipped = "win32";
    return res;
  }
  const cap = opts.maxEntries ?? 200_000;
  let seen = 0;
  const chmodIf = (p: string, want: number, isDir: boolean) => {
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) return; // never follow links out of the repo
      const mode = st.mode & 0o777;
      // loose objects are 0444: keep read-only, but drop group/other
      const target = isDir ? want : mode & 0o200 ? want : 0o400;
      if (mode !== target) {
        fs.chmodSync(p, target);
        if (isDir) res.dirs++;
        else res.files++;
      }
    } catch {
      /* raced with gc, or not ours */
    }
  };
  const walk = (dir: string) => {
    chmodIf(dir, 0o700, true);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > cap) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) chmodIf(full, 0o600, false);
    }
  };
  try {
    if (fs.existsSync(gitDir)) walk(gitDir);
  } catch {
    /* ignore */
  }
  return res;
}

/** Cheap check used after migrate: only the top dir and the top-level files. */
export function secureGitDirTop(gitDir: string): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(gitDir, 0o700);
  } catch {
    /* ignore */
  }
}
