import fs from "fs";
import path from "path";
import { Config, KnowhowRemote } from "./types";
import { jwtRefForRemoteName, jwtScopedRef } from "./auth/jwtVault";

export const DEFAULT_REMOTE_NAME = "origin";
export const DEFAULT_API_URL = "https://api.knowhow.tyvm.ai";
export const DEVELOPMENT_API_URL = "https://api.dev.knowhow.tyvm.ai";

export function normalizeApiUrl(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, "");
  const url = new URL(trimmed);
  if (!/^https?:$/.test(url.protocol)) {
    throw new Error(`Remote URL must use http or https: ${apiUrl}`);
  }
  return url.toString().replace(/\/$/, "");
}

/**
 * LEGACY (migration only): where the pre-vault CLI kept the login JWT for an API.
 * Runtime code must never read or write these files; see `knowhow secrets migrate-jwt`.
 */
export function legacyJwtPathFor(apiUrl: string): string {
  const normalized = normalizeApiUrl(apiUrl);
  if (normalized === DEFAULT_API_URL) return ".knowhow/.jwt";
  const { hostname, port } = new URL(normalized);
  let suffix: string;
  if (hostname === "localhost" || hostname === "::1" || hostname.startsWith("127.")) {
    suffix = "local";
  } else if (hostname === "api.dev.knowhow.tyvm.ai" || hostname.includes(".dev.")) {
    suffix = "dev";
  } else {
    suffix = `${hostname}${port ? `-${port}` : ""}`
      .toLowerCase()
      .replace(/[^a-z0-9.-]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }
  return `.knowhow/.jwt.${suffix}`;
}

export function createRemote(name: string, apiUrl: string): KnowhowRemote {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw new Error("Remote names may only contain letters, numbers, '.', '_' and '-'.");
  }
  const normalizedUrl = normalizeApiUrl(apiUrl);
  // No jwtRef: the token's vault entry is derived from (apiUrl, orgId), see getJwtRef.
  return { name, apiUrl: normalizedUrl };
}

export function getConfiguredRemotes(config: Config): Record<string, KnowhowRemote> {
  return config.remotes ?? {};
}

/** Resolve configured, legacy, and built-in remote names consistently. */
export function getRemoteByName(
  config: Config,
  name: string
): KnowhowRemote | undefined {
  const configured = getConfiguredRemotes(config)[name];
  if (configured) return configured;

  const legacy = Object.entries(config.orgIds ?? {}).find(
    ([apiUrl]) => inferRemoteName(apiUrl) === name
  );
  if (legacy) {
    return { ...createRemote(name, legacy[0]), orgId: legacy[1] };
  }

  if (name === DEFAULT_REMOTE_NAME) {
    return createRemote(DEFAULT_REMOTE_NAME, DEFAULT_API_URL);
  }
  if (name === "dev") {
    return createRemote("dev", DEVELOPMENT_API_URL);
  }
  return undefined;
}

export function findRemoteForApi(config: Config, apiUrl: string): KnowhowRemote | undefined {
  const normalizedUrl = normalizeApiUrl(apiUrl);
  return Object.values(getConfiguredRemotes(config)).find(
    (remote) => normalizeApiUrl(remote.apiUrl) === normalizedUrl
  );
}

export function findRemoteForApiSync(apiUrl: string): KnowhowRemote | undefined {
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), ".knowhow", "knowhow.json"), "utf8")
    ) as Config;
    return findRemoteForApi(config, apiUrl);
  } catch {
    return undefined;
  }
}

/**
 * The org the config assigns to `apiUrl`, WITHOUT looking at any stored token: remote.orgId, then legacy
 * `orgIds[<protocol//host>]`, then the pre-remotes global `orgId`. Used to pick the server+org scoped JWT entry.
 */
export function configuredOrgIdForApi(config: Config, apiUrl: string): string | undefined {
  const remote = findRemoteForApi(config, apiUrl);
  if (remote?.orgId) return remote.orgId;
  let envKey: string;
  try {
    const url = new URL(apiUrl);
    envKey = `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    envKey = apiUrl.replace(/\/+$/, "").toLowerCase();
  }
  const legacy = config.orgIds?.[envKey];
  if (legacy) return legacy;
  return config.remotes || (config.orgIds && Object.keys(config.orgIds).length > 0) ? undefined : config.orgId;
}

export function configuredOrgIdForApiSync(apiUrl: string): string | undefined {
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), ".knowhow", "knowhow.json"), "utf8")
    ) as Config;
    return configuredOrgIdForApi(config, apiUrl);
  } catch {
    return undefined;
  }
}

export function getActiveRemote(config: Config): KnowhowRemote {
  const envUrl = process.env.KNOWHOW_API_URL;
  if (envUrl) {
    return findRemoteForApi(config, envUrl) ?? createRemote(inferRemoteName(envUrl), envUrl);
  }
  const name = config.activeRemote ?? DEFAULT_REMOTE_NAME;
  return getRemoteByName(config, name) ?? createRemote(DEFAULT_REMOTE_NAME, DEFAULT_API_URL);
}

/**
 * Returns a warning message when the KNOWHOW_API_URL environment variable
 * overrides the remote selected in config (activeRemote), otherwise undefined.
 */
export function getRemoteOverrideWarning(config: Config): string | undefined {
  const envUrl = process.env.KNOWHOW_API_URL;
  if (!envUrl) return undefined;
  const selectedName = config.activeRemote ?? DEFAULT_REMOTE_NAME;
  const selected = getRemoteByName(config, selectedName);
  let envNormalized: string;
  try {
    envNormalized = normalizeApiUrl(envUrl);
  } catch {
    return `⚠️  KNOWHOW_API_URL is set to an invalid URL (${envUrl}).`;
  }
  if (selected && normalizeApiUrl(selected.apiUrl) === envNormalized) return undefined;
  const envRemote = findRemoteForApi(config, envNormalized);
  return (
    `⚠️  KNOWHOW_API_URL=${envUrl} is set in your environment and overrides the selected remote ` +
    `'${selectedName}'${selected ? ` (${selected.apiUrl})` : ""}. ` +
    `Commands will use ${envRemote ? `remote '${envRemote.name}'` : envNormalized}. ` +
    `Run 'unset KNOWHOW_API_URL' to use '${selectedName}'.`
  );
}

export function getActiveRemoteSync(): KnowhowRemote {
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), ".knowhow", "knowhow.json"), "utf8")
    ) as Config;
    return getActiveRemote(config);
  } catch {
    const apiUrl = process.env.KNOWHOW_API_URL ?? DEFAULT_API_URL;
    return createRemote(inferRemoteName(apiUrl), apiUrl);
  }
}

export function registerRemote(config: Config, remote: KnowhowRemote): void {
  const migratedRemotes: Record<string, KnowhowRemote> = {};
  for (const [apiUrl, orgId] of Object.entries(config.orgIds ?? {})) {
    const name = inferRemoteName(apiUrl);
    migratedRemotes[name] = {
      ...createRemote(name, apiUrl),
      orgId,
    };
  }
  config.remotes = { ...migratedRemotes, ...(config.remotes ?? {}), [remote.name]: remote };
  delete config.orgIds;
}

export function inferRemoteName(apiUrl: string): string {
  const normalized = normalizeApiUrl(apiUrl);
  if (normalized === DEFAULT_API_URL) return DEFAULT_REMOTE_NAME;
  const { hostname } = new URL(normalized);
  if (hostname === "localhost" || hostname === "::1" || hostname.startsWith("127.")) return "local";
  if (hostname === "api.dev.knowhow.tyvm.ai" || hostname.includes(".dev.")) return "dev";
  return hostname.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
}

/**
 * True when `remote.jwtRef` was set by hand. Auto values are ignored: the legacy per-remote-name default older CLIs
 * wrote (vault://knowhow/JWT_<REMOTE>) and any server-scoped entry for this remote's host (JWT_<HOST>_<ORG>, which
 * must follow the CURRENT org rather than pin an old one).
 */
export function hasCustomJwtRef(remote: Pick<KnowhowRemote, "name" | "jwtRef"> & { apiUrl?: string }): boolean {
  if (!remote.jwtRef || remote.jwtRef === jwtRefForRemoteName(remote.name)) return false;
  if (remote.apiUrl && remote.jwtRef.startsWith(jwtScopedRef(remote.apiUrl, ""))) return false;
  return true;
}

/**
 * The vault reference holding this remote's login JWT. The vault is global (shared by every project), so the
 * entry is keyed by server AND org (`JWT_<HOST>_<ORG>`): `origin` in two projects may be two different orgs.
 * A hand-set custom jwtRef wins; without an org the legacy `JWT_<REMOTE>` name is used (pre-login only).
 */
export function getJwtRef(remote: Pick<KnowhowRemote, "name" | "jwtRef"> & { apiUrl?: string; orgId?: string }): string {
  if (hasCustomJwtRef(remote)) return remote.jwtRef!;
  if (remote.apiUrl && remote.orgId) return jwtScopedRef(remote.apiUrl, remote.orgId);
  return jwtRefForRemoteName(remote.name);
}

/** LEGACY (migration only): absolute path of a pre-vault JWT file. */
export function resolveLegacyJwtPath(jwtPath: string): string {
  return path.resolve(process.cwd(), jwtPath);
}
