import { VaultProvider } from "../services/secrets/providers/VaultProvider";

/**
 * Login JWTs and the Grafana secret live in the secrets vault, group `knowhow`:
 *   vault://knowhow/JWT_<HOST>_<ORG_ID>   (one entry per API server AND org; see jwtScopedSecretName)
 *   vault://knowhow/JWT_<REMOTE>          (legacy, pre-scoping; read only as an org-checked fallback)
 *   vault://knowhow/GRAFANA_SECRET
 * The vault is global (~/.knowhow/secrets) and shared by every project, so the entry name must identify the server
 * and the org: a remote name like `origin` means different orgs in different projects.
 * Sandboxes and cloud workers have no vault: they get `KNOWHOW_JWT` from the environment.
 */
export const KNOWHOW_SECRET_GROUP = "knowhow";
export const GRAFANA_SECRET_REF = `vault://${KNOWHOW_SECRET_GROUP}/GRAFANA_SECRET`;

export class VaultLockedError extends Error {
  constructor(public group: string, what = "login token") {
    super(
      `The ${what} is in the secrets vault group '${group}', which is locked. ` +
        `Run \`knowhow secrets unlock ${group}\` (or start the command from a shell where you did), ` +
        `or set KNOWHOW_JWT for non-interactive use.`
    );
    this.name = "VaultLockedError";
  }
}

export function secretKeyPart(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** `host[:port]` of an API URL, lower-cased (the server part of a scoped JWT entry). */
export function jwtHostOf(apiUrl: string): string {
  try {
    return new URL(apiUrl.trim()).host.toLowerCase();
  } catch {
    return apiUrl.trim().replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
  }
}

/** `JWT_<HOST>_<ORG_ID>`, e.g. JWT_API_KNOWHOW_TYVM_AI_50175DCA_32E6_... (one entry per server + org). */
export function jwtScopedSecretName(apiUrl: string, orgId: string): string {
  return `JWT_${secretKeyPart(jwtHostOf(apiUrl)) || "DEFAULT"}_${secretKeyPart(orgId)}`;
}

export function jwtScopedRef(apiUrl: string, orgId: string): string {
  return `vault://${KNOWHOW_SECRET_GROUP}/${jwtScopedSecretName(apiUrl, orgId)}`;
}

/** LEGACY `JWT_<NAME>`: upper-cased remote name, anything outside [A-Z0-9] becomes `_`. */
export function jwtSecretName(remoteName: string): string {
  const cleaned = remoteName.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `JWT_${cleaned || "DEFAULT"}`;
}

export function jwtRefForRemoteName(remoteName: string): string {
  return `vault://${KNOWHOW_SECRET_GROUP}/${jwtSecretName(remoteName)}`;
}

/** Split `vault://group/NAME` (or `secret://`) into its parts; undefined for any other value. */
export function parseVaultRef(ref: string | undefined): { group: string; name: string } | undefined {
  const m = /^(?:vault|secret):\/\/([A-Za-z0-9_.-]+)\/(.+)$/i.exec((ref ?? "").trim());
  return m ? { group: m[1], name: m[2] } : undefined;
}

let vaultOverride: VaultProvider | undefined;

/** Tests inject a vault with a fixed passphrase / temp dir. */
export function setJwtVaultForTests(vault: VaultProvider | undefined) {
  vaultOverride = vault;
}

export function getJwtVault(): VaultProvider {
  if (vaultOverride) return vaultOverride;
  // Lazy: services() imports most of the codebase (avoids a require cycle).
  return require("../services").services().Secrets.vault as VaultProvider;
}

/**
 * Vault used for synchronous, never-prompting reads. Deliberately NOT services().Secrets.vault: services() builds
 * KnowhowSimpleClient, which reads the login token in its constructor (infinite recursion). Reading an already
 * unlocked group only needs the secrets dir + the KNOWHOW_SECRETS_SESSION handle.
 */
function getSyncVault(): VaultProvider {
  if (vaultOverride) return vaultOverride;
  return new VaultProvider();
}

/**
 * Synchronous read of a vault ref. Never prompts: returns "" when the group does not exist or the entry is empty,
 * throws VaultLockedError when the group exists but is locked.
 */
export function readVaultRefSync(ref: string, what = "login token"): string {
  const parsed = parseVaultRef(ref);
  if (!parsed) throw new Error(`Not a vault reference: ${ref}`);
  const vault = getSyncVault();
  if (!vault.hasGroup(parsed.group)) return "";
  const values = vault.readGroupIfUnlocked(parsed.group);
  if (!values) throw new VaultLockedError(parsed.group, what);
  return values[parsed.name] ?? "";
}

/** Write a vault ref (prompts for the passphrase when the group is locked / new). */
export async function writeVaultRef(ref: string, value: string, options: VaultWriteOptions = {}): Promise<void> {
  const parsed = parseVaultRef(ref);
  if (!parsed) throw new Error(`Not a vault reference: ${ref}`);
  await writeVaultEntries(parsed.group, { [parsed.name]: value }, options);
}

export interface VaultWriteOptions {
  /**
   * false: never prompt (no passphrase, no new group). Throws VaultLockedError unless the group already exists and is
   * unlocked in this process / session. For background writes (e.g. a renewed token) that must not grab the terminal.
   */
  prompt?: boolean;
}

/**
 * Set (string) or delete (undefined) several entries of one group in a single read-modify-write.
 * Creates the `knowhow` group on first use, like writeVaultRef.
 */
export async function writeVaultEntries(
  group: string,
  entries: Record<string, string | undefined>,
  options: VaultWriteOptions = {}
): Promise<void> {
  const vault = getJwtVault();
  if (options.prompt === false && (!vault.hasGroup(group) || !vault.readGroupIfUnlocked(group))) {
    throw new VaultLockedError(group, "secret");
  }
  if (group === KNOWHOW_SECRET_GROUP && !vault.hasGroup(group)) {
    // First vault use: create the group with the keychain passphrase source (like the user's other groups).
    // Lazy require: sessionUnlock imports this module.
    const { ensureLoginGroup } = require("../services/secrets/sessionUnlock") as typeof import("../services/secrets/sessionUnlock");
    await ensureLoginGroup({ interactive: !!process.stdin.isTTY && !!process.stderr.isTTY });
  }
  const values = await vault.readGroup(group);
  let changed = false;
  for (const [name, value] of Object.entries(entries)) {
    if (value === undefined) {
      if (name in values) {
        delete values[name];
        changed = true;
      }
    } else if (values[name] !== value) {
      values[name] = value;
      changed = true;
    }
  }
  if (changed || !vault.hasGroup(group)) await vault.writeGroup(group, values);
}

/** Read entries of one group (unlocking via the passphrase source / prompt if needed). {} when the group is missing. */
export async function readVaultGroup(group: string, what = "secret"): Promise<Record<string, string>> {
  const vault = getJwtVault();
  if (!vault.hasGroup(group)) return {};
  try {
    return await vault.readGroup(group);
  } catch (err: any) {
    if (/No TTY|passphrase/i.test(String(err?.message))) throw new VaultLockedError(group, what);
    throw err;
  }
}
