import { createRemote, findRemoteForApiSync, getJwtRef, inferRemoteName } from "../remotes";
import { readVaultRefSync, writeVaultRef, VaultLockedError, parseVaultRef, getJwtVault } from "./jwtVault";

/**
 * Login JWTs are stored ONLY in the secrets vault (vault://knowhow/JWT_<REMOTE>), never in `.knowhow/.jwt*` files.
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

/** The vault ref for the remote that serves `apiUrl` (configured remote, else the inferred default name). */
export function jwtRefForApi(apiUrl: string): string {
  const remote = findRemoteForApiSync(apiUrl) ?? createRemote(inferRemoteName(apiUrl), apiUrl);
  return getJwtRef(remote);
}

/**
 * Synchronous, never-prompting read. Returns "" when nothing is stored; throws VaultLockedError when the vault
 * group exists but is locked in this process/session.
 */
export function loadJwtForApiSync(apiUrl: string, ref: string = jwtRefForApi(apiUrl)): string {
  return sanitizeJwt(readVaultRefSync(ref));
}

/** Like loadJwtForApiSync but returns "" instead of throwing when the vault is locked. */
export function tryLoadJwtForApiSync(apiUrl: string, ref?: string): string {
  try {
    return loadJwtForApiSync(apiUrl, ref);
  } catch (err) {
    if (err instanceof VaultLockedError) return "";
    throw err;
  }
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

/** Store a JWT in the vault (creates the group on first use, prompting for a new passphrase). Returns the ref. */
export async function storeJwtForApi(jwt: string, apiUrl: string, ref: string = jwtRefForApi(apiUrl)): Promise<string> {
  await writeVaultRef(ref, sanitizeJwt(jwt));
  return ref;
}
