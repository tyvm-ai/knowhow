import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

/**
 * `knowhow worker --sandbox`: what the Docker container gets from the host's ~/.knowhow.
 *
 * Only an allow-list of NON-secret config is mounted, READ-ONLY. Identity keys, keystores, the vault, run state,
 * chats, processes, computer-use data and the HOST's node_modules (macOS native addons) never go in; the container
 * installs its own modules into a persistent named volume instead.
 */

export const CONTAINER_KNOWHOW_DIR = "/root/.knowhow";
export const CONTAINER_MODULES_DIR = `${CONTAINER_KNOWHOW_DIR}/node_modules`;

/** Entries of ~/.knowhow mounted read-only (each only if present on the host). */
export const SAFE_KNOWHOW_ENTRIES = [
  "knowhow.json",
  "package.json",
  // npm ci needs the lockfile; it holds only package names/versions/integrity hashes
  "package-lock.json",
  "modules.lock.json",
  "prompts",
  "skills",
  "language.json",
] as const;

/** Never mounted, whatever the user configures. */
export const FORBIDDEN_KNOWHOW_ENTRIES = [
  "keys",
  "keystores",
  "secrets",
  "run",
  "chats",
  "processes",
  "computer-use",
  "node_modules",
] as const;

/** Env var names a worker.secrets entry may never use. */
export const RESERVED_SECRET_ENV_NAMES = ["KNOWHOW_VAULT_PASSPHRASE", "KNOWHOW_JWT", "KNOWHOW_API_URL"];

/** `-v` specs (host:container:ro) for the allow-listed entries that exist. */
export function buildKnowhowMounts(
  knowhowDir: string,
  exists: (p: string) => boolean = fs.existsSync
) {
  return SAFE_KNOWHOW_ENTRIES.filter((e) => exists(path.join(knowhowDir, e))).map(
    (e) => `${path.join(knowhowDir, e)}:${CONTAINER_KNOWHOW_DIR}/${e}:ro`
  );
}

/**
 * True when a user `worker.volumes` spec would put secret/executable parts of ~/.knowhow into the container:
 * the knowhow dir itself, anything inside it that is not on the allow-list, or anything targeting /root/.knowhow.
 * (Old versions persisted `~/.knowhow:/root/.knowhow` into knowhow.json; those are dropped at run time.)
 */
export function isForbiddenVolume(spec: string, knowhowDir: string, home: string) {
  const parts = String(spec).split(":");
  if (parts.length < 2) return false;
  const expand = (p: string) => (p === "~" || p.startsWith("~/") ? home + p.slice(1) : p);
  const host = path.resolve(expand(parts[0]));
  const container = path.posix.normalize(parts[1]);
  const kd = path.resolve(knowhowDir);
  if (container === CONTAINER_KNOWHOW_DIR || container.startsWith(CONTAINER_KNOWHOW_DIR + "/")) return true;
  if (host === kd) return true;
  if (host.startsWith(kd + path.sep)) {
    const top = host.slice(kd.length + 1).split(path.sep)[0];
    return !(SAFE_KNOWHOW_ENTRIES as readonly string[]).includes(top);
  }
  return false;
}

/** Host dirs that CONTAIN ~/.knowhow (e.g. ~ or /): not removed, but the caller should warn. */
export function volumeExposesKnowhowDir(spec: string, knowhowDir: string, home: string) {
  const parts = String(spec).split(":");
  if (parts.length < 2 || isForbiddenVolume(spec, knowhowDir, home)) return false;
  const host = path.resolve(parts[0] === "~" || parts[0].startsWith("~/") ? home + parts[0].slice(1) : parts[0]);
  const kd = path.resolve(knowhowDir);
  return kd === host || kd.startsWith(host.endsWith(path.sep) ? host : host + path.sep);
}


// ---------------------------------------------------------------------------
// Module cache (persistent named volume)
// ---------------------------------------------------------------------------

export const MODULES_STAMP_FILE = ".kh-install-stamp";
export const MODULES_VOLUME_LABEL = "knowhow.modules-cache=1";

function readIfPresent(file: string) {
  try {
    return fs.readFileSync(file);
  } catch {
    return Buffer.alloc(0);
  }
}

/**
 * Cache key for the container's installed modules: everything that changes what `npm ci` would produce.
 * package.json + package-lock.json + modules.lock.json + image id (carries node version / OS) + arch.
 */
export function computeModulesCacheKey(
  knowhowDir: string,
  env: { imageId: string; arch: string; nodeVersion?: string }
) {
  const h = crypto.createHash("sha256");
  const part = (label: string, data: Buffer | string) => {
    h.update(label + "\0");
    h.update(data);
    h.update("\0");
  };
  for (const f of ["package.json", "package-lock.json", "modules.lock.json"]) {
    part(f, readIfPresent(path.join(knowhowDir, f)));
  }
  part("image", env.imageId);
  part("arch", env.arch);
  part("node", env.nodeVersion ?? "");
  return h.digest("hex");
}

/** Named volume for a cache key (12 hex chars is plenty; the full key is also stamped inside the volume). */
export function modulesVolumeName(cacheKey: string) {
  return `knowhow-modules-${cacheKey.slice(0, 12)}`;
}

/** True when the host has modules to install (a package.json with at least one dependency). */
export function hasModulesToInstall(knowhowDir: string) {
  try {
    const pkg = JSON.parse(readIfPresent(path.join(knowhowDir, "package.json")).toString("utf8") || "{}");
    return Object.keys(pkg.dependencies ?? {}).length > 0;
  } catch {
    return false;
  }
}

/**
 * Container entrypoint (run with `sh -c <script> sh <cacheKey> <cmd...>`).
 * Skips the install when the volume's stamp equals the cache key; otherwise installs from the mounted
 * package.json + package-lock.json (`npm ci`, falling back to `npm install` when no lock is mounted), runs `npm ci`
 * for each module's own shipped lockfile (same as `knowhow modules install`), then stamps the volume.
 * Prints `[sandbox] modules: cache hit|installing|installed in Ns` so callers can see what happened.
 */
export const CONTAINER_ENTRYPOINT = `set -e
KEY="$1"; shift
D=${CONTAINER_KNOWHOW_DIR}
M=$D/node_modules
STAMP=$M/${MODULES_STAMP_FILE}
if [ -f "$D/package.json" ] && [ -n "$KH_INSTALL_MODULES" ]; then
  if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$KEY" ]; then
    echo "[sandbox] modules: cache hit"
  else
    echo "[sandbox] modules: installing"
    S=$(date +%s)
    # install into a scratch copy so the (read-only) mounted config is never written
    W=/tmp/kh-modules-install; rm -rf "$W"; mkdir -p "$W"
    cp "$D/package.json" "$W/"
    [ -f "$D/package-lock.json" ] && cp "$D/package-lock.json" "$W/"
    ( cd "$W"
      FLAGS="--omit=peer --foreground-scripts --ignore-scripts=false --no-audit --no-fund"
      if [ -f package-lock.json ]; then npm ci $FLAGS; else npm install $FLAGS; fi )
    find "$M" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    mv "$W/node_modules"/* "$W/node_modules"/.[!.]* "$M"/ 2>/dev/null || true
    cp "$W/package-lock.json" "$M/.package-lock.generated.json" 2>/dev/null || true
    for P in "$M"/*/ "$M"/@*/*/; do
      [ -f "$P/package-lock.json" ] || [ -f "$P/npm-shrinkwrap.json" ] || continue
      ( cd "$P" && npm ci --omit=dev --omit=peer --foreground-scripts --ignore-scripts=false --no-audit --no-fund )
    done
    rm -rf "$W"
    printf %s "$KEY" > "$STAMP"
    echo "[sandbox] modules: installed in $(( $(date +%s) - S ))s"
  fi
fi
echo "[sandbox] starting worker"
exec "$@"
`;


// ---------------------------------------------------------------------------
// worker.secrets
// ---------------------------------------------------------------------------

/** A `worker.secrets` entry (vault://, secret:// or env:// ref): `"vault://group/NAME"` or `{ ref: "vault://group/NAME", env: "MY_VAR" }`. */
export type WorkerSecretSpec = string | { ref: string; env?: string };

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Env var a ref maps to when none is given: the last path segment (`vault://g/OPENAI_API_KEY` -> OPENAI_API_KEY). */
export function defaultSecretEnvName(ref: string) {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(.+)$/.exec(ref.trim());
  const last = (m ? m[1] : ref).split("/").filter(Boolean).pop() ?? "";
  return last;
}

/** Normalise + validate worker.secrets into `{ ref, env }` pairs. Throws (names only, never values) on bad entries. */
export function normalizeWorkerSecrets(specs: WorkerSecretSpec[] | undefined) {
  const out: { ref: string; env: string }[] = [];
  const seen = new Set<string>();
  for (const spec of specs ?? []) {
    const ref = typeof spec === "string" ? spec : spec?.ref;
    if (typeof ref !== "string" || !/^(vault|secret|env):\/\//i.test(ref.trim())) {
      throw new Error(`worker.secrets entries must be vault://, secret:// or env:// references (got ${JSON.stringify(String(ref).slice(0, 40))})`);
    }
    const env = (typeof spec === "string" ? undefined : spec.env) ?? defaultSecretEnvName(ref);
    if (!ENV_NAME_RE.test(env)) {
      throw new Error(`worker.secrets: ${ref} maps to invalid env var name ${JSON.stringify(env)}; use { "ref": "${ref}", "env": "NAME" }`);
    }
    if (RESERVED_SECRET_ENV_NAMES.includes(env.toUpperCase())) {
      throw new Error(`worker.secrets: env var ${env} is reserved and cannot be set from the vault`);
    }
    if (seen.has(env)) throw new Error(`worker.secrets: env var ${env} is mapped twice`);
    seen.add(env);
    out.push({ ref: ref.trim(), env });
  }
  return out;
}

/**
 * Resolve worker.secrets on the HOST (its vault, keychain-unlocked). Returns env name -> value.
 * `resolver` is `services().Secrets.resolve`-shaped; values are never logged, only names.
 */
export async function resolveWorkerSecrets(
  specs: WorkerSecretSpec[] | undefined,
  resolver: (ref: string, opts?: { reason?: string }) => Promise<string>,
  log: (line: string) => void = console.log
) {
  const entries = normalizeWorkerSecrets(specs);
  const env: Record<string, string> = {};
  for (const { ref, env: name } of entries) {
    env[name] = await resolver(ref, { reason: `worker sandbox secret ${name}` });
    log(`🔐 sandbox secret: ${ref} -> ${name}`);
  }
  return env;
}

// ---------------------------------------------------------------------------
// docker run args
// ---------------------------------------------------------------------------

export interface SandboxRunArgsInput {
  containerName: string;
  imageName: string;
  /** Extra `-v` specs: workspace + validated worker.volumes (already host-path checked). */
  volumeSpecs: string[];
  knowhowMounts: string[];
  modulesVolume?: string;
  cacheKey: string;
  installModules: boolean;
  /** Plain env (JWT, API url, ...): `NAME=value`, passed with -e. */
  env: string[];
  /** Secret env names only: passed as `-e NAME` and the value goes in the child's environment, never argv. */
  secretNames: string[];
  envFileArgs?: string[];
  command?: string[];
}

/**
 * Hardened `docker run` argv. Secrets are passed by NAME (`-e NAME`); the caller supplies the values through the
 * docker CLI process environment so they appear in neither argv nor `ps` output.
 */
export function buildSandboxRunArgs(i: SandboxRunArgsInput) {
  return [
    "run",
    "-d",
    "--name", i.containerName,
    "--network", "host",
    "--security-opt", "no-new-privileges",
    "--cap-drop", "ALL",
    "--cap-add", "CHOWN",
    "--cap-add", "DAC_OVERRIDE",
    "--cap-add", "FOWNER",
    "--cap-add", "SETUID",
    "--cap-add", "SETGID",
    "--cap-add", "NET_BIND_SERVICE",
    ...i.volumeSpecs.flatMap((v) => ["-v", v]),
    ...i.knowhowMounts.flatMap((v) => ["-v", v]),
    ...(i.modulesVolume ? ["-v", `${i.modulesVolume}:${CONTAINER_MODULES_DIR}`] : []),
    ...i.env.flatMap((e) => ["-e", e]),
    ...(i.installModules ? ["-e", "KH_INSTALL_MODULES=1"] : []),
    ...i.secretNames.flatMap((n) => ["-e", n]),
    ...(i.envFileArgs ?? []),
    "-w", "/workspace",
    "--entrypoint", "sh",
    i.imageName,
    "-c", CONTAINER_ENTRYPOINT, "sh", i.cacheKey,
    ...(i.command?.length ? i.command : ["knowhow", "worker"]),
  ];
}
