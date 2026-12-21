import { KNOWHOW_SECRET_GROUP, parseVaultRef, getJwtVault } from "../../auth/jwtVault";

export interface UnlockDefaultOptions {
  /** Parsed knowhow.json: every vault://group/... reference in it names a group the command will need. */
  config?: unknown;
  /** Also unlock the `knowhow` group (login JWT) unless KNOWHOW_JWT is set. Default true. */
  needsLogin?: boolean;
  /** Extra groups (e.g. from --groups). */
  extraGroups?: string[];
  log?: (msg: string) => void;
  isTTY?: boolean;
}

/** Every `vault://group/NAME` (or `secret://`) string anywhere in the config → set of group names. */
export function collectVaultGroups(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    const ref = parseVaultRef(value);
    if (ref) out.add(ref.group);
  } else if (Array.isArray(value)) {
    value.forEach((v) => collectVaultGroups(v, out));
  } else if (value && typeof value === "object") {
    Object.values(value as Record<string, unknown>).forEach((v) => collectVaultGroups(v, out));
  }
  return out;
}

/**
 * `knowhow chat` / `agent` / `worker` startup: unlock the vault groups the config needs ONCE (one passphrase prompt
 * when they share it) and export the session so child processes (MCP servers, workers) inherit the unlock.
 * Env tokens win: with KNOWHOW_JWT set, the `knowhow` group is not requested.
 * Non-interactive and locked → fails with the exact `knowhow secrets unlock …` command.
 */
export async function unlockDefaultGroups(opts: UnlockDefaultOptions = {}): Promise<string[]> {
  const vault = getJwtVault();
  const log = opts.log ?? ((m: string) => console.error(m));
  const wanted = collectVaultGroups(opts.config);
  for (const g of opts.extraGroups ?? []) wanted.add(g);
  if ((opts.needsLogin ?? true) && !process.env.KNOWHOW_JWT) wanted.add(KNOWHOW_SECRET_GROUP);

  const interactive = opts.isTTY ?? (!!process.stdin.isTTY && !!process.stderr.isTTY);
  if (wanted.has(KNOWHOW_SECRET_GROUP)) await ensureLoginGroup({ interactive, log });

  const pending: string[] = [];
  for (const group of [...wanted].sort()) {
    if (!vault.hasGroup(group)) continue; // nothing to unlock (not created yet)
    if (vault.getGroup(group).unlock === "always") continue; // prompts at use, never cached
    if (vault.readGroupIfUnlocked(group)) continue; // already unlocked here or via the inherited session
    pending.push(group);
  }
  if (!pending.length) return [];

  if (!interactive && !process.env.KNOWHOW_VAULT_PASSPHRASE) {
    // Groups a registered source (OS keychain) can open need no TTY: unlock those, then judge what is left.
    const viaSource = pending.filter((g) => vault.hasUsablePassphraseSource(g));
    const opened: string[] = [];
    if (viaSource.length) {
      const failedSource = await vault.unlockMany(viaSource, { reason: "knowhow startup" });
      opened.push(...viaSource.filter((g) => !failedSource.some((f) => f.group === g)));
    }
    const stillLocked = pending.filter((g) => !opened.includes(g));
    if (!stillLocked.length) return opened;
    pending.splice(0, pending.length, ...stillLocked);
    const needsLoginGroup = (opts.needsLogin ?? true) && !process.env.KNOWHOW_JWT && pending.includes(KNOWHOW_SECRET_GROUP);
    if (needsLoginGroup) {
      throw new Error(
        `secrets are required but locked: ${pending.join(", ")}. Run \`knowhow secrets unlock ${pending.join(" ")}\` ` +
          `first (or eval the KNOWHOW_SECRETS_SESSION handle it prints) and retry, or set KNOWHOW_JWT.`
      );
    }
    // Only optional groups are locked: keep the old lazy behaviour (they fail when actually used), but say so once.
    log(`⚠ secrets locked (no TTY): ${pending.join(", ")}. Run \`knowhow secrets unlock ${pending.join(" ")}\` if they are needed.`);
    return opened;
  }
  log(`🔐 secrets are required, unlocking: ${pending.join(", ")}`);
  const failed = await vault.unlockMany(pending, { reason: "knowhow startup" });
  if (failed.length) {
    throw new Error(
      `Could not unlock: ${failed.map((f) => `${f.group} (${f.error})`).join("; ")}. ` +
        `Run \`knowhow secrets unlock ${failed.map((f) => f.group).join(" ")}\`.`
    );
  }
  return pending;
}

/**
 * The login JWT lives in the `knowhow` group. When that group does not exist yet, storing the first JWT would need a
 * "new passphrase" prompt deep inside authentication (which fails without a TTY, so every process mints a new JWT and
 * hits the rate limit). Create it up front instead:
 *  - silently, with the passphrase a registered source (e.g. the OS keychain) already holds for another group, and
 *    remember it in that source for `knowhow` too;
 *  - otherwise, interactively with one "new passphrase" prompt.
 * Returns true when the group was created. Never throws: login then falls back to the old behaviour.
 */
export async function ensureLoginGroup(
  opts: { interactive?: boolean; log?: (msg: string) => void } = {}
): Promise<boolean> {
  const vault = getJwtVault();
  const log = opts.log ?? ((m: string) => console.error(m));
  if (vault.hasGroup(KNOWHOW_SECRET_GROUP)) return false;
  try {
    const found = await vault.findSourcePassphrase();
    if (found) {
      // A shared custom location (e.g. a 1Password `passphraseRef`) already holds this passphrase: point the new
      // group at it instead of writing a second copy.
      const passphraseRef = found.passphraseRef;
      await vault.createGroup(KNOWHOW_SECRET_GROUP, found.passphrase, { passphraseSource: found.source.name, passphraseRef });
      if (!passphraseRef) {
        try {
          await found.source.store?.(KNOWHOW_SECRET_GROUP, found.passphrase, vault.getGroup(KNOWHOW_SECRET_GROUP));
        } catch {
          // the session unlock still works this run; the next run prompts once
        }
      }
      log(`🔐 created secrets group '${KNOWHOW_SECRET_GROUP}' (login) using the ${found.source.name} passphrase of '${found.from}'`);
      return true;
    }
    if (opts.interactive) {
      // Prefer the OS keychain when it is available, like the other groups: one prompt now, none later.
      const keychain = vault.getPassphraseSource("keychain");
      log(`🔐 creating secrets group '${KNOWHOW_SECRET_GROUP}' to keep your login between runs`);
      await vault.createGroup(KNOWHOW_SECRET_GROUP, undefined, keychain?.store ? { passphraseSource: keychain.name } : {});
      return true;
    }
  } catch (err: any) {
    log(`⚠ could not create secrets group '${KNOWHOW_SECRET_GROUP}': ${String(err?.message || err)}`);
  }
  return false;
}

/** `knowhow login --vault <choice>`: where the passphrase of the `knowhow` (login) group is kept. */
export const LOGIN_VAULT_CHOICES = ["keychain", "1password", "prompt"] as const;
export type LoginVaultChoice = (typeof LOGIN_VAULT_CHOICES)[number];

const KEYCHAIN_MODULE_HINT =
  "install the keychain module: `npm i -g @tyvm/knowhow-module-keychain` and add it to the \"modules\" list in " +
  "~/.knowhow/knowhow.json";

function missingSourceHint(choice: LoginVaultChoice): string {
  if (choice === "1password") {
    return (
      `Passphrase source '1password' is not available. It needs the 1Password CLI \`op\` on PATH (signed in, e.g. via ` +
      `the 1Password app's CLI integration) and the keychain module; ${KEYCHAIN_MODULE_HINT}`
    );
  }
  return `Passphrase source 'keychain' is not available (no OS keychain backend, or the module is not loaded); ${KEYCHAIN_MODULE_HINT}`;
}

/**
 * Point the `knowhow` login group at a passphrase store before logging in:
 *  - `keychain` / `1password`: the group unlocks from that source. A new group is created with the passphrase the
 *    source already holds (1Password item / `ref`) or one new-passphrase prompt; an existing group moves over using
 *    the passphrase its current source holds, else one prompt for the current passphrase. The old source's copy is
 *    removed (a user-managed 1Password `ref` item is never touched).
 *  - `prompt`: no source, the passphrase is asked once per session.
 * Throws with an install hint when the requested source is not registered.
 */
export async function configureLoginVault(
  choice: string,
  opts: { ref?: string; log?: (msg: string) => void } = {}
): Promise<{ changed: boolean; message: string }> {
  const wanted = choice.toLowerCase() as LoginVaultChoice;
  if (!LOGIN_VAULT_CHOICES.includes(wanted)) {
    throw new Error(`Unknown --vault '${choice}'. Use one of: ${LOGIN_VAULT_CHOICES.join(", ")}`);
  }
  if (opts.ref && wanted !== "1password") throw new Error("--vault-ref only applies to --vault 1password");
  if (opts.ref && !/^op:\/\/[^/]+\/[^/]+\/.+/.test(opts.ref)) {
    throw new Error(`--vault-ref must look like op://vault/item/field (got '${opts.ref}')`);
  }
  const vault = getJwtVault();
  const group = KNOWHOW_SECRET_GROUP;
  const log = opts.log ?? ((m: string) => console.error(m));
  const current = vault.hasGroup(group) ? vault.getGroup(group) : undefined;

  if (wanted === "prompt") {
    if (!current) return { changed: false, message: `Login group '${group}' will prompt for its passphrase` };
    if (!current.passphraseSource) return { changed: false, message: `Login group '${group}' already prompts for its passphrase` };
    const old = await vault.disablePassphraseSource(group);
    return { changed: true, message: `Login group '${group}' no longer uses '${old}'; its passphrase is asked once per session` };
  }

  const source = vault.getPassphraseSource(wanted);
  if (!source) throw new Error(missingSourceHint(wanted));
  const meta = { passphraseSource: wanted, passphraseRef: opts.ref };

  if (!current) {
    let existing: string | undefined;
    try {
      existing = await source.get(group, { unlock: "session", ...meta });
    } catch {
      existing = undefined;
    }
    if (!existing && !opts.ref) {
      // Reuse the passphrase another group already keeps in this source (no prompt).
      const found = await vault.findSourcePassphrase();
      if (found?.source.name === wanted) existing = found.passphrase;
    }
    if (existing) {
      await vault.createGroup(group, existing, meta);
      if (!opts.ref) {
        try {
          await source.store?.(group, existing, vault.getGroup(group));
        } catch {
          // unlocks this run; next run prompts once
        }
      }
      return { changed: true, message: `Created login group '${group}' using the passphrase already in ${wanted}` };
    }
    log(`🔐 creating secrets group '${group}' to keep your login between runs (passphrase kept in ${wanted})`);
    await vault.createGroup(group, undefined, meta);
    if (vault.getGroup(group).passphraseSource !== wanted) {
      return {
        changed: true,
        message: `⚠ Created login group '${group}', but could not store its passphrase in ${wanted}; it will prompt once per session`,
      };
    }
    return { changed: true, message: `Created login group '${group}'; its passphrase is kept in ${wanted}` };
  }

  if (current.passphraseSource === wanted && (current.passphraseRef || undefined) === (opts.ref || undefined)) {
    return { changed: false, message: `Login group '${group}' already unlocks from ${wanted}` };
  }

  // Moving between sources: take the passphrase from the current source when it still opens the group (no prompt).
  const oldSource = current.passphraseSource ? vault.getPassphraseSource(current.passphraseSource) : undefined;
  let passphrase: string | undefined;
  if (oldSource) {
    try {
      const p = await oldSource.get(group, current);
      if (p) {
        vault.verifyPassphrase(group, p);
        passphrase = p;
      }
    } catch {
      passphrase = undefined;
    }
  }
  const { stored } = await vault.enablePassphraseSource(group, wanted, passphrase, { passphraseRef: opts.ref });
  // Remove the old copy when the location changed (forget() never touches a user-managed 1Password ref item).
  if (oldSource?.forget && (oldSource.name !== wanted || current.passphraseRef !== opts.ref)) {
    try {
      await oldSource.forget(group, current);
    } catch {
      // leaving a stale copy behind is harmless
    }
  }
  const from = current.passphraseSource ? ` (was ${current.passphraseSource})` : "";
  return {
    changed: true,
    message: `Login group '${group}' now unlocks from ${wanted}${from}${stored ? "" : ", using the passphrase already there"}`,
  };
}
