import fs from "fs";
import os from "os";
import path from "path";

/**
 * CLI-5: token files on disk.
 *
 * - `authorization_token_file` may be a plain path (legacy) OR a secret reference
 *   (`vault://group/NAME`, `keychain://…`, `env://NAME`, `file:///abs/path`), which is resolved through the
 *   SecretsService instead of fs.readFileSync.
 * - Plain token files are kept owner-only (0600). A widened file is repaired and a one-line warning is printed
 *   (once per path per process). Windows has no POSIX modes, so the check is skipped there.
 * - Legacy login-token files (`.jwt`, `.jwt.<env>`, grafana.secret) are no longer written by the CLI; they are
 *   imported by `knowhow secrets migrate-jwt`. Until then the permission sweep keeps stray ones at 0600.
 */

const JWT_FILE_RE = /^\.jwt(\..+)?$/;
const REF_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/** Does the value look like a scheme reference (rather than a filesystem path)? */
export function looksLikeSecretRef(value: string | undefined): boolean {
  return typeof value === "string" && REF_PREFIX_RE.test(value.trim());
}

/** True for legacy login token files (`.jwt`, `.jwt.local`, …). */
export function isCliManagedJwtFile(filePath: string): boolean {
  return JWT_FILE_RE.test(path.basename(filePath));
}

export function expandHome(p: string): string {
  return p.replace(/^~(?=$|[\\/])/, os.homedir());
}

const warned = new Set<string>();
export function _resetTokenFileWarnings() {
  warned.clear();
}

export interface EnforceResult {
  /** The file existed and its mode allowed group/other access */
  widened: boolean;
  /** We could chmod it back to 0600 */
  repaired: boolean;
  mode?: number;
}

/**
 * Make sure `filePath` is not readable/writable by group or others. Never throws.
 * `warn` defaults to console.warn and is invoked at most once per path.
 */
export function enforceOwnerOnly(
  filePath: string,
  warn: (msg: string) => void = (m) => console.warn(m)
): EnforceResult {
  if (process.platform === "win32") return { widened: false, repaired: false };
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { widened: false, repaired: false };
    const mode = st.mode & 0o777;
    if ((mode & 0o077) === 0) return { widened: false, repaired: false, mode };
    let repaired = false;
    try {
      fs.chmodSync(filePath, 0o600);
      repaired = true;
    } catch {
      // best effort
    }
    if (!warned.has(filePath)) {
      warned.add(filePath);
      warn(
        `⚠️  Token file ${filePath} was accessible to other users (mode ${mode.toString(8)}); ` +
          (repaired ? "restricted it to 0600." : "could not restrict it - run: chmod 600 " + JSON.stringify(filePath))
      );
    }
    return { widened: true, repaired, mode };
  } catch {
    return { widened: false, repaired: false };
  }
}

/**
 * Read a token from `authorization_token_file`. Plain paths are read after enforcing 0600; secret references
 * are resolved through `resolve` (the SecretsService) and never touch fs.
 */
export async function readTokenFile(
  fileOrRef: string,
  resolve: (ref: string) => Promise<string>,
  warn?: (msg: string) => void
): Promise<string> {
  if (looksLikeSecretRef(fileOrRef)) {
    return (await resolve(fileOrRef.trim())).trim();
  }
  const p = expandHome(fileOrRef);
  enforceOwnerOnly(p, warn);
  return fs.readFileSync(p, "utf-8").trim();
}

/** Files inside a `.knowhow` dir that hold credentials and must stay 0600. */
export function listKnowhowSecretFiles(knowhowDir: string): string[] {
  const out: string[] = [];
  try {
    for (const name of fs.readdirSync(knowhowDir)) {
      if (JWT_FILE_RE.test(name) || name === "grafana.secret") {
        const p = path.join(knowhowDir, name);
        try {
          if (fs.statSync(p).isFile()) out.push(p);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // no dir
  }
  return out;
}

/** Repair modes of known secret files in a `.knowhow` dir. Returns the files that were widened. */
export function enforceKnowhowSecretFiles(
  knowhowDir: string,
  warn?: (msg: string) => void
): string[] {
  const widened: string[] = [];
  for (const f of listKnowhowSecretFiles(knowhowDir)) {
    if (enforceOwnerOnly(f, warn).widened) widened.push(f);
  }
  return widened;
}
