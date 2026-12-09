import fs from "fs";
import path from "path";
import {
  jwtRefForRemoteName,
  jwtSecretName,
  jwtScopedSecretName,
  jwtScopedRef,
  jwtHostOf,
  parseVaultRef,
  getJwtVault,
  GRAFANA_SECRET_REF,
  KNOWHOW_SECRET_GROUP,
} from "../../auth/jwtVault";
import { jwtOrgClaim, sanitizeJwt } from "../../auth/jwtStore";
import { ensureLoginGroup } from "./sessionUnlock";
import { DEFAULT_REMOTE_NAME, configuredOrgIdForApi, getJwtRef, getRemoteByName, hasCustomJwtRef } from "../../remotes";
import type { Config, KnowhowRemote } from "../../types";

/**
 * `knowhow secrets migrate-jwt`: the ONE place that still reads `.knowhow/.jwt*` and `.knowhow/grafana.secret`.
 * Imports them into the vault (group `knowhow`) under server+org scoped names (JWT_<HOST>_<ORG>), rewrites
 * knowhow.json (remotes, MCP / model-provider token refs) to them, then deletes the files. Legacy per-remote-name
 * vault entries (JWT_<REMOTE>) are copied to the scoped name when they hold this project's org.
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
  /** The legacy file (`.knowhow/.jwt*`), or the legacy vault ref (`vault://knowhow/JWT_<REMOTE>`) when fromVault. */
  file: string;
  remote: string;
  ref: string;
  /** imported | unchanged (vault already has the same value) | conflict | empty */
  status: "import" | "unchanged" | "conflict" | "empty";
  deleted?: boolean;
  /** Copied from a legacy vault entry (the legacy entry is kept, it is only read as an org-checked fallback). */
  fromVault?: boolean;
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

/** A remote this config can name: configured ones, legacy orgIds, and the built-in origin/dev. */
function resolveRemote(config: Config, name: string): KnowhowRemote | undefined {
  return getRemoteByName(config, name);
}

function knownRemotes(config: Config): KnowhowRemote[] {
  const out = new Map<string, KnowhowRemote>();
  for (const name of [...Object.keys(config.remotes ?? {}), DEFAULT_REMOTE_NAME, "dev"]) {
    const remote = resolveRemote(config, name);
    if (remote) out.set(remote.name, remote);
  }
  return [...out.values()];
}

function hostMatches(url: string | undefined, apiUrl: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).host.toLowerCase() === jwtHostOf(apiUrl);
  } catch {
    return false;
  }
}

export async function migrateJwt(opts: MigrateJwtOptions): Promise<MigrateJwtResult> {
  const dir = path.resolve(opts.knowhowDir);
  const configPath = path.join(dir, "knowhow.json");
  const lines: string[] = [];
  const configChanges: string[] = [];
  const warnings: string[] = [];
  let config: any = {};
  if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, "utf8"));

  // 1. file -> remote name (configured jwtPath wins over the file-name convention) -> (apiUrl, org) scoped entry.
  //    The org is the token's own claim (else the remote's configured org): the vault is global, so the entry
  //    must name the server AND org; `origin` in another project is usually another org.
  const fileToRemote = new Map<string, string>();
  for (const [name, remote] of Object.entries<any>(config.remotes ?? {})) {
    if (remote?.jwtPath) fileToRemote.set(path.basename(String(remote.jwtPath)), name);
  }
  const files = listJwtFiles(dir);
  const vault = getJwtVault();
  const existing = vault.hasGroup(KNOWHOW_SECRET_GROUP) ? await vault.readGroup(KNOWHOW_SECRET_GROUP) : {};

  const moves: JwtMove[] = [];
  const entries: Record<string, string> = {};
  /** remote name -> org learned from its token (used to fill a missing remote.orgId). */
  const learnedOrg = new Map<string, string>();
  /** file base name -> ref it was imported to (for rewriting `.jwt*` file references). */
  const fileRefs = new Map<string, string>();

  const plan = (secretName: string, value: string): JwtMove["status"] => {
    let status: JwtMove["status"];
    if (!value) status = "empty";
    else if (existing[secretName] === value) status = "unchanged";
    else if (existing[secretName] && !opts.overwrite) status = "conflict";
    else status = "import";
    // Two files for one server+org (e.g. .jwt and .jwt.prod): the first wins, the rest conflict.
    if (status === "import" && entries[secretName] !== undefined && entries[secretName] !== value) status = "conflict";
    if (status === "import") entries[secretName] = value;
    return status;
  };

  for (const file of files) {
    const remoteName = fileToRemote.get(file) ?? remoteNameForJwtFile(file)!;
    const remote = resolveRemote(config, remoteName);
    const value = sanitizeJwt(fs.readFileSync(path.join(dir, file), "utf8"));
    const org = jwtOrgClaim(value) ?? (remote ? configuredOrgIdForApi(config, remote.apiUrl) : undefined);
    // Unknown server or org: keep the legacy per-name entry (read only when its org matches).
    const secretName = remote && org ? jwtScopedSecretName(remote.apiUrl, org) : jwtSecretName(remoteName);
    const ref = `vault://${KNOWHOW_SECRET_GROUP}/${secretName}`;
    const status = plan(secretName, value);
    if (remote && org && status !== "empty") learnedOrg.set(remote.name, org);
    fileRefs.set(file, ref);
    moves.push({ file: path.join(path.basename(dir), file), remote: remoteName, ref, status });
  }

  // 1b. legacy vault entries (vault://knowhow/JWT_<REMOTE>, from the pre-scoping CLI): copy to the server+org entry
  //     when the token's org is this project's org for that remote. Another org's token is never copied.
  for (const remote of knownRemotes(config)) {
    const org = configuredOrgIdForApi(config, remote.apiUrl) ?? learnedOrg.get(remote.name);
    const legacyName = jwtSecretName(remote.name);
    const legacyValue = sanitizeJwt(existing[legacyName]);
    if (!org || !legacyValue) continue;
    const scopedName = jwtScopedSecretName(remote.apiUrl, org);
    if (existing[scopedName] || entries[scopedName] !== undefined) continue; // the scoped entry is newer
    if (jwtOrgClaim(legacyValue) !== org) {
      if (config.remotes?.[remote.name]) {
        warnings.push(`  - ${jwtRefForRemoteName(remote.name)} holds no token for org ${org} (another org, or no org claim): not copied (run \`knowhow login --remote ${remote.name}\`)`);
      }
      continue;
    }
    const ref = `vault://${KNOWHOW_SECRET_GROUP}/${scopedName}`;
    moves.push({ file: jwtRefForRemoteName(remote.name), remote: remote.name, ref, status: plan(scopedName, legacyValue), fromVault: true });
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
  const blocked = new Set(moves.filter((m) => m.status === "conflict" && !m.fromVault).map((m) => path.basename(m.file)));
  for (const [name, remote] of Object.entries<any>(nextConfig.remotes ?? {})) {
    if (remote.jwtPath && blocked.has(path.basename(String(remote.jwtPath)))) continue;
    const changes: string[] = [];
    if (remote.jwtPath) {
      changes.push("jwtPath removed");
      delete remote.jwtPath;
    }
    // The token entry is derived from (apiUrl, orgId); drop auto refs (legacy per-name / scoped), keep custom ones.
    if (remote.jwtRef && !hasCustomJwtRef(remote)) {
      changes.push(`jwtRef ${remote.jwtRef} removed (derived from server + org)`);
      delete remote.jwtRef;
    }
    if (!remote.orgId && learnedOrg.get(name)) {
      remote.orgId = learnedOrg.get(name);
      changes.push(`orgId ${remote.orgId} (from its token)`);
    }
    if (changes.length) {
      configChanges.push(`remotes.${name}: ${changes.join(", ")} → ${getJwtRef(remote)}`);
    }
  }
  const remotesAfter = knownRemotes(nextConfig);
  /** Scoped ref for `remote` in the migrated config, or undefined when its org is unknown. */
  const scopedRefFor = (remote: KnowhowRemote | undefined): string | undefined => {
    if (!remote) return undefined;
    const org = configuredOrgIdForApi(nextConfig, remote.apiUrl) ?? learnedOrg.get(remote.name);
    return org ? jwtScopedRef(remote.apiUrl, org) : undefined;
  };
  const rewriteRef = (owner: string, key: string, obj: any, url?: string) => {
    const v = obj?.[key];
    if (typeof v !== "string") return;
    let next: string | undefined;
    const vaultRef = parseVaultRef(v);
    if (vaultRef) {
      // Legacy vault://knowhow/JWT_<REMOTE>: point at the server+org entry. The MCP's own host picks the remote
      // (an MCP on the dev server must not use the prod token); otherwise the remote named in the ref.
      if (vaultRef.group !== KNOWHOW_SECRET_GROUP) return;
      const legacyRemote = remotesAfter.find((r) => jwtSecretName(r.name) === vaultRef.name);
      if (!legacyRemote) return;
      const byHost = remotesAfter.find((r) => hostMatches(url, r.apiUrl));
      const target = byHost ?? (url ? undefined : legacyRemote);
      if (!target) return; // MCP on a server with no remote: leave it alone
      next = scopedRefFor(target);
      if (!next) {
        warnings.push(`  - ${owner}.${key}: ${v} but the org for ${target.apiUrl} is unknown; run \`knowhow login --remote ${target.name}\` then re-run migrate-jwt`);
        return;
      }
    } else {
      const base = path.basename(v);
      if (!JWT_FILE_RE.test(base)) return;
      const remoteName = fileToRemote.get(base) ?? remoteNameForJwtFile(base)!;
      next = fileRefs.get(base) ?? scopedRefFor(resolveRemote(nextConfig, remoteName)) ?? jwtRefForRemoteName(remoteName);
    }
    if (next === v) return;
    configChanges.push(`${owner}.${key}: ${v} → ${next}`);
    obj[key] = next;
  };
  for (const [i, mcp] of (nextConfig.mcps ?? []).entries()) {
    rewriteRef(`mcps[${mcp?.name ?? i}]`, "authorization_token_file", mcp, mcp?.url);
  }
  for (const [i, mp] of (nextConfig.modelProviders ?? []).entries()) {
    rewriteRef(`modelProviders[${mp?.provider ?? i}]`, "jwtFile", mp, mp?.url);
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
  if (warnings.length) lines.push("  warnings:", ...warnings);
  if (!moves.length && !grafana && !configChanges.length) lines.push("Nothing to migrate: no .jwt* / grafana.secret files and the config already uses server+org scoped vault refs.");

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
    if (m.fromVault || !removable(m.status)) continue;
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
