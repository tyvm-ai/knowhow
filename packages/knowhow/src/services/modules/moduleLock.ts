import * as fs from "fs";
import * as path from "path";
import { moduleSpecName } from "./npmSpec";

/**
 * SECURITY (CLI-3): module pin + integrity lock.
 *
 * Modules named in knowhow.json are `require()`d, i.e. executed with the
 * user's privileges. `knowhow modules install|setup|update` record the exact
 * version and npm integrity (SRI) of every module they install in
 * `<knowhowDir>/modules.lock.json`. Before a module is `require()`d, the
 * installed package.json version and npm's own `<knowhowDir>/package-lock.json`
 * integrity are compared against the lock. A mismatch (the package was swapped,
 * upgraded or re-resolved behind our back) skips the module with a warning;
 * `knowhow modules trust <name>` is the explicit re-approval path.
 *
 * Limits (documented in the report): this detects replaced/re-resolved
 * packages, not edits made to files inside node_modules after install, and it
 * covers the module package itself, not its transitive dependencies.
 */

export const MODULES_LOCK_FILE = "modules.lock.json";

export interface ModuleLockEntry {
  version: string;
  /** npm SRI string from package-lock.json (absent for linked/file packages). */
  integrity?: string;
  lockedAt: string;
  /** "install" = recorded by knowhow install/update, "trust" = explicit approval, "first-load" = legacy adoption. */
  source: "install" | "trust" | "first-load";
}

export interface ModulesLock {
  lockfileVersion: 1;
  modules: Record<string, ModuleLockEntry>;
}

export interface InstalledModuleInfo {
  version: string;
  integrity?: string;
}

export function lockPathFor(knowhowDir: string): string {
  return path.join(knowhowDir, MODULES_LOCK_FILE);
}

export function readModulesLock(knowhowDir: string): ModulesLock {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPathFor(knowhowDir), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.modules && typeof parsed.modules === "object") {
      return { lockfileVersion: 1, modules: parsed.modules };
    }
  } catch {
    // missing or corrupt: treated as empty (corrupt never grants trust)
  }
  return { lockfileVersion: 1, modules: {} };
}

export function writeModulesLock(knowhowDir: string, lock: ModulesLock): void {
  fs.mkdirSync(knowhowDir, { recursive: true });
  const target = lockPathFor(knowhowDir);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/** Read what is actually installed at <knowhowDir>/node_modules/<name>. */
export function readInstalledModuleInfo(knowhowDir: string, name: string): InstalledModuleInfo | undefined {
  let version: string;
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(knowhowDir, "node_modules", name, "package.json"), "utf8")
    );
    if (typeof pkg.version !== "string") return undefined;
    version = pkg.version;
  } catch {
    return undefined;
  }
  let integrity: string | undefined;
  try {
    const plock = JSON.parse(fs.readFileSync(path.join(knowhowDir, "package-lock.json"), "utf8"));
    const entry = plock?.packages?.[`node_modules/${name}`];
    if (entry && typeof entry.integrity === "string") {
      // a stale package-lock entry for a different version proves nothing
      if (!entry.version || entry.version === version) integrity = entry.integrity;
    }
  } catch {
    // no package-lock.json
  }
  return { version, integrity };
}

/** Record the currently installed version/integrity of `spec`'s package as approved. */
export function recordModuleLock(
  knowhowDir: string,
  spec: string,
  source: ModuleLockEntry["source"] = "install"
): ModuleLockEntry | undefined {
  const name = moduleSpecName(spec);
  const info = readInstalledModuleInfo(knowhowDir, name);
  if (!info) return undefined;
  const lock = readModulesLock(knowhowDir);
  const entry: ModuleLockEntry = {
    version: info.version,
    ...(info.integrity ? { integrity: info.integrity } : {}),
    lockedAt: new Date().toISOString(),
    source,
  };
  lock.modules[name] = entry;
  writeModulesLock(knowhowDir, lock);
  return entry;
}

export type ModuleVerifyStatus =
  /** Installed under <dir>/node_modules and matches the lock. */
  | "verified"
  /** Not managed by `knowhow modules` (relative path, workspace symlink, cwd/node_modules, global npm). */
  | "unmanaged"
  /** Managed location but no lock entry yet (installed before locks existed). */
  | "unlocked"
  /** Lock exists and the installed package differs from it. */
  | "mismatch";

export interface ModuleVerifyResult {
  status: ModuleVerifyStatus;
  knowhowDir?: string;
  name?: string;
  reason?: string;
}

/**
 * Work out which `<dir>/node_modules/<name>` a resolved entry file belongs to
 * (if any) and compare it with `<dir>/modules.lock.json`.
 */
export function verifyModuleLock(modulePath: string, resolvedPath: string): ModuleVerifyResult {
  if (modulePath.startsWith(".") || path.isAbsolute(modulePath)) return { status: "unmanaged" };
  const name = moduleSpecName(modulePath);
  const marker = `${path.sep}node_modules${path.sep}${name.split("/").join(path.sep)}${path.sep}`;
  const idx = resolvedPath.lastIndexOf(marker);
  if (idx === -1) return { status: "unmanaged" };
  const knowhowDir = resolvedPath.slice(0, idx);
  // Only dirs that `knowhow modules` manages have a package.json + lock; plain
  // project node_modules (cwd/node_modules) are unmanaged unless a lock exists there.
  const lock = readModulesLock(knowhowDir);
  const entry = lock.modules[name];
  const installed = readInstalledModuleInfo(knowhowDir, name);
  if (!entry) {
    if (path.basename(knowhowDir) !== ".knowhow") return { status: "unmanaged" };
    return { status: "unlocked", knowhowDir, name };
  }
  if (!installed) {
    return { status: "mismatch", knowhowDir, name, reason: "installed package.json is unreadable" };
  }
  if (installed.version !== entry.version) {
    return {
      status: "mismatch",
      knowhowDir,
      name,
      reason: `version ${installed.version} is installed but ${entry.version} was approved`,
    };
  }
  if (entry.integrity && installed.integrity !== entry.integrity) {
    return {
      status: "mismatch",
      knowhowDir,
      name,
      reason: installed.integrity
        ? `integrity of ${installed.version} changed (npm package-lock.json differs from the approved value)`
        : `no integrity found in package-lock.json for ${installed.version} (approved value cannot be verified)`,
    };
  }
  return { status: "verified", knowhowDir, name };
}

/**
 * KNOWHOW_MODULES_LOCK=strict  → modules without a lock entry are NOT loaded.
 * default (compat)             → a warning is printed and the module is locked after its first successful load.
 */
export function isStrictModuleLock(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.KNOWHOW_MODULES_LOCK || "").toLowerCase() === "strict";
}
