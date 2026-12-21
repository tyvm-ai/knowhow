#!/usr/bin/env node
/**
 * check-computer-native.mjs — stale-artifact guard for computer-core / computer-host.
 *
 *   node scripts/check-computer-native.mjs core|host|all     verify (exit 1 on problems)
 *   node scripts/check-computer-native.mjs record core|host <target...>
 *   node scripts/check-computer-native.mjs merge core|host <other-manifest.json>   (CI artifacts)
 *   node scripts/check-computer-native.mjs fresh <target>    exit 0 if core AND host artifacts for
 *                                                             <target> are recorded + built from current sources
 *                                                             (used by build-computer-native.sh)
 *
 * Wired as `prepublishOnly` in both packages. Verifies that every shipped platform
 * artifact exists, that its sha256 + source hash match native-manifest.json (written
 * by scripts/build-computer-native.sh), and that package.json == Cargo.toml version.
 * Escape hatch: KNOWHOW_SKIP_NATIVE_CHECK=1.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  PACKAGES,
  TARGETS,
  MANIFEST_NAME,
  cargoVersion,
  packageVersion,
  readManifest,
  sha256File,
  sourceHash,
  writeManifestEntries,
  mergeManifest,
  isTargetFresh,
} from "./lib/computer-native.mjs";

const red = (s) => `\x1b[31m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;

function check(pkgKey) {
  const p = PACKAGES[pkgKey];
  const problems = [];
  const rebuild = new Set();

  const pv = packageVersion(pkgKey);
  const cv = cargoVersion(pkgKey);
  if (pv !== cv) {
    problems.push(
      `version mismatch: package.json is ${pv} but Cargo.toml is ${cv}. ` +
        `Set Cargo.toml version = "${pv}" (and refresh Cargo.lock: cargo update -p ${p.name.split("/")[1]} --offline), then rebuild.`
    );
    TARGETS.forEach((t) => rebuild.add(t)); // version is compiled in (host --version, napi metadata)
  }

  const manifest = readManifest(pkgKey);
  if (!manifest) {
    problems.push(`${MANIFEST_NAME} is missing: artifacts were never built with scripts/build-computer-native.sh.`);
    TARGETS.forEach((t) => rebuild.add(t));
  } else if (manifest.version !== pv) {
    problems.push(`${MANIFEST_NAME} was written for version ${manifest.version}, package.json is ${pv}.`);
    TARGETS.forEach((t) => rebuild.add(t));
  }

  const { hash } = sourceHash(pkgKey);
  for (const t of TARGETS) {
    const rel = p.artifact(t);
    const full = join(p.dir, rel);
    if (!existsSync(full)) {
      problems.push(`[${t}] artifact missing: ${rel}`);
      rebuild.add(t);
      continue;
    }
    const entry = manifest?.targets?.[t];
    if (!entry) {
      problems.push(`[${t}] ${rel} exists but is not recorded in ${MANIFEST_NAME}`);
      rebuild.add(t);
      continue;
    }
    if (entry.sha256 !== sha256File(full)) {
      problems.push(`[${t}] ${rel} does not match the recorded sha256 (replaced/modified after the build)`);
      rebuild.add(t);
    }
    for (const x of p.extraArtifacts ? p.extraArtifacts(t) : []) {
      const xf = join(p.dir, x);
      const rec = (entry.extra || []).find((e) => e.artifact === x);
      if (!existsSync(xf)) {
        problems.push(`[${t}] artifact missing: ${x}`);
        rebuild.add(t);
      } else if (!rec) {
        problems.push(`[${t}] ${x} exists but is not recorded in ${MANIFEST_NAME}`);
        rebuild.add(t);
      } else if (rec.sha256 !== sha256File(xf)) {
        problems.push(`[${t}] ${x} does not match the recorded sha256 (replaced/modified after the build)`);
        rebuild.add(t);
      }
    }
    if (entry.sourceHash !== hash) {
      problems.push(`[${t}] ${rel} is STALE: sources changed since it was built (built ${entry.builtAt}, git ${String(entry.gitHead).slice(0, 8)}${entry.gitDirty ? "+dirty" : ""})`);
      rebuild.add(t);
    }
  }
  return { problems, rebuild: TARGETS.filter((t) => rebuild.has(t)) };
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  if (cmd === "fresh") {
    const [target] = rest;
    if (!TARGETS.includes(target)) {
      console.error(`usage: check-computer-native.mjs fresh <${TARGETS.join("|")}>`);
      process.exit(2);
    }
    const stale = Object.keys(PACKAGES).filter((k) => !isTargetFresh(k, target));
    process.exit(stale.length ? 1 : 0);
  }

  if (cmd === "record") {
    const [pkgKey, ...targets] = rest;
    if (!PACKAGES[pkgKey] || !targets.length) {
      console.error("usage: check-computer-native.mjs record <core|host> <target...>");
      process.exit(2);
    }
    writeManifestEntries(pkgKey, targets);
    console.log(`recorded ${pkgKey}: ${targets.join(", ")} -> ${MANIFEST_NAME}`);
    return;
  }

  if (cmd === "merge") {
    const [pkgKey, file] = rest;
    if (!PACKAGES[pkgKey] || !file) {
      console.error("usage: check-computer-native.mjs merge <core|host> <manifest.json>");
      process.exit(2);
    }
    mergeManifest(pkgKey, file);
    console.log(`merged ${file} into ${pkgKey} manifest`);
    return;
  }

  const which = cmd || "all";
  const keys = which === "all" ? ["core", "host"] : [which];
  if (keys.some((k) => !PACKAGES[k])) {
    console.error("usage: check-computer-native.mjs [core|host|all]");
    process.exit(2);
  }

  if (process.env.KNOWHOW_SKIP_NATIVE_CHECK === "1") {
    console.warn(red(bold("!!! KNOWHOW_SKIP_NATIVE_CHECK=1: SKIPPING the native artifact check. You may publish stale or missing binaries. !!!")));
    return;
  }

  let failed = false;
  for (const k of keys) {
    const { problems, rebuild } = check(k);
    if (!problems.length) {
      console.log(green(`✓ ${PACKAGES[k].name}: all ${TARGETS.length} native artifacts present and up to date`));
      continue;
    }
    failed = true;
    console.error(red(bold(`✗ ${PACKAGES[k].name}: native artifacts are not publishable`)));
    problems.forEach((m) => console.error(`  - ${m}`));
    if (rebuild.length) {
      console.error(`  Rebuild with:  scripts/build-computer-native.sh ${rebuild.join(" ")}`);
      console.error(`  (or fetch CI builds: scripts/fetch-computer-native-artifacts.sh <run-id>)`);
    }
  }
  if (failed) {
    console.error(red("\nAborting. Override (not recommended): KNOWHOW_SKIP_NATIVE_CHECK=1 npm publish"));
    process.exit(1);
  }
}

main();
