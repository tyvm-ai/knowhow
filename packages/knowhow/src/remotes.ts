import fs from "fs";
import path from "path";
import { Config, KnowhowRemote } from "./types";
import { jwtRefForRemoteName } from "./auth/jwtVault";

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
  return { name, apiUrl: normalizedUrl, jwtRef: jwtRefForRemoteName(name) };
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

/** The vault reference holding this remote's login JWT (tolerates remotes saved before jwtRef existed). */
export function getJwtRef(remote: Pick<KnowhowRemote, "name" | "jwtRef">): string {
  return remote.jwtRef || jwtRefForRemoteName(remote.name);
}

/** LEGACY (migration only): absolute path of a pre-vault JWT file. */
export function resolveLegacyJwtPath(jwtPath: string): string {
  return path.resolve(process.cwd(), jwtPath);
}
