import { Command } from "commander";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { getConfig, getGlobalConfig, updateConfig, updateGlobalConfig } from "../config";
import * as readline from "readline";
import {
  assertModuleSpec,
  classifyModuleSpec,
  dedupeModuleSpecsByName,
  findConfiguredModuleSpec,
  moduleSpecName,
  runNpm,
  upsertModuleSpec,
  validateModuleSpec,
} from "../services/modules/npmSpec";
import {
  ALL_CAPABILITIES,
  describeCapabilities,
  diffCapabilities,
  normalizeCapabilities,
} from "../services/modules/capabilities";
import {
  MODULE_LOCKFILES,
  MODULES_LOCK_FILE,
  capabilityGrowth,
  readInstalledModuleInfo,
  readModulesLock,
  recordModuleLock,
} from "../services/modules/moduleLock";

export { validateModuleSpec };

// Default built-in modules that `knowhow modules setup` adds to the config.
export const BUILTIN_MODULES = [
  "@tyvm/knowhow-module-script",
  "@tyvm/knowhow-module-terminal",
];

// Built-ins whose install failure only warns during `modules setup` (they are not needed to run agents).
// (Opt-in modules such as @tyvm/knowhow-module-acp are NOT built-ins: users install them with
// `knowhow modules install <name>`.)
export const OPTIONAL_BUILTIN_MODULES: string[] = [];

/**
 * Returns the path to the .knowhow directory (used as npm install prefix).
 * For global: ~/.knowhow
 * For local:  <cwd>/.knowhow
 */
function getKnowhowDir(isGlobal: boolean): string {
  if (isGlobal) {
    return path.join(os.homedir(), ".knowhow");
  }
  return path.join(process.cwd(), ".knowhow");
}

/**
 * Ensures the .knowhow directory has a minimal package.json so
 * `npm install --prefix` works cleanly without polluting the project root.
 */
function ensureKnowhowPackageJson(knowhowDir: string): void {
  const pkgPath = path.join(knowhowDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    fs.mkdirSync(knowhowDir, { recursive: true });
    fs.writeFileSync(
      pkgPath,
      JSON.stringify({ name: "knowhow-modules", private: true, version: "1.0.0" }, null, 2)
    );
  }
}

/**
 * Options that control how a module is installed via npm.
 */
interface InstallOptions {
  /**
   * When true, force npm to run the module's install/build lifecycle scripts
   * (preinstall/install/postinstall) in the foreground.
   *
   * This matters for native modules like `isolated-vm`, whose `install` script
   * (`node-gyp-build || node-gyp rebuild`) selects/copies the correct prebuilt
   * binary (or compiles from source). npm 11 and some org/CI policies block
   * install scripts by default, which leaves native deps in a broken/mismatched
   * state that later aborts the process at require-time (e.g. the
   * `IsolateSpecificSize` assertion). Passing this flag ensures those scripts
   * actually run so the right binary is in place.
   */
  allowScripts?: boolean;
}

/**
 * Run `npm install --prefix <knowhowDir> <mod>` so that modules land in
 * .knowhow/node_modules rather than the project's node_modules.
 *
 * When `allowScripts` is set, we explicitly force install lifecycle scripts to
 * run (`--foreground-scripts --ignore-scripts=false`) so native modules build
 * correctly even under npm 11 / restrictive org policies that skip scripts by
 * default.
 */
/**
 * The package.json `npm ci` is run against: the dependency sets recorded in the lockfile's own root entry.
 * First-party shrinkwraps are generated from a runtime-only view (scripts/gen-module-shrinkwrap.mjs drops
 * devDependencies + peerDependencies) and `npm ci` refuses a lockfile out of sync with package.json - even for
 * omitted dev deps - so running it against the published package.json fails. Fails closed when the lockfile's
 * runtime dependencies are not exactly the package's (the lockfile would not cover what the module needs).
 */
export function lockfileInstallPackageJson(pkg: any, lock: any): Record<string, unknown> {
  const root = lock?.packages?.[""];
  if (!root || typeof root !== "object") throw new Error("lockfile has no root package entry (lockfileVersion < 2?)");
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    if (!sameDeps(root[field], pkg?.[field])) throw new Error(`lockfile ${field} do not match package.json`);
  }
  const out: Record<string, unknown> = { name: pkg?.name, version: pkg?.version };
  for (const field of LOCK_ROOT_DEP_FIELDS) if (root[field]) out[field] = root[field];
  return out;
}

const LOCK_ROOT_DEP_FIELDS = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"] as const;

function sameDeps(a: Record<string, string> = {}, b: Record<string, string> = {}): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/**
 * `npm ci` against the lockfile the package ships (argv only, scripts off unless allowed). It runs in a staging dir
 * next to the module (same filesystem) holding the runtime-only package.json + the lockfile, and the resulting
 * node_modules then replaces <moduleDir>/node_modules. The module's own package.json and lockfile are untouched, so
 * the recorded lockfile hash still matches what was published.
 */
export function installModuleDependenciesFromLockfile(
  knowhowDir: string,
  name: string,
  options: InstallOptions = {}
): "ci" | "no-lockfile" {
  const moduleDir = path.join(knowhowDir, "node_modules", name);
  const lockfile = MODULE_LOCKFILES.find((f) => fs.existsSync(path.join(moduleDir, f)));
  if (!lockfile) {
    console.warn(
      `⚠️  ${name} ships no npm-shrinkwrap.json / package-lock.json: its transitive dependencies are not pinned (resolved by npm just now).`
    );
    return "no-lockfile";
  }
  const ciArgs = [
    "ci",
    "--omit=dev",
    "--omit=peer",
    ...(options.allowScripts ? ["--foreground-scripts", "--ignore-scripts=false"] : ["--ignore-scripts"]),
  ];
  let lock: any;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(moduleDir, lockfile), "utf8"));
  } catch (e: any) {
    throw new Error(`${name}'s ${lockfile} is not valid JSON (${e?.message ?? e}); the module was NOT locked and will not load.`);
  }
  if (!lock?.packages?.[""]) {
    // lockfileVersion 1 (no root entry): npm ci against the package as published, in place.
    try {
      runNpm(ciArgs, { cwd: moduleDir, stdio: "inherit" });
    } catch (e: any) {
      throw new Error(
        `npm ci against ${name}'s own lockfile failed (${e?.message ?? e}); the module was NOT locked and will not load.`
      );
    }
    return "ci";
  }
  const stage = fs.mkdtempSync(path.join(path.dirname(moduleDir), `.kh-ci-${path.basename(moduleDir)}-`));
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(moduleDir, "package.json"), "utf8"));
    fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(lockfileInstallPackageJson(pkg, lock), null, 2));
    fs.copyFileSync(path.join(moduleDir, lockfile), path.join(stage, lockfile));
    runNpm(ciArgs, { cwd: stage, stdio: "inherit" });
    const target = path.join(moduleDir, "node_modules");
    fs.rmSync(target, { recursive: true, force: true });
    const staged = path.join(stage, "node_modules");
    if (fs.existsSync(staged)) fs.renameSync(staged, target);
  } catch (e: any) {
    throw new Error(
      `npm ci against ${name}'s own lockfile failed (${e?.message ?? e}); the module was NOT locked and will not load.`
    );
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return "ci";
}

export function npmInstallToKnowhow(
  mod: string,
  knowhowDir: string,
  options: InstallOptions = {}
): void {
  // SECURITY (CLI-3): the spec may come from config or CLI args. Validate it
  // and pass it to npm as a single argv element - never through a shell string.
  assertModuleSpec(mod);
  // --omit=peer: every first-party module declares @tyvm/knowhow as a peerDependency. npm >= 7 would otherwise
  // auto-install a NESTED copy of the CLI (whatever was latest at install time) into <knowhowDir>/node_modules, which
  // shadows the running CLI for the modules (e.g. "Cannot find module '@tyvm/knowhow/sdk'" with a stale copy).
  // Modules resolve the running CLI through Module.globalPaths instead (see ModulesService.loadModulesFrom).
  const args = [
    "install",
    "--prefix",
    knowhowDir,
    mod,
    "--omit=peer",
    ...(options.allowScripts
      ? ["--foreground-scripts", "--ignore-scripts=false"]
      : []),
  ];
  runNpm(args, { stdio: "inherit" });

  const name = moduleSpecName(mod);

  // SECURITY (sf4): transitive dependencies. When the package ships its own lockfile, reinstall its dependency tree
  // from it with `npm ci` (exact versions + integrity from the author's lockfile). Without one the tree is whatever
  // npm resolved just now: warn (not an error, so older packages keep installing) and record no lockfile hash.
  installModuleDependenciesFromLockfile(knowhowDir, name, options);

  // SECURITY (sf4): an update that ADDS a capability is not locked: it stays refused by the loader until
  // `knowhow modules trust <name>` shows the diff and the user approves.
  const growth = capabilityGrowth(knowhowDir, name);
  if (growth) {
    throw new Error(
      `${name} now declares more capabilities than were approved: ${growth.added.map((a) => `+ ${a}`).join(", ")}. ` +
        `It will not load until you review and approve it: knowhow modules trust ${name}`
    );
  }

  // SECURITY (CLI-3): pin what was just installed (version + npm integrity) so the loader can
  // refuse a package that is later swapped or re-resolved.
  try {
    const locked = recordModuleLock(knowhowDir, mod, "install");
    if (locked) {
      console.log(
        `🔒 Locked ${moduleSpecName(mod)}@${locked.version}${locked.integrity ? ` (${locked.integrity.slice(0, 22)}…)` : ""}`
      );
    }
  } catch (e: any) {
    console.warn(`⚠️  Could not write ${MODULES_LOCK_FILE}: ${e?.message ?? e}`);
  }

  // When scripts weren't explicitly allowed, npm 11+ (and restrictive org/CI
  // policies) silently *skip* package install/build scripts. For native addons
  // like isolated-vm this leaves the package present but its native binary
  // unbuilt — which later aborts at runtime with a cryptic error. Detect that
  // situation now and tell the user exactly how to fix it (re-run with
  // --allow-scripts) rather than letting them hit the runtime crash.
  if (!options.allowScripts) {
    warnIfInstallScriptsSkipped(knowhowDir);
  }
}

/**
 * Names of lifecycle scripts that run during `npm install` and typically build
 * native code. If a freshly-installed package declares any of these AND we
 * installed without allowing scripts, they were skipped.
 */
const INSTALL_LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall"];

/**
 * Walk the installed dependency tree under <knowhowDir>/node_modules and return
 * the names of packages that declare native/build install-lifecycle scripts.
 *
 * This reads the *actually installed* package.json files (rather than querying
 * the registry) so it works offline, reflects the real resolved tree, and
 * catches transitive dependencies (e.g. isolated-vm pulled in by a module).
 */
function findPackagesWithInstallScripts(knowhowDir: string): string[] {
  const nodeModules = path.join(knowhowDir, "node_modules");
  const found = new Set<string>();

  const readPkgScripts = (pkgDir: string): void => {
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJsonPath)) return;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
      const scripts = pkg.scripts ?? {};
      const hasInstallScript = INSTALL_LIFECYCLE_SCRIPTS.some(
        (s) => typeof scripts[s] === "string" && scripts[s].trim().length > 0
      );
      if (hasInstallScript && pkg.name) {
        found.add(pkg.name);
      }
    } catch {
      // ignore malformed package.json
    }
  };

  const scanDir = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".bin" || entry.name === ".cache") continue;
      const full = path.join(dir, entry.name);
      if (entry.name.startsWith("@")) {
        // scope directory — recurse one level into the scoped packages
        scanDir(full);
        continue;
      }
      readPkgScripts(full);
      // Recurse into nested node_modules for hoisting edge cases.
      const nested = path.join(full, "node_modules");
      if (fs.existsSync(nested)) scanDir(nested);
    }
  };

  scanDir(nodeModules);
  return Array.from(found).sort();
}

/**
 * Check whether the just-installed tree contains packages with install scripts
 * (that were skipped because --allow-scripts wasn't passed) and, if so, print a
 * clear warning telling the user to re-run with --allow-scripts.
 */
function warnIfInstallScriptsSkipped(knowhowDir: string): void {
  let pkgsWithScripts: string[] = [];
  try {
    pkgsWithScripts = findPackagesWithInstallScripts(knowhowDir);
  } catch {
    return;
  }
  if (pkgsWithScripts.length === 0) return;

  console.warn(
    "\n⚠️  Some installed packages have native install/build scripts that may have\n" +
      "   been skipped (npm 11+ blocks install scripts by default):\n" +
      pkgsWithScripts.map((p) => `     • ${p}`).join("\n") +
      "\n\n   If a module fails to load at runtime (e.g. isolated-vm), re-run the\n" +
      "   install with --allow-scripts so these build steps can run:\n\n" +
      "     knowhow modules install <module> --allow-scripts\n" +
      "     # or\n" +
      "     knowhow modules setup --allow-scripts\n"
  );
}

/**
 * Returns true if a module package is already installed in the given knowhow dir.
 * `mod` may be a full spec ("name@1.2.3"): the package is looked up by NAME, and an exact pin additionally
 * requires that exact version to be the installed one.
 */
export function isModuleInstalled(mod: string, knowhowDir: string): boolean {
  const name = moduleSpecName(mod);
  try {
    require.resolve(name, {
      paths: [path.join(knowhowDir, "node_modules"), knowhowDir],
    });
  } catch {
    return false;
  }
  const pin = classifyModuleSpec(mod);
  if (pin.kind === "exact") return getInstalledVersion(name, knowhowDir) === pin.version;
  return true;
}

interface NpmRegistryInfo {
  latestVersion: string;
  publishedAt: string;
}

/**
 * Fetch the latest version and publish time from the npm registry for a package (by NAME: a version suffix on
 * `mod` is ignored). When `version` is given, `publishedAt` is that version's publish time instead.
 * Returns null if the package info can't be fetched.
 */
export async function fetchNpmRegistryInfo(mod: string, version?: string): Promise<NpmRegistryInfo | null> {
  try {
    assertModuleSpec(mod);
    const name = moduleSpecName(mod);
    // npm view <pkg> version time --json returns either a single value or array
    const output = runNpm(["view", name, "version", "time", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
    }) as unknown as string;
    const parsed = JSON.parse(output.trim());
    let latestVersion: string;
    let timestamps: Record<string, string> = {};
    if (Array.isArray(parsed)) {
      latestVersion = parsed[0];
      timestamps = parsed[1] || {};
    } else if (parsed && typeof parsed === "object") {
      latestVersion = parsed["version"] || "";
      timestamps = parsed["time"] || {};
    } else {
      latestVersion = String(parsed);
    }
    const publishedAt = timestamps[version ?? latestVersion] || timestamps["modified"] || "";
    return { latestVersion, publishedAt };
  } catch {
    return null;
  }
}

/**
 * Simple engine range checker — handles the common cases:
 *   ">=22"  ">=22.0.0"  "^20"  "20.x"  "*"  ""
 * Returns true if the given nodeVersion satisfies the range.
 * Falls back to true (permissive) for unsupported range syntax.
 */
function nodeSatisfiesRange(nodeVersion: string, range: string): boolean {
  if (!range || range === "*" || range === "") return true;

  // Parse "major.minor.patch" from e.g. "v20.17.0"
  const vMatch = nodeVersion.replace(/^v/, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!vMatch) return true;
  const vMajor = parseInt(vMatch[1], 10);
  const vMinor = parseInt(vMatch[2] ?? "0", 10);
  const vPatch = parseInt(vMatch[3] ?? "0", 10);
  const vNum = vMajor * 1_000_000 + vMinor * 1_000 + vPatch;

  function parseVersion(s: string): number {
    const m = s.trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    if (!m) return 0;
    return parseInt(m[1], 10) * 1_000_000 + parseInt(m[2] ?? "0", 10) * 1_000 + parseInt(m[3] ?? "0", 10);
  }

  // Handle " || " — any segment satisfying is fine
  if (range.includes("||")) {
    return range.split("||").some((r) => nodeSatisfiesRange(nodeVersion, r.trim()));
  }

  // Handle space-separated AND conditions e.g. ">=14 <18"
  const parts = range.trim().split(/\s+/);
  for (const part of parts) {
    const gteMatch = part.match(/^>=(.+)/);
    const gtMatch = part.match(/^>(?!=)(.+)/);
    const lteMatch = part.match(/^<=(.+)/);
    const ltMatch = part.match(/^<(?!=)(.+)/);
    const caretMatch = part.match(/^\^(\d+)/);
    const tildeMatch = part.match(/^~(\d+)(?:\.(\d+))?/);
    const exactMatch = part.match(/^(\d+(?:\.\d+)*)/);

    if (gteMatch) {
      if (vNum < parseVersion(gteMatch[1])) return false;
    } else if (gtMatch) {
      if (vNum <= parseVersion(gtMatch[1])) return false;
    } else if (lteMatch) {
      if (vNum > parseVersion(lteMatch[1])) return false;
    } else if (ltMatch) {
      if (vNum >= parseVersion(ltMatch[1])) return false;
    } else if (caretMatch) {
      const base = parseVersion(caretMatch[1]);
      const baseMajor = parseInt(caretMatch[1], 10);
      if (vNum < base || vMajor !== baseMajor) return false;
    } else if (tildeMatch) {
      const baseMajor = parseInt(tildeMatch[1], 10);
      const baseMinor = parseInt(tildeMatch[2] ?? "0", 10);
      const base = parseVersion(`${baseMajor}.${baseMinor}`);
      const nextMinor = parseVersion(`${baseMajor}.${baseMinor + 1}`);
      if (vNum < base || vNum >= nextMinor) return false;
    } else if (exactMatch && !part.startsWith("v")) {
      // e.g. "20.x" or "20"
      const xMatch = part.match(/^(\d+)(?:\.x)?$/);
      if (xMatch) {
        if (vMajor !== parseInt(xMatch[1], 10)) return false;
      }
    }
    // Unknown operators — fall through (permissive)
  }
  return true;
}

/**
 * Fetch the latest version of a package that is compatible with the current
 * Node.js engine. Falls back to "@latest" if no engine info is available.
 *
 * Uses the npm registry API to get per-version engine requirements.
 */
export async function fetchLatestCompatibleVersion(spec: string): Promise<string> {
  assertModuleSpec(spec);
  // Works on the package NAME: any @version/@range/@tag suffix on `spec` is ignored (callers decide what to do with pins).
  const mod = moduleSpecName(spec);
  const currentNode = process.version; // e.g. "v20.17.0"
  try {
    // Encode scoped package names for URL (e.g. @tyvm/pkg -> @tyvm%2Fpkg)
    const encodedMod = mod.replace(/^@/, "").replace("/", "%2F");
    const registryUrl = mod.startsWith("@")
      ? `https://registry.npmjs.org/@${encodedMod}`
      : `https://registry.npmjs.org/${mod}`;

    const response = await fetch(registryUrl);
    if (!response.ok) throw new Error(`Registry returned ${response.status}`);
    const pkgData = await response.json() as any;

    // pkgData.versions is a map of version -> package metadata
    const versionsMap: Record<string, any> = pkgData.versions ?? {};
    const allVersions = Object.keys(versionsMap);

    // Build per-version engine map from actual per-version metadata
    const enginesByVersion: Record<string, string> = {};
    for (const [v, meta] of Object.entries(versionsMap)) {
      enginesByVersion[v] = (meta as any)?.engines?.node ?? "";
    }

    if (allVersions.length === 0) return `${mod}@latest`;

    // Sort versions descending (simple semver numeric sort)
    const sorted = [...allVersions].sort((a, b) => {
      const pa = a.split(".").map(Number);
      const pb = b.split(".").map(Number);
      for (let i = 0; i < 3; i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
      }
      return 0;
    });

    for (const v of sorted) {
      const engineRange = enginesByVersion[v] ?? "";
      if (nodeSatisfiesRange(currentNode, engineRange)) {
        return `${mod}@${v}`;
      }
    }

    // No compatible version found — warn and fall back to latest
    console.warn(`⚠️  No version of ${mod} found compatible with Node ${currentNode}. Installing latest anyway.`);
    return `${mod}@latest`;
  } catch {
    // Can't fetch registry info — fall back to latest
    return `${mod}@latest`;
  }
}

/**
 * Resolve a range/tag spec ("name@^1.2.0", "name@next") to the highest concrete version npm would install,
 * by asking `npm view` (npm does the semver matching). Returns null when nothing matches / registry unreachable.
 */
export function resolveModuleSpecVersion(spec: string): string | null {
  try {
    assertModuleSpec(spec);
    const output = runNpm(["view", spec, "version", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
    }) as unknown as string;
    const parsed = JSON.parse(String(output).trim());
    // a range matching several versions prints them in ascending order
    const v = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/**
 * Get the currently installed version of a package in .knowhow/node_modules (by package NAME; a spec is accepted).
 */
export function getInstalledVersion(mod: string, knowhowDir: string): string | null {
  try {
    const pkgJsonPath = path.join(knowhowDir, "node_modules", moduleSpecName(mod), "package.json");
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
    return pkgJson.version ?? null;
  } catch {
    return null;
  }
}

/**
 * Format a date string as a human-readable relative time (e.g. "2 days ago").
 */
function formatRelativeTime(isoDate: string): string {
  if (!isoDate) return "unknown";
  const then = new Date(isoDate).getTime();
  if (isNaN(then)) return "unknown";
  const diffMs = Date.now() - then;
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 2) return "just now";
  if (diffMins < 60) return `${diffMins} minutes ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours} hour${diffHours !== 1 ? "s" : ""} ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays} day${diffDays !== 1 ? "s" : ""} ago`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths} month${diffMonths !== 1 ? "s" : ""} ago`;
  const diffYears = Math.floor(diffMonths / 12);
  return `${diffYears} year${diffYears !== 1 ? "s" : ""} ago`;
}

/**
 * Prompt the user for a yes/no confirmation.
 */
function promptConfirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(`${question} (y/N) `, (answer) => {
      rl.close();
      resolve(
        answer.trim().toLowerCase() === "y" ||
          answer.trim().toLowerCase() === "yes"
      );
    });
  });
}

/**
 * SECURITY (CLI-3): installing an npm module executes third-party code (at
 * install time when scripts are allowed, and at every CLI start via require()).
 * Require explicit confirmation listing the exact packages. `--yes` skips the
 * prompt; a non-interactive session without `--yes` fails closed.
 *
 * Returns true when the install may proceed, false when the user declined.
 */
export async function confirmModuleInstall(
  specs: string[],
  opts: { yes?: boolean; allowScripts?: boolean } = {}
): Promise<boolean> {
  specs.forEach((s) => assertModuleSpec(s));
  if (opts.yes) return true;
  if (!process.stdin.isTTY) {
    throw new Error(
      `Refusing to install ${specs.join(", ")} non-interactively without confirmation. ` +
        `Re-run with --yes to approve.`
    );
  }
  console.log("\nThe following npm package(s) will be installed and then loaded (executed) by knowhow:");
  specs.forEach((s) => console.log(`  - ${s}`));
  if (opts.allowScripts) {
    console.log("  ! --allow-scripts is set: the packages' install/postinstall scripts WILL run on this machine.");
  }
  return promptConfirm("Only continue if you trust these packages. Install?");
}

/**
 * Why `modules setup` must (re)install a builtin, or null when it is already converged.
 * `spec` is the configured spec (or bare name); `target` is what setup would install
 * (the pinned spec, or "name@<latest compatible>" / "name@latest" when the registry is unreachable).
 */
export function builtinSetupReason(
  spec: string,
  target: string,
  knowhowDir: string,
  opts: { allowScripts?: boolean } = {}
): string | null {
  const name = moduleSpecName(spec);
  if (!isModuleInstalled(spec, knowhowDir)) {
    return getInstalledVersion(name, knowhowDir) ? `installed version does not match ${spec}` : "not installed";
  }
  const installed = getInstalledVersion(name, knowhowDir);
  const wanted = classifyModuleSpec(target);
  if (wanted.kind === "exact" && wanted.version && installed !== wanted.version) {
    return `outdated (${installed ?? "unknown"} -> ${wanted.version})`;
  }
  const locked = readModulesLock(knowhowDir).modules[name];
  if (!locked) return "not recorded in " + MODULES_LOCK_FILE;
  if (locked.version !== installed) {
    return `${MODULES_LOCK_FILE} has ${locked.version}, installed is ${installed ?? "unknown"}`;
  }
  if (opts.allowScripts) return "--allow-scripts: re-running install scripts";
  return null;
}

/** Version of the running knowhow CLI (null if it can't be determined). */
function runningCliVersion(): string | null {
  try {
    // src/commands -> package root (also works from ts_build/src/commands, where package.json is copied)
    for (const rel of ["../../package.json", "../../../package.json"]) {
      const p = path.join(__dirname, rel);
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, "utf-8"));
        if (pkg.name === "@tyvm/knowhow") return pkg.version ?? null;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Older installs (before --omit=peer) left a nested copy of the CLI at <knowhowDir>/node_modules/@tyvm/knowhow.
 * Modules resolve their `@tyvm/knowhow` peer to that copy before the running CLI, so a stale one breaks them.
 * Removes it when its version differs from the running CLI. Returns true if something was removed.
 */
export function removeStalePeerCli(knowhowDir: string, cliVersion = runningCliVersion()): boolean {
  const peerDir = path.join(knowhowDir, "node_modules", "@tyvm", "knowhow");
  if (!cliVersion || !fs.existsSync(path.join(peerDir, "package.json"))) return false;
  // never delete the CLI we are running from
  const here = path.resolve(__dirname);
  const peerReal = fs.realpathSync(peerDir);
  if (here === peerReal || here.startsWith(peerReal + path.sep)) return false;
  const peerVersion = getInstalledVersion("@tyvm/knowhow", knowhowDir);
  if (peerVersion === cliVersion) return false;
  console.log(
    `🧹 Removing stale @tyvm/knowhow ${peerVersion ?? "?"} from ${path.join(knowhowDir, "node_modules")} ` +
      `(running CLI is ${cliVersion}; modules use the running CLI)`
  );
  fs.rmSync(peerDir, { recursive: true, force: true });
  // a hand-run `npm install @tyvm/knowhow` in the dir also recorded it as a dependency, which the next
  // `npm install --prefix` would restore: drop it from package.json too.
  try {
    const pkgPath = path.join(knowhowDir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    if (pkg.dependencies?.["@tyvm/knowhow"]) {
      delete pkg.dependencies["@tyvm/knowhow"];
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    }
  } catch {
    // no/invalid package.json: nothing to clean
  }
  return true;
}

export function addModulesCommand(program: Command): void {
  const modulesCmd = program
    .command("modules")
    .description("Manage knowhow modules (install, add to config, list)");

  modulesCmd
    .command("setup")
    .description(
      "Add default built-in modules to your config and install them into .knowhow/node_modules"
    )
    .option("--global", "Use the global config (~/.knowhow/knowhow.json)")
    .option("-y, --yes", "Skip the install confirmation prompt")
    .option(
      "--allow-scripts",
      "Allow modules' native install/build scripts to run (needed for native deps like isolated-vm under npm 11)"
    )
    .option("--no-upgrade", "Only install missing/unlocked modules; don't upgrade installed ones to the latest release")
    .action(async (opts) => {
      try {
        const isGlobal: boolean = opts.global ?? false;
        const allowScripts: boolean = opts.allowScripts ?? false;
        const cfg = isGlobal ? await getGlobalConfig() : await getConfig();
        const configLabel = isGlobal
          ? "~/.knowhow/knowhow.json"
          : ".knowhow/knowhow.json";

        if (!cfg.modules) cfg.modules = [];

        const knowhowDir = getKnowhowDir(isGlobal);
        ensureKnowhowPackageJson(knowhowDir);

        // Converge: a builtin is (re)installed when it is missing, outdated (unpinned and older than the latest
        // Node-compatible release / exact pin not the installed version), unlocked/lock-mismatched in
        // modules.lock.json, or --allow-scripts was passed (to re-run native builds). This makes
        // `knowhow modules setup --global --yes` the single idempotent command for CI/images.
        let anyChanges = false;
        if (removeStalePeerCli(knowhowDir)) anyChanges = true;
        // A builtin that is already in the config (pinned or not) keeps the spec the user wrote: setup installs
        // THAT spec and never adds a second entry for the same package.
        const plans: { mod: string; target: string; reason: string }[] = [];
        for (const mod of BUILTIN_MODULES) {
          if (mod.startsWith(".") || mod.startsWith("/")) continue;
          const configured = findConfiguredModuleSpec(cfg.modules, mod);
          // pinned/ranged/tagged config entries install exactly what was configured; only an unpinned
          // (or absent) entry gets the latest version compatible with this Node.
          const pinned = configured && classifyModuleSpec(configured).kind !== "unpinned";
          const target = pinned
            ? (configured as string)
            : opts.upgrade === false && isModuleInstalled(mod, knowhowDir)
            ? mod
            : await fetchLatestCompatibleVersion(mod);
          const reason = builtinSetupReason(configured ?? mod, target, knowhowDir, { allowScripts });
          if (reason) plans.push({ mod, target, reason });
        }
        if (plans.length > 0) {
          for (const p of plans) console.log(`• ${p.mod}: ${p.reason}`);
          const ok = await confirmModuleInstall(
            plans.map((p) => p.target),
            { yes: opts.yes, allowScripts }
          );
          if (!ok) {
            console.log("Cancelled. Nothing was installed.");
            return;
          }
        }
        for (const mod of BUILTIN_MODULES) {
          const plan = plans.find((p) => p.mod === mod);
          if (plan) {
            try {
              console.log(`📦 Installing ${plan.target}...`);
              npmInstallToKnowhow(plan.target, knowhowDir, { allowScripts });
              console.log(`✅ Installed ${mod}`);
              anyChanges = true;
            } catch (installError: any) {
              // An optional built-in (e.g. one not yet published to npm) must not fail the whole setup:
              // image builds and worker boot run `modules setup` non-interactively under `set -e`.
              if (!OPTIONAL_BUILTIN_MODULES.includes(mod)) throw installError;
              console.warn(
                `⚠️  Skipped optional module ${mod}: ${installError?.message ?? installError}`
              );
              continue;
            }
          }
          if (!findConfiguredModuleSpec(cfg.modules, mod) && !cfg.modules.includes(mod)) {
            cfg.modules.push(mod);
            console.log(`✅ Added ${mod} to ${configLabel}`);
            anyChanges = true;
          }
        }

        if (!anyChanges) {
          console.log(
            `✅ All default modules are in ${configLabel}, installed, up to date and locked. Nothing to do.`
          );
        } else {
          await (isGlobal ? updateGlobalConfig(cfg) : updateConfig(cfg));
          console.log(
            `\n🎉 Setup complete! Modules ready in ${knowhowDir}/node_modules.`
          );
        }
      } catch (error: any) {
        console.error("Error during modules setup:", error.message ?? error);
        process.exit(1);
      }
    });

  modulesCmd
    .command("install [module]")
    .description(
      "Install a module into .knowhow/node_modules and add it to your config. " +
      "<module> is an npm spec: `name` (latest), `name@1.2.3` (pins that exact version in the config), " +
      "`name@^1.2.0` (range) or `name@tag`. An existing config entry for the same package is replaced, never duplicated. " +
      "If no module is given, installs every module already in the config (pinned entries install their pinned version)."
    )
    .option("--global", "Use the global config (~/.knowhow/knowhow.json)")
    .option(
      "--latest",
      "Install the latest version compatible with this Node (bypasses package-lock). With no <module>, ignores " +
        "version pins for this run only (the config is not rewritten). Cannot be combined with an explicit name@version."
    )
    .option("-y, --yes", "Skip the install confirmation prompt")
    .option(
      "--allow-scripts",
      "Allow the module's native install/build scripts to run (needed for native deps like isolated-vm under npm 11)"
    )
    .action(async (moduleName: string | undefined, opts) => {
      try {
        const isGlobal: boolean = opts.global ?? false;
        const allowScripts: boolean = opts.allowScripts ?? false;
        const cfg = isGlobal ? await getGlobalConfig() : await getConfig();
        const configLabel = isGlobal
          ? "~/.knowhow/knowhow.json"
          : ".knowhow/knowhow.json";

        if (!cfg.modules) cfg.modules = [];

        const knowhowDir = getKnowhowDir(isGlobal);
        ensureKnowhowPackageJson(knowhowDir);

        if (!moduleName) {
          // No module specified — install everything already in the config
          const installable = dedupeModuleSpecsByName(
            cfg.modules.filter((m) => !m.startsWith(".") && !m.startsWith("/"))
          );
          if (installable.length === 0) {
            console.log(`ℹ No installable modules found in ${configLabel}.`);
            return;
          }
          installable.forEach((m) => assertModuleSpec(m));
          if (!(await confirmModuleInstall(installable, { yes: opts.yes, allowScripts }))) {
            console.log("Cancelled. Nothing was installed.");
            return;
          }
          console.log(
            `📦 Installing ${installable.length} module(s) from ${configLabel} into ${knowhowDir}/node_modules...`
          );
          for (const mod of installable) {
            console.log(`  📦 Installing ${mod}...`);
            if (opts.latest && classifyModuleSpec(mod).kind !== "unpinned") {
              console.log(`     --latest: ignoring the pin ${mod} for this run (config unchanged)`);
            }
            const installTarget = opts.latest ? await fetchLatestCompatibleVersion(mod) : mod;
            npmInstallToKnowhow(installTarget, knowhowDir, { allowScripts });
            console.log(`  ✅ Installed ${mod}`);
          }
          console.log(`\n🎉 All modules installed!`);
          return;
        }

        // Install the specified module
        assertModuleSpec(moduleName);
        if (opts.latest && classifyModuleSpec(moduleName).kind !== "unpinned") {
          throw new Error(
            `--latest cannot be combined with ${moduleName}: drop the version (install ${moduleSpecName(moduleName)} --latest) or drop --latest.`
          );
        }
        if (!(await confirmModuleInstall([moduleName], { yes: opts.yes, allowScripts }))) {
          console.log("Cancelled. Nothing was installed.");
          return;
        }
        const installTarget = opts.latest ? await fetchLatestCompatibleVersion(moduleName) : moduleName;
        console.log(`📦 Installing ${installTarget} into ${knowhowDir}/node_modules...`);
        npmInstallToKnowhow(installTarget, knowhowDir, { allowScripts });
        console.log(`✅ Installed ${moduleName}`);

        // Save the spec exactly as given (so `name@1.2.3` pins the version). An entry for the same package
        // (pinned or not) is REPLACED, never duplicated.
        const upserted = upsertModuleSpec(cfg.modules, moduleName);
        if (upserted.changed) {
          cfg.modules = upserted.modules;
          if (isGlobal) {
            await updateGlobalConfig(cfg);
          } else {
            await updateConfig(cfg);
          }
          if (upserted.previous) {
            console.log(`✅ Replaced ${upserted.previous} with ${moduleName} in ${configLabel}`);
          } else {
            console.log(`✅ Added ${moduleName} to ${configLabel}`);
          }
        } else {
          console.log(`ℹ ${moduleName} is already in ${configLabel}`);
        }
      } catch (error: any) {
        console.error("Error during module install:", error.message ?? error);
        process.exit(1);
      }
    });

  modulesCmd
    .command("trust <module>")
    .description(
      "Re-approve the currently installed version/integrity of a module (after you reviewed it or changed it on purpose)"
    )
    .option("--global", "Use the global install (~/.knowhow)")
    .option("-y, --yes", "Do not ask for confirmation")
    .action(async (moduleName: string, opts) => {
      try {
        assertModuleSpec(moduleName);
        const name = moduleSpecName(moduleName);
        const knowhowDir = getKnowhowDir(opts.global ?? false);
        const info = readInstalledModuleInfo(knowhowDir, name);
        if (!info) {
          console.error(`✗ ${name} is not installed in ${knowhowDir}/node_modules. Use 'knowhow modules install ${name}'.`);
          process.exit(1);
        }
        const prev = readModulesLock(knowhowDir).modules[name];
        console.log(
          `${name}: installed ${info.version}${info.integrity ? ` (${info.integrity})` : " (no integrity in package-lock.json)"}`
        );
        if (prev) console.log(`  previously approved: ${prev.version}${prev.integrity ? ` (${prev.integrity})` : ""}`);
        // sf4: capability diff (approved -> installed). Undeclared = everything.
        const approvedCaps = prev?.capabilities ? normalizeCapabilities(prev.capabilities) : prev ? { ...ALL_CAPABILITIES } : undefined;
        console.log(
          `  capabilities: ${describeCapabilities(info.capabilities)}${info.capabilitiesDeclared ? "" : " (NOT declared by the module: assumed everything)"}`
        );
        if (approvedCaps) {
          const diff = diffCapabilities(approvedCaps, info.capabilities);
          for (const a of diff.added) console.log(`  + ${a}`);
          for (const r of diff.removed) console.log(`  - ${r}`);
          if (!diff.added.length && !diff.removed.length) console.log("  (capabilities unchanged)");
        }
        console.log(
          info.lockfileHash
            ? `  lockfile sha256: ${info.lockfileHash.slice(0, 16)}…`
            : "  lockfile: none shipped (transitive dependencies are not pinned)"
        );
        if (!opts.yes) {
          if (!process.stdin.isTTY) {
            console.error("✗ Refusing to trust a module non-interactively without --yes.");
            process.exit(1);
          }
          if (!(await promptConfirm(`Trust ${name}@${info.version}? It runs with your privileges.`))) {
            console.log("Cancelled.");
            return;
          }
        }
        recordModuleLock(knowhowDir, name, "trust");
        console.log(`🔒 Trusted ${name}@${info.version}`);
      } catch (error: any) {
        console.error("Error during modules trust:", error.message ?? error);
        process.exit(1);
      }
    });

  modulesCmd
    .command("list")
    .description("List all modules in your config")
    .option("--global", "Show global config modules only")
    .action(async (opts) => {
      try {
        const isGlobal: boolean = opts.global ?? false;
        const globalCfg = await getGlobalConfig();
        const localCfg = isGlobal ? null : await getConfig();

        const globalModules = globalCfg.modules || [];
        const localModules = localCfg?.modules || [];

        if (isGlobal) {
          console.log(`\n🌐 Global modules (~/.knowhow/knowhow.json):`);
          if (globalModules.length === 0) {
            console.log("  (none)");
          } else {
            globalModules.forEach((m, i) => console.log(`  ${i + 1}. ${m}`));
          }
        } else {
          console.log(`\n🌐 Global modules (~/.knowhow/knowhow.json):`);
          if (globalModules.length === 0) {
            console.log("  (none)");
          } else {
            globalModules.forEach((m, i) => console.log(`  ${i + 1}. ${m}`));
          }
          console.log(`\n📁 Local modules (.knowhow/knowhow.json):`);
          if (localModules.length === 0) {
            console.log("  (none)");
          } else {
            localModules.forEach((m, i) => console.log(`  ${i + 1}. ${m}`));
          }
        }
      } catch (error: any) {
        console.error("Error listing modules:", error.message ?? error);
        process.exit(1);
      }
    });

  modulesCmd
    .command("update")
    .description(
      "Check for updates to all modules in your config and update them. " +
      "Shows installed vs latest version with publish date before updating. " +
      "Modules pinned to an exact version (name@1.2.3) are skipped; range/tag entries (name@^1.2.0, name@next) update " +
      "to the newest version matching them. The config is never rewritten."
    )
    .option("--global", "Use the global config (~/.knowhow/knowhow.json)")
    .option("-y, --yes", "Skip confirmation prompt and update all outdated modules automatically")
    .option(
      "--allow-scripts",
      "Allow modules' native install/build scripts to run (needed for native deps like isolated-vm under npm 11)"
    )
    .option("--no-upgrade", "Only install missing/unlocked modules; don't upgrade installed ones to the latest release")
    .action(async (opts) => {
      try {
        const isGlobal: boolean = opts.global ?? false;
        const skipConfirm: boolean = opts.yes ?? false;
        const allowScripts: boolean = opts.allowScripts ?? false;
        const cfg = isGlobal ? await getGlobalConfig() : await getConfig();
        const configLabel = isGlobal
          ? "~/.knowhow/knowhow.json"
          : ".knowhow/knowhow.json";

        if (!cfg.modules || cfg.modules.length === 0) {
          console.log(`ℹ No modules found in ${configLabel}.`);
          return;
        }

        const knowhowDir = getKnowhowDir(isGlobal);
        ensureKnowhowPackageJson(knowhowDir);

        // Only check npm packages (not local paths)
        const installable = dedupeModuleSpecsByName(
          cfg.modules.filter((m) => !m.startsWith(".") && !m.startsWith("/"))
        );

        if (installable.length === 0) {
          console.log(`ℹ No npm modules found in ${configLabel}.`);
          return;
        }

        console.log(`🔍 Checking for updates to ${installable.length} module(s)...\n`);

        interface UpdateInfo {
          mod: string;
          installed: string | null;
          latest: string;
          compatibleVersion: string; // e.g. "@tyvm/knowhow-module-script@0.0.4"
          publishedAt: string;
          needsUpdate: boolean;
        }

        const updates: UpdateInfo[] = [];

        for (const mod of installable) {
          const pin = classifyModuleSpec(mod);
          const name = pin.name;
          if (pin.kind === "exact") {
            const have = getInstalledVersion(name, knowhowDir);
            console.log(
              `  📌 ${name}: pinned at ${pin.version} (skipping)` +
                (have !== pin.version
                  ? ` — installed: ${have ?? "(not installed)"}; run "knowhow modules install" to install the pinned version`
                  : "")
            );
            continue;
          }
          let rangeTarget: string | undefined; // "name@x.y.z" for a range/tag entry
          let rangeVersion: string | undefined;
          if (pin.kind === "range" || pin.kind === "tag") {
            const resolved = resolveModuleSpecVersion(mod);
            if (!resolved) {
              console.log(`  ⚠️  ${mod}: could not resolve ${pin.kind === "range" ? pin.range : pin.tag} (skipping)`);
              continue;
            }
            rangeVersion = resolved;
            rangeTarget = `${name}@${resolved}`;
          }
          const registryInfo = await fetchNpmRegistryInfo(name, rangeVersion);
          if (!registryInfo) {
            console.log(`  ⚠️  ${mod}: could not fetch registry info (skipping)`);
            continue;
          }
          const installed = getInstalledVersion(name, knowhowDir);
          const { latestVersion, publishedAt } = registryInfo;
          // Unpinned: find the latest compatible version for the current Node.js engine.
          // Range/tag: the newest version matching it (resolved by npm above).
          const compatibleInstallTarget = rangeTarget ?? (await fetchLatestCompatibleVersion(name));
          const compatibleVersion = compatibleInstallTarget.slice(name.length + 1); // strip "pkg@" prefix
          const needsUpdate = installed !== compatibleVersion;
          const timeAgo = formatRelativeTime(publishedAt);

          if (needsUpdate) {
            const installedStr = installed ?? "(not installed)";
            const versionLabel = compatibleVersion !== latestVersion
              ? `${compatibleVersion} (latest compatible with Node ${process.version}; absolute latest: ${latestVersion})`
              : compatibleVersion;
            console.log(`  📦 ${mod}`);
            console.log(`     installed: ${installedStr}  →  latest: ${versionLabel} (published ${timeAgo})`);
          } else {
            console.log(`  ✅ ${mod}  v${compatibleVersion}  (up to date, published ${timeAgo})`);
          }
          updates.push({ mod, installed, latest: compatibleVersion, compatibleVersion: compatibleInstallTarget, publishedAt, needsUpdate });
        }

        const toUpdate = updates.filter((u) => u.needsUpdate);

        if (toUpdate.length === 0) {
          console.log(`\n✅ All modules are up to date!`);
          return;
        }

        console.log(`\n${toUpdate.length} module(s) can be updated.`);
        if (allowScripts) {
          console.log("  ! --allow-scripts is set: install/postinstall scripts WILL run.");
        }

        if (!skipConfirm) {
          const confirmed = await promptConfirm(`Update ${toUpdate.length} module(s) now?`);
          if (!confirmed) {
            console.log("Cancelled.");
            return;
          }
        }

        console.log("");
        let updated = 0;
        const refused: string[] = [];
        for (const { mod, compatibleVersion } of toUpdate) {
          console.log(`  📦 Updating ${compatibleVersion}...`);
          try {
            npmInstallToKnowhow(compatibleVersion, knowhowDir, { allowScripts });
            console.log(`  ✅ Updated ${mod}`);
            updated++;
          } catch (e: any) {
            // sf4: capability growth / npm ci failure: keep going with the others, exit non-zero at the end
            console.error(`  ✗ ${mod}: ${e?.message ?? e}`);
            refused.push(mod);
          }
        }
        if (refused.length) {
          console.error(`\n${refused.length} module(s) need attention: ${refused.join(", ")}`);
          process.exit(1);
        }
        console.log(`\n🎉 Update complete! ${updated} module(s) updated.`);
      } catch (error: any) {
        console.error("Error during modules update:", error.message ?? error);
        process.exit(1);
      }
    });
}
