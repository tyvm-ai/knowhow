import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { moduleSpecName } from "./npmSpec";
import {
  ALL_CAPABILITIES,
  CapabilityDiff,
  ModuleCapabilities,
  diffCapabilities,
  normalizeCapabilities,
  readModuleCapabilities,
} from "./capabilities";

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
 * sf4 additions:
 *  - the approved capability set (see capabilities.ts) is recorded; an installed module that declares MORE
 *    than was approved is refused until `knowhow modules trust <name>` (which prints the diff);
 *  - the sha256 of the module's own lockfile (npm-shrinkwrap.json / package-lock.json, the one `npm ci` installs its
 *    transitive deps from) is recorded and re-checked on load;
 *  - the lock is STRICT by default: a module with no entry is not loaded (opt out: KNOWHOW_MODULES_LOCK=warn).
 *
 * Limits: this detects replaced/re-resolved packages and capability growth, not edits made to files inside
 * node_modules after install, and capability declarations are consent/audit, not a sandbox.
 */

export const MODULES_LOCK_FILE = "modules.lock.json";

export interface ModuleLockEntry {
  version: string;
  /** npm SRI string from package-lock.json (absent for linked/file packages). */
  integrity?: string;
  lockedAt: string;
  /** "install" = recorded by knowhow install/update, "trust" = explicit approval, "first-load" = legacy adoption,
   * "first-party-auto" = a first-party @tyvm module whose integrity matched the npm registry (one-release migration). */
  source: "install" | "trust" | "first-load" | "first-party-auto";
  /** Approved capabilities. Absent (entries from before sf4) = everything. */
  capabilities?: ModuleCapabilities;
  /** Whether the module's package.json declared capabilities when approved. */
  capabilitiesDeclared?: boolean;
  /** sha256 (hex) of the module's own lockfile; absent when the package ships none. */
  lockfileHash?: string;
}

export interface ModulesLock {
  lockfileVersion: 1;
  modules: Record<string, ModuleLockEntry>;
}

export interface InstalledModuleInfo {
  version: string;
  integrity?: string;
  capabilities: ModuleCapabilities;
  capabilitiesDeclared: boolean;
  lockfileHash?: string;
}

/** Lockfiles a published package can ship, in the order npm prefers them. */
export const MODULE_LOCKFILES = ["npm-shrinkwrap.json", "package-lock.json"];

/** sha256 of the module's own lockfile (the one its transitive deps are installed from), if any. */
export function hashModuleLockfile(moduleDir: string): string | undefined {
  for (const f of MODULE_LOCKFILES) {
    try {
      return crypto.createHash("sha256").update(fs.readFileSync(path.join(moduleDir, f))).digest("hex");
    } catch {
      // try next
    }
  }
  return undefined;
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
  const moduleDir = path.join(knowhowDir, "node_modules", name);
  const decl = readModuleCapabilities(moduleDir);
  return {
    version,
    integrity,
    capabilities: decl.capabilities,
    capabilitiesDeclared: decl.declared,
    lockfileHash: hashModuleLockfile(moduleDir),
  };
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
    capabilities: info.capabilities,
    capabilitiesDeclared: info.capabilitiesDeclared,
    ...(info.lockfileHash ? { lockfileHash: info.lockfileHash } : {}),
  };
  lock.modules[name] = entry;
  writeModulesLock(knowhowDir, lock);
  return entry;
}

/** Capabilities the installed package declares MORE than the recorded approval (undefined = no previous approval, or no growth). */
export function capabilityGrowth(knowhowDir: string, name: string): CapabilityDiff | undefined {
  const prev = readModulesLock(knowhowDir).modules[name];
  const installed = readInstalledModuleInfo(knowhowDir, name);
  if (!prev || !installed) return undefined;
  const approved = prev.capabilities ? normalizeCapabilities(prev.capabilities) : { ...ALL_CAPABILITIES };
  const diff = diffCapabilities(approved, installed.capabilities);
  return diff.grows ? diff : undefined;
}

export type ModuleVerifyStatus =
  /** Installed under <dir>/node_modules and matches the lock. */
  | "verified"
  /** Not managed by `knowhow modules` (relative path, workspace symlink, cwd/node_modules, global npm). */
  | "unmanaged"
  /** Managed location but no lock entry yet (installed before locks existed). */
  | "unlocked"
  /** Lock exists and the installed package differs from it. */
  | "mismatch"
  /** The installed module declares a capability that was not approved. Refused until `trust`. */
  | "capability-growth";

export interface ModuleVerifyResult {
  status: ModuleVerifyStatus;
  knowhowDir?: string;
  name?: string;
  reason?: string;
  /** For "capability-growth" (and informational on "verified" when narrowed). */
  diff?: CapabilityDiff;
  /** "verified" but the lock should be refreshed (capabilities narrowed / lockfile hash first seen). */
  refresh?: boolean;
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
  // transitive dependencies: the module's own lockfile must be the one that was approved
  if (entry.lockfileHash && installed.lockfileHash !== entry.lockfileHash) {
    return {
      status: "mismatch",
      knowhowDir,
      name,
      reason: installed.lockfileHash
        ? "the module's lockfile (transitive dependencies) changed since it was approved"
        : "the module's lockfile (transitive dependencies) is missing but one was approved",
    };
  }
  // capabilities: entries from before sf4 have none recorded = everything
  const approved = entry.capabilities ? normalizeCapabilities(entry.capabilities) : { ...ALL_CAPABILITIES };
  const diff = diffCapabilities(approved, installed.capabilities);
  if (diff.grows) {
    return {
      status: "capability-growth",
      knowhowDir,
      name,
      diff,
      reason: `now declares more than was approved: ${diff.added.map((a) => `+ ${a}`).join(", ")}`,
    };
  }
  const refresh =
    diff.removed.length > 0 ||
    entry.capabilities === undefined ||
    (!entry.lockfileHash && !!installed.lockfileHash);
  return { status: "verified", knowhowDir, name, diff, refresh };
}

/**
 * sf4: STRICT by default - a module with no lock entry is NOT loaded (install it with `knowhow modules install`, or
 * approve it with `knowhow modules trust <name>`).
 * Opt out (legacy behaviour: warn, then lock on first load): KNOWHOW_MODULES_LOCK=warn.
 * `KNOWHOW_MODULES_LOCK=strict` is still accepted and is the same as the default.
 */
export function isStrictModuleLock(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.KNOWHOW_MODULES_LOCK || "").toLowerCase() !== "warn";
}
