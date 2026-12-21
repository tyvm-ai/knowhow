// Shared helpers for the computer-core / computer-host native artifact manifest
// (see scripts/check-computer-native.mjs and scripts/build-computer-native.sh).
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"];
export const MANIFEST_NAME = "native-manifest.json";

const NAPI_SUFFIX = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-x64": "linux-x64-gnu",
  "linux-arm64": "linux-arm64-gnu",
  "win32-x64": "win32-x64-msvc",
};

export const PACKAGES = {
  core: {
    dir: join(ROOT, "packages", "knowhow-computer-core"),
    name: "@tyvm/knowhow-computer-core",
    // Files / directories (relative to the package) the native build depends on.
    inputs: ["src", "Cargo.toml", "Cargo.lock", "build.rs"],
    artifact: (t) => `knowhow-computer-core.${NAPI_SUFFIX[t]}.node`,
  },
  host: {
    dir: join(ROOT, "packages", "knowhow-computer-host"),
    name: "@tyvm/knowhow-computer-host",
    // The host has no path dependency on core (verified: Cargo.toml has none).
    inputs: ["src", "Cargo.toml", "Cargo.lock", "build.rs", "assets"],
    artifact: (t) =>
      `bin/${t}/knowhow-computer-host${t.startsWith("win32") ? ".exe" : ""}`,
    // Additional per-target files recorded + verified together with the main artifact.
    // Linux: the GTK3 GUI/tray helper process (kept separate so the host itself has no libgtk dependency).
    extraArtifacts: (t) => (t.startsWith("linux") ? [`bin/${t}/knowhow-computer-gui`] : []),
  },
};

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function listFiles(abs, out) {
  const st = statSync(abs);
  if (st.isDirectory()) {
    for (const e of readdirSync(abs).sort()) {
      if (e === "target" || e === "node_modules" || e === ".DS_Store") continue;
      listFiles(join(abs, e), out);
    }
  } else if (st.isFile()) {
    out.push(abs);
  }
}

/**
 * sha256 over the sorted (path, content) of every build input. CRLF is
 * normalised to LF for text files so a Windows checkout hashes the same.
 * Returns { hash, files } where files is the sorted relative path list.
 */
export function sourceHash(pkgKey) {
  const p = PACKAGES[pkgKey];
  const abs = [];
  for (const rel of p.inputs) {
    const full = join(p.dir, rel);
    // A git-ignored input (core's Cargo.lock) differs per checkout/CI run: not part of the hash.
    if (existsSync(full) && !gitIgnored(full)) listFiles(full, abs);
  }
  const files = abs
    .map((f) => ({ f, rel: relative(p.dir, f).split("\\").join("/") }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = createHash("sha256");
  for (const { f, rel } of files) {
    let buf = readFileSync(f);
    if (!buf.includes(0)) buf = Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
    h.update(rel).update("\0").update(buf).update("\0");
  }
  return { hash: h.digest("hex"), files: files.map((x) => x.rel) };
}

function gitIgnored(path) {
  try {
    execSync(`git check-ignore -q "${path}"`, { cwd: ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function cargoVersion(pkgKey) {
  const toml = readFileSync(join(PACKAGES[pkgKey].dir, "Cargo.toml"), "utf8");
  const section = toml.split(/^\[/m).find((s) => s.startsWith("package]"));
  const m = section && /^version\s*=\s*"([^"]+)"/m.exec(section);
  return m ? m[1] : null;
}

export function packageVersion(pkgKey) {
  return JSON.parse(readFileSync(join(PACKAGES[pkgKey].dir, "package.json"), "utf8")).version;
}

export function manifestPath(pkgKey) {
  return join(PACKAGES[pkgKey].dir, MANIFEST_NAME);
}

export function readManifest(pkgKey) {
  try {
    return JSON.parse(readFileSync(manifestPath(pkgKey), "utf8"));
  } catch {
    return null;
  }
}

function git(args) {
  try {
    return execSync(`git ${args}`, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function extrasMatch(p, t, entry) {
  for (const x of p.extraArtifacts ? p.extraArtifacts(t) : []) {
    const f = join(p.dir, x);
    const rec = (entry.extra || []).find((e) => e.artifact === x);
    if (!existsSync(f) || !rec || rec.sha256 !== sha256File(f)) return false;
  }
  return true;
}

/**
 * True when the recorded artifact(s) for `target` exist, match their recorded sha256,
 * were built from the current sources and the manifest/Cargo versions match package.json.
 * Such a target does not need rebuilding (used by build-computer-native.sh to skip it).
 */
export function isTargetFresh(pkgKey, target) {
  const p = PACKAGES[pkgKey];
  const manifest = readManifest(pkgKey);
  const pv = packageVersion(pkgKey);
  if (!manifest || manifest.version !== pv || cargoVersion(pkgKey) !== pv) return false;
  const entry = manifest.targets?.[target];
  if (!entry) return false;
  const full = join(p.dir, p.artifact(target));
  if (!existsSync(full) || entry.sha256 !== sha256File(full)) return false;
  if (entry.sourceHash !== sourceHash(pkgKey).hash) return false;
  return extrasMatch(p, target, entry);
}

/**
 * The build-relevant identity of a manifest: everything except per-build noise
 * (builtAt, gitHead, gitDirty and the binary sha256s, which are not reproducible
 * on every toolchain, e.g. MSVC embeds timestamps). Two manifests with equal
 * fingerprints describe artifacts built from the same sources for the same version.
 */
export function manifestFingerprint(manifest) {
  if (!manifest) return null;
  const targets = {};
  for (const t of Object.keys(manifest.targets || {}).sort()) {
    const e = manifest.targets[t] || {};
    targets[t] = { artifact: e.artifact, sourceHash: e.sourceHash, extra: (e.extra || []).map((x) => x.artifact).sort() };
  }
  return JSON.stringify({ package: manifest.package, version: manifest.version, cargoVersion: manifest.cargoVersion, inputs: manifest.inputs, targets });
}

/** Record (or refresh) manifest entries for the given targets. */
export function writeManifestEntries(pkgKey, targets) {
  const p = PACKAGES[pkgKey];
  const prev = readManifest(pkgKey) || {};
  const { hash } = sourceHash(pkgKey);
  const dirty = (git(`status --porcelain -- packages/${p.dir.split("/").pop()}`) || "") !== "";
  const manifest = {
    package: p.name,
    version: packageVersion(pkgKey),
    cargoVersion: cargoVersion(pkgKey),
    inputs: p.inputs,
    targets: { ...(prev.targets || {}) },
  };
  for (const t of targets) {
    const rel = p.artifact(t);
    const full = join(p.dir, rel);
    if (!existsSync(full)) throw new Error(`cannot record ${pkgKey}/${t}: ${rel} does not exist`);
    const sha = sha256File(full);
    const old = prev.targets?.[t];
    // Byte-identical artifact from the same sources: keep the existing entry (and its
    // builtAt/gitHead) so a no-op rebuild doesn't churn the manifest.
    if (old && old.sha256 === sha && old.sourceHash === hash && extrasMatch(p, t, old)) {
      manifest.targets[t] = old;
      continue;
    }
    manifest.targets[t] = {
      artifact: rel,
      sha256: sha,
      sourceHash: hash,
      builtAt: new Date().toISOString(),
      gitHead: git("rev-parse HEAD"),
      gitDirty: dirty,
    };
    const extras = (p.extraArtifacts ? p.extraArtifacts(t) : []).map((x) => {
      const f = join(p.dir, x);
      if (!existsSync(f)) throw new Error(`cannot record ${pkgKey}/${t}: ${x} does not exist`);
      return { artifact: x, sha256: sha256File(f) };
    });
    if (extras.length) manifest.targets[t].extra = extras;
  }
  writeFileSync(manifestPath(pkgKey), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

/** Merge target entries from another manifest file (e.g. one built by CI) into ours. */
export function mergeManifest(pkgKey, fragmentPath) {
  const frag = JSON.parse(readFileSync(fragmentPath, "utf8"));
  const cur = readManifest(pkgKey) || {
    package: PACKAGES[pkgKey].name,
    version: frag.version,
    cargoVersion: frag.cargoVersion,
    inputs: PACKAGES[pkgKey].inputs,
    targets: {},
  };
  cur.version = frag.version;
  cur.cargoVersion = frag.cargoVersion;
  cur.targets = { ...cur.targets, ...frag.targets };
  writeFileSync(manifestPath(pkgKey), JSON.stringify(cur, null, 2) + "\n");
}
