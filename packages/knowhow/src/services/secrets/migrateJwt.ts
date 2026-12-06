import fs from "fs";
import path from "path";
import { jwtRefForRemoteName, jwtSecretName, parseVaultRef, getJwtVault, GRAFANA_SECRET_REF, KNOWHOW_SECRET_GROUP } from "../../auth/jwtVault";
import { sanitizeJwt } from "../../auth/jwtStore";
import { ensureLoginGroup } from "./sessionUnlock";
import { DEFAULT_REMOTE_NAME } from "../../remotes";

/**
 * `knowhow secrets migrate-jwt`: the ONE place that still reads `.knowhow/.jwt*` and `.knowhow/grafana.secret`.
 * Imports them into the vault (group `knowhow`), rewrites knowhow.json to vault:// refs, then deletes the files.
 * Never prints a value. Dry run unless apply is set. Idempotent.
 */
const JWT_FILE_RE = /^\.jwt(\.(.+))?$/;

export interface MigrateJwtOptions {
  /** The `.knowhow` directory (contains knowhow.json). */
  knowhowDir: string;
  apply?: boolean;
  /** Replace a vault entry that already holds a different value (default: keep the vault value, keep the file). */
  overwrite?: boolean;
}

export interface JwtMove {
  file: string;
  remote: string;
  ref: string;
  /** imported | unchanged (vault already has the same value) | conflict | empty */
  status: "import" | "unchanged" | "conflict" | "empty";
  deleted?: boolean;
}

export interface MigrateJwtResult {
  applied: boolean;
  moves: JwtMove[];
  grafana?: { ref: string; status: JwtMove["status"] };
  configChanges: string[];
  lines: string[];
}

/** `.jwt` → origin, `.jwt.<x>` → x (dev, local, prod, host-port, ...). */
export function remoteNameForJwtFile(fileName: string): string | undefined {
  const m = JWT_FILE_RE.exec(fileName);
  if (!m) return undefined;
  return m[2] || DEFAULT_REMOTE_NAME;
}

function listJwtFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => JWT_FILE_RE.test(n) && !n.endsWith(".tmp"))
      .sort();
  } catch {
    return [];
  }
}

function writeJsonAtomic(file: string, data: unknown) {
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, file);
}

export async function migrateJwt(opts: MigrateJwtOptions): Promise<MigrateJwtResult> {
  const dir = path.resolve(opts.knowhowDir);
  const configPath = path.join(dir, "knowhow.json");
  const lines: string[] = [];
  const configChanges: string[] = [];
  let config: any = {};
  if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, "utf8"));

  // 1. file -> remote name (configured jwtPath wins over the file-name convention)
  const fileToRemote = new Map<string, string>();
  for (const [name, remote] of Object.entries<any>(config.remotes ?? {})) {
    if (remote?.jwtPath) fileToRemote.set(path.basename(String(remote.jwtPath)), name);
  }
  const files = listJwtFiles(dir);
  const vault = getJwtVault();
  const existing = vault.hasGroup(KNOWHOW_SECRET_GROUP) ? await vault.readGroup(KNOWHOW_SECRET_GROUP) : {};

  const moves: JwtMove[] = [];
  const entries: Record<string, string> = {};
  const values = new Map<string, string>();
  for (const file of files) {
    const remote = fileToRemote.get(file) ?? remoteNameForJwtFile(file)!;
    const secretName = jwtSecretName(remote);
    const ref = jwtRefForRemoteName(remote);
    const value = sanitizeJwt(fs.readFileSync(path.join(dir, file), "utf8"));
    let status: JwtMove["status"];
    if (!value) status = "empty";
    else if (existing[secretName] === value) status = "unchanged";
    else if (existing[secretName] && !opts.overwrite) status = "conflict";
    else status = "import";
    // Two files for one remote (e.g. .jwt and .jwt.prod are both "origin"-like): the first wins, rest conflict.
    if (status === "import" && entries[secretName] !== undefined && entries[secretName] !== value) status = "conflict";
    if (status === "import") entries[secretName] = value;
    moves.push({ file: path.join(path.basename(dir), file), remote, ref, status });
    values.set(file, value);
  }

  // 2. grafana.secret
  let grafana: MigrateJwtResult["grafana"];
  const grafanaFile = path.join(dir, "grafana.secret");
  let grafanaValue = "";
  if (fs.existsSync(grafanaFile)) {
    grafanaValue = fs.readFileSync(grafanaFile, "utf8").trim();
    let status: JwtMove["status"];
    if (!grafanaValue) status = "empty";
    else if (existing.GRAFANA_SECRET === grafanaValue) status = "unchanged";
    else if (existing.GRAFANA_SECRET && !opts.overwrite) status = "conflict";
    else status = "import";
    if (status === "import") entries.GRAFANA_SECRET = grafanaValue;
    grafana = { ref: GRAFANA_SECRET_REF, status };
  }

  // 3. config rewrite (plan)
  const nextConfig = JSON.parse(JSON.stringify(config));
  const blocked = new Set(moves.filter((m) => m.status === "conflict").map((m) => path.basename(m.file)));
  for (const [name, remote] of Object.entries<any>(nextConfig.remotes ?? {})) {
    const wantsRef = jwtRefForRemoteName(name);
    if (remote.jwtPath || remote.jwtRef !== wantsRef) {
      if (!remote.jwtPath || !blocked.has(path.basename(String(remote.jwtPath)))) {
        configChanges.push(`remotes.${name}: ${remote.jwtPath ? `jwtPath → ` : "set "}jwtRef ${wantsRef}`);
        delete remote.jwtPath;
        remote.jwtRef = wantsRef;
      }
    }
  }
  const rewriteFileRef = (owner: string, key: string, obj: any) => {
    const v = obj?.[key];
    if (typeof v !== "string" || parseVaultRef(v)) return;
    const base = path.basename(v);
    if (!JWT_FILE_RE.test(base)) return;
    const remote = fileToRemote.get(base) ?? remoteNameForJwtFile(base)!;
    const ref = jwtRefForRemoteName(remote);
    configChanges.push(`${owner}.${key}: ${v} → ${ref}`);
    obj[key] = ref;
  };
  for (const [i, mcp] of (nextConfig.mcps ?? []).entries()) {
    rewriteFileRef(`mcps[${mcp?.name ?? i}]`, "authorization_token_file", mcp);
  }
  for (const [i, mp] of (nextConfig.modelProviders ?? []).entries()) {
    rewriteFileRef(`modelProviders[${mp?.provider ?? i}]`, "jwtFile", mp);
  }
  if (grafana && grafana.status !== "conflict" && nextConfig.grafana?.secret !== GRAFANA_SECRET_REF) {
    configChanges.push(`grafana.secret → ${GRAFANA_SECRET_REF}`);
    nextConfig.grafana = { ...(nextConfig.grafana ?? {}), secret: GRAFANA_SECRET_REF };
  }

  // 4. report
  const verb = opts.apply ? "" : "would ";
  for (const m of moves) {
    lines.push(`  ${m.status === "conflict" ? "!" : "•"} ${m.file} → ${m.ref}  [${m.status}${m.status === "conflict" ? ": vault holds a different value, use --overwrite" : ""}]`);
  }
  if (grafana) lines.push(`  ${grafana.status === "conflict" ? "!" : "•"} ${path.join(path.basename(dir), "grafana.secret")} → ${grafana.ref}  [${grafana.status}]`);
  for (const c of configChanges) lines.push(`  ~ knowhow.json ${c}`);
  if (!moves.length && !grafana && !configChanges.length) lines.push("Nothing to migrate: no .jwt* / grafana.secret files and the config already uses vault refs.");

  const result: MigrateJwtResult = { applied: !!opts.apply, moves, grafana, configChanges, lines };
  if (!opts.apply) {
    if (moves.length || grafana || configChanges.length) lines.push("", "Dry run: nothing written. Re-run with --apply (values are never printed).");
    return result;
  }

  // 5. apply: vault first (a failure here changes nothing), then config, then delete the files.
  if (Object.keys(entries).length) {
    if (!vault.hasGroup(KNOWHOW_SECRET_GROUP)) await ensureLoginGroup({ interactive: true }); // keychain-backed when available
    await vault.setMany(KNOWHOW_SECRET_GROUP, entries);
  }
  if (configChanges.length) writeJsonAtomic(configPath, nextConfig);
  const removable = (status: JwtMove["status"]) => status === "import" || status === "unchanged" || status === "empty";
  for (const m of moves) {
    if (!removable(m.status)) continue;
    fs.rmSync(path.join(dir, path.basename(m.file)), { force: true });
    m.deleted = true;
  }
  if (grafana && removable(grafana.status)) fs.rmSync(grafanaFile, { force: true });
  const deleted = moves.filter((m) => m.deleted).length + (grafana && removable(grafana.status) ? 1 : 0);
  lines.push("", `Applied: ${Object.keys(entries).length} secret(s) written to the '${KNOWHOW_SECRET_GROUP}' vault group, ${deleted} file(s) deleted.`);
  if (moves.some((m) => m.status === "conflict") || grafana?.status === "conflict") {
    lines.push("Conflicts were left in place (files kept). Compare, then re-run with --overwrite to take the file's value.");
  }
  void verb;
  return result;
}
