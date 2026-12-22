import {
  configuredOrgIdForApiSync,
  createRemote,
  findRemoteForApiSync,
  getJwtRef,
  inferRemoteName,
  normalizeApiUrl,
} from "../remotes";

import type { KnowhowRemote } from "../types";

export { configuredOrgIdForApiSync };
import {
  readVaultRefSync,
  writeVaultRef,
  VaultLockedError,
  parseVaultRef,
  getJwtVault,
  jwtRefForRemoteName,
  VaultWriteOptions,
} from "./jwtVault";

/**
 * Login JWTs are stored ONLY in the secrets vault (vault://knowhow/JWT_<HOST>_<ORG>), never in `.knowhow/.jwt*` files.
 * The legacy files are read by `knowhow secrets migrate-jwt` alone.
 */

/**
 * Clean up a pasted/echoed JWT: surrounding whitespace/newlines, wrapping quotes, and a stray leading `-n` (what
 * `echo -n "$JWT" > .jwt` leaves behind in shells whose echo does not support -n) all produce "Invalid token".
 */
export function sanitizeJwt(raw: string | undefined | null): string {
  let jwt = (raw ?? "").trim();
  jwt = jwt.replace(/^-n\s+/, "").trim();
  jwt = jwt.replace(/^(["'])(.*)\1$/s, "$2").trim();
  jwt = jwt.replace(/^Bearer\s+/i, "").trim();
  return jwt;
}

/** Org claim of a JWT (unverified; used only to route/validate storage, never for authorization). */
export function jwtOrgClaim(jwt: string | undefined): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from((jwt ?? "").split(".")[1] ?? "", "base64url").toString("utf8"));
    const orgId = payload.org ?? payload.orgId ?? payload.org_id ?? payload.organizationId;
    return typeof orgId === "string" && orgId ? orgId : undefined;
  } catch {
    return undefined;
  }
}

/** A token may be used for `orgId` when it names that org, or names none (opaque/legacy tokens). */
export function jwtMatchesOrg(jwt: string, orgId: string | undefined): boolean {
  if (!jwt || !orgId) return !!jwt;
  const claim = jwtOrgClaim(jwt);
  return !claim || claim === orgId;
}

/**
 * Stricter check for the legacy per-remote-name entries (JWT_ORIGIN, ...), which every project shares: when an org
 * is expected, the token must positively name it.
 */
export function legacyJwtMatchesOrg(jwt: string, orgId: string | undefined): boolean {
  if (!jwt) return false;
  return orgId ? jwtOrgClaim(jwt) === orgId : true;
}

function acceptable(jwt: string, ref: string, legacyRef: string, orgId: string | undefined): boolean {
  return ref === legacyRef ? legacyJwtMatchesOrg(jwt, orgId) : jwtMatchesOrg(jwt, orgId);
}

function normalizeApiKey(apiUrl: string): string {
  try {
    return normalizeApiUrl(apiUrl);
  } catch {
    return apiUrl.trim().replace(/\/+$/, "");
  }
}

/**
 * Ref this process last wrote a login token to, per API. Login flows store the new token (scoped by ITS org claim)
 * before the config knows the org, then read it back: they must read what they just wrote, not the old org's entry.
 */
const lastStoredRefs = new Map<string, string>();
export function lastStoredJwtRef(apiUrl: string): string | undefined {
  return lastStoredRefs.get(normalizeApiKey(apiUrl));
}

/**
 * Where the login token for (apiUrl, orgId) lives:
 *   1. an explicit custom remote.jwtRef (anything other than the legacy per-name default),
 *   2. vault://knowhow/JWT_<HOST>_<ORG> when the org is known,
 *   3. the legacy vault://knowhow/JWT_<REMOTE> otherwise (pre-login bootstrap only).
 */
export function jwtRefForApi(apiUrl: string, orgId?: string): string {
  const remote = findRemoteForApiSync(apiUrl) ?? createRemote(inferRemoteName(apiUrl), apiUrl);
  return getJwtRef({ ...remote, orgId: orgId ?? remote.orgId });
}

/** The legacy, remote-name keyed ref (JWT_ORIGIN, JWT_DEV, ...) for `apiUrl`. */
export function legacyJwtRefForApi(apiUrl: string): string {
  const remote = findRemoteForApiSync(apiUrl);
  return jwtRefForRemoteName(remote?.name ?? inferRemoteName(apiUrl));
}

function candidateRefs(apiUrl: string, orgId: string | undefined, ref: string | undefined): string[] {
  const refs = [ref ?? jwtRefForApi(apiUrl, orgId)];
  // No org known yet (fresh login before the config records it): what this process just stored comes first.
  if (!ref && !orgId) {
    const recent = lastStoredJwtRef(apiUrl);
    if (recent) refs.unshift(recent);
  }
  refs.push(legacyJwtRefForApi(apiUrl));
  return [...new Set(refs)];
}

/**
 * Synchronous, never-prompting read. Returns "" when nothing is stored; throws VaultLockedError when the vault
 * group exists but is locked in this process/session.
 *
 * Reads the server+org scoped entry first, then the legacy remote-name entry, and rejects any token whose org
 * claim is not the expected org (a legacy `JWT_ORIGIN` may hold another project's org).
 */
export function loadJwtForApiSync(apiUrl: string, ref?: string, orgId: string | undefined = configuredOrgIdForApiSync(apiUrl)): string {
  const legacy = legacyJwtRefForApi(apiUrl);
  for (const candidate of candidateRefs(apiUrl, orgId, ref)) {
    const jwt = sanitizeJwt(readVaultRefSync(candidate));
    if (jwt && acceptable(jwt, candidate, legacy, orgId)) return jwt;
  }
  return "";
}

/** Like loadJwtForApiSync but returns "" instead of throwing when the vault is locked. */
export function tryLoadJwtForApiSync(apiUrl: string, ref?: string, orgId?: string): string {
  try {
    return loadJwtForApiSync(apiUrl, ref, orgId ?? configuredOrgIdForApiSync(apiUrl));
  } catch (err) {
    if (err instanceof VaultLockedError) return "";
    throw err;
  }
}

/** Async, org-checked read for (apiUrl, orgId): scoped entry first, then the legacy one. May prompt to unlock. */
export async function loadJwtForApi(apiUrl: string, orgId: string | undefined = configuredOrgIdForApiSync(apiUrl), ref?: string): Promise<string> {
  const legacy = legacyJwtRefForApi(apiUrl);
  for (const candidate of candidateRefs(apiUrl, orgId, ref)) {
    const jwt = await loadJwtFromRef(candidate);
    if (jwt && acceptable(jwt, candidate, legacy, orgId)) return jwt;
  }
  return "";
}

/**
 * Async, org-checked read of a remote's login token (may prompt to unlock). Candidates, first non-empty wins:
 *   - with `preferRecent`, the entry this process just stored for the API (a fresh login may have switched org
 *     before the config records it),
 *   - a custom remote.jwtRef, else the server+org scoped entry,
 *   - the legacy per-name entry (JWT_<REMOTE>), only when its org claim matches remote.orgId.
 * Returns the token and the ref it came from (or the primary ref when nothing is stored).
 */
export async function loadJwtForRemote(
  remote: Pick<KnowhowRemote, "name" | "apiUrl" | "jwtRef" | "orgId">,
  opts: { preferRecent?: boolean } = {}
): Promise<{ jwt: string; ref: string }> {
  const primary = getJwtRef(remote);
  const recent = opts.preferRecent ? lastStoredJwtRef(remote.apiUrl) : undefined;
  if (recent) {
    const jwt = await loadJwtFromRef(recent);
    if (jwt) return { jwt, ref: recent };
  }
  const legacy = jwtRefForRemoteName(remote.name);
  for (const ref of [...new Set([primary, legacy])]) {
    const jwt = await loadJwtFromRef(ref);
    if (jwt && acceptable(jwt, ref, legacy, remote.orgId)) return { jwt, ref };
  }
  return { jwt: "", ref: primary };
}

/** The ref a token for `remote` is stored under: custom jwtRef, else server + the token's OWN org claim. */
export function jwtRefForToken(jwt: string, remote: Pick<KnowhowRemote, "name" | "apiUrl" | "jwtRef" | "orgId">): string {
  return getJwtRef({ ...remote, orgId: jwtOrgClaim(sanitizeJwt(jwt)) ?? remote.orgId });
}

/** Async read of a vault ref; unlocks the group (prompting on a TTY) when needed. */
export async function loadJwtFromRef(ref: string): Promise<string> {
  const parsed = parseVaultRef(ref);
  if (!parsed) throw new Error(`Not a vault reference: ${ref}`);
  const vault = getJwtVault();
  if (!vault.hasGroup(parsed.group)) return "";
  try {
    const values = await vault.readGroup(parsed.group);
    return sanitizeJwt(values[parsed.name]);
  } catch (err: any) {
    if (/No TTY|passphrase/i.test(String(err?.message))) throw new VaultLockedError(parsed.group);
    throw err;
  }
}

/**
 * Store a JWT in the vault (creates the group on first use, prompting for a new passphrase). Returns the ref.
 * Without an explicit ref the entry is chosen by the token's OWN org claim, so logging in to another org (here or
 * in another project sharing the global vault) never overwrites this org's token.
 */
export async function storeJwtForApi(
  jwt: string,
  apiUrl: string,
  ref?: string,
  options: VaultWriteOptions = {}
): Promise<string> {
  const clean = sanitizeJwt(jwt);
  const target = ref ?? jwtRefForApi(apiUrl, jwtOrgClaim(clean));
  await writeVaultRef(target, clean, options);
  lastStoredRefs.set(normalizeApiKey(apiUrl), target);
  return target;
}
