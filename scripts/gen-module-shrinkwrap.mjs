#!/usr/bin/env node
/**
 * gen-module-shrinkwrap.mjs
 *
 * Generate `npm-shrinkwrap.json` for a first-party knowhow module package so the
 * published tarball pins its whole runtime dependency tree (npm always packs
 * npm-shrinkwrap.json, and `knowhow modules install` hashes it).
 *
 * Why not just `npm shrinkwrap` in place? The repo is an npm workspace
 * (`packages/*`), so that would emit the hoisted *workspace* tree (links, sibling
 * packages, devDependencies). Instead we resolve the package in isolation:
 *
 *   1. copy package.json into a temp dir, dropping devDependencies + peerDependencies
 *      (the host provides `@tyvm/knowhow`; dev tools are never installed for consumers)
 *   2. `npm install --package-lock-only --ignore-scripts` there (argv-only, with timeout)
 *   3. validate the result and write it to <pkgDir>/npm-shrinkwrap.json
 *
 * Usage (normally via the package's `prepack` script, cwd = the package dir):
 *   node ../../scripts/gen-module-shrinkwrap.mjs [pkgDir]
 *
 * A package with no runtime dependencies gets no shrinkwrap (any stale one is
 * removed). Any failure exits non-zero so a publish cannot silently ship without
 * the pin. Requires network access to the npm registry.
 */

import { spawnSync } from "child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

const NPM_TIMEOUT_MS = 5 * 60 * 1000;

function fail(msg) {
  console.error(`gen-module-shrinkwrap: ${msg}`);
  process.exit(1);
}

/** Throws on any entry that would only resolve inside this monorepo. */
export function validateShrinkwrap(lock, pkgName = "package") {
  if (!lock || typeof lock !== "object") throw new Error("not an object");
  if (!(lock.lockfileVersion >= 2)) {
    throw new Error(`lockfileVersion ${lock.lockfileVersion} < 2`);
  }
  for (const [p, entry] of Object.entries(lock.packages || {})) {
    if (p === "") continue;
    if (!p.startsWith("node_modules/") && !p.includes("/node_modules/")) {
      throw new Error(`workspace-style path "${p}" in ${pkgName} lock`);
    }
    if (entry.link) throw new Error(`link entry "${p}" in ${pkgName} lock`);
    if (entry.dev) throw new Error(`dev-only entry "${p}" in ${pkgName} lock`);
    if (typeof entry.resolved === "string" && entry.resolved.startsWith("file:")) {
      throw new Error(`file: entry "${p}" in ${pkgName} lock`);
    }
  }
}

/** When run from `npm pack`/`publish`, npm exports its own flags (dry-run, global, ...) as npm_config_*; don't inherit them. */
function childEnv() {
  const env = { ...process.env };
  for (const k of [
    "npm_config_dry_run",
    "npm_config_global",
    "npm_config_workspace",
    "npm_config_workspaces",
    "npm_config_include_workspace_root",
    "npm_config_package_lock_only",
    "npm_config_prefix",
    "npm_config_local_prefix",
  ]) {
    delete env[k];
  }
  return env;
}

export function generateShrinkwrap(pkgDir) {
  const pkgPath = join(pkgDir, "package.json");
  if (!existsSync(pkgPath)) throw new Error(`no package.json in ${pkgDir}`);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const out = join(pkgDir, "npm-shrinkwrap.json");

  const hasRuntimeDeps =
    Object.keys(pkg.dependencies || {}).length +
      Object.keys(pkg.optionalDependencies || {}).length >
    0;
  if (!hasRuntimeDeps) {
    if (existsSync(out)) rmSync(out);
    return { status: "skipped", reason: "no runtime dependencies" };
  }

  const tmp = mkdtempSync(join(tmpdir(), "kh-shrinkwrap-"));
  try {
    const isolated = {
      name: pkg.name,
      version: pkg.version,
      dependencies: pkg.dependencies || {},
      ...(pkg.optionalDependencies ? { optionalDependencies: pkg.optionalDependencies } : {}),
      ...(pkg.engines ? { engines: pkg.engines } : {}),
    };
    writeFileSync(join(tmp, "package.json"), JSON.stringify(isolated, null, 2));
    const res = spawnSync(
      "npm",
      [
        "install",
        "--package-lock-only",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--workspaces=false",
        "--dry-run=false",
      ],
      { cwd: tmp, encoding: "utf8", timeout: NPM_TIMEOUT_MS, env: childEnv() },
    );
    if (res.error) throw new Error(`npm failed to run: ${res.error.message}`);
    if (res.status !== 0) {
      throw new Error(
        `npm install --package-lock-only exited ${res.status}:\n${(res.stderr || "").trim().split("\n").slice(-15).join("\n")}`,
      );
    }
    const lock = JSON.parse(readFileSync(join(tmp, "package-lock.json"), "utf8"));
    validateShrinkwrap(lock, pkg.name);
    writeFileSync(out, JSON.stringify(lock, null, 2) + "\n");
    return { status: "written", packages: Object.keys(lock.packages || {}).length - 1 };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const pkgDir = resolve(process.argv[2] || process.cwd());
  try {
    const r = generateShrinkwrap(pkgDir);
    console.log(
      r.status === "written"
        ? `gen-module-shrinkwrap: wrote npm-shrinkwrap.json (${r.packages} packages) in ${pkgDir}`
        : `gen-module-shrinkwrap: skipped ${pkgDir} (${r.reason})`,
    );
  } catch (e) {
    fail(`${pkgDir}: ${e.message}`);
  }
}
