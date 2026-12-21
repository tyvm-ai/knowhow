import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { CredentialProvider, ResolveOptions, SecretRef } from "../types";
import { Envelope, KDF_PARAMS, decryptWithKey, deriveKey, encryptWithKey, keyForEnvelope } from "../crypto";
import { SecretsSession } from "../session";
import { readHidden } from "../prompt";

export type UnlockPolicy = "session" | "always";
export interface GroupMeta {
  unlock: UnlockPolicy;
  description?: string;
  /**
   * Name of a registered PassphraseSource (e.g. "keychain") allowed to supply
   * this group's passphrase. Unset = sources are never consulted (default).
   */
  passphraseSource?: string;
  /**
   * Optional source-specific location of the passphrase, e.g. for the
   * "1password" source an `op://vault/item/field` reference to an item you
   * manage yourself. Unset = the source's default location.
   */
  passphraseRef?: string;
  /**
   * Names of entries in this group that are public / non-sensitive (emails,
   * usernames, hosts): stored like the rest but never redacted. Set with
   * `knowhow secrets mark <group/NAME> --public`.
   */
  public?: string[];
}

/**
 * Something that can supply (and optionally remember) a vault group's
 * passphrase, e.g. the OS keychain. Registered by modules via
 * `Secrets.vault.addPassphraseSource()` / `Secrets.registerPassphraseSource()`.
 * Only consulted for groups whose metadata opts in with
 * `passphraseSource: "<name>"`.
 */
export interface PassphraseSource {
  name: string;
  /** `meta` is the group's groups.json entry (e.g. for `passphraseRef`). */
  get(group: string, meta?: GroupMeta): Promise<string | undefined>;
  store?(group: string, passphrase: string, meta?: GroupMeta): Promise<void>;
  forget?(group: string, meta?: GroupMeta): Promise<void>;
}

/** Write a file atomically (temp file in the same dir + rename). */
export function writeFileAtomic(file: string, data: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
export const DEFAULT_GROUP = "default";

export function defaultSecretsDir() {
  return process.env.KNOWHOW_SECRETS_DIR || path.join(os.homedir(), ".knowhow", "secrets");
}

export interface VaultProviderOptions {
  dir?: string;
  /** Supplies the passphrase (default: KNOWHOW_VAULT_PASSPHRASE or a hidden TTY prompt) */
  getPassphrase?: (prompt: string, confirm: boolean) => Promise<string>;
}

/**
 * Local encrypted vault. `vault://group/NAME` (alias `secret://group/NAME`).
 * Each group is stored in its own file `<dir>/vault/<group>.enc`
 * (scrypt + AES-256-GCM) so `always` groups never share a cached key with
 * `session` groups. Group metadata lives in `<dir>/groups.json`.
 */
export class VaultProvider implements CredentialProvider {
  /** Interactive attempts allowed for a group's passphrase before giving up. */
  static MAX_PASSPHRASE_TRIES = 3;
  scheme = "vault";
  aliases = ["secret"];
  readonly dir: string;
  readonly session: SecretsSession;
  private keys = new Map<string, Buffer>();
  private getPassphrase: (prompt: string, confirm: boolean) => Promise<string>;
  private passphraseSources = new Map<string, PassphraseSource>();
  /** Called with every decrypted group (used to feed the secret redactor). Never logs values. */
  onRead?: (group: string, values: Record<string, string>) => void;

  constructor(options: VaultProviderOptions = {}) {
    this.dir = options.dir || defaultSecretsDir();
    this.session = new SecretsSession(this.dir);
    this.getPassphrase = options.getPassphrase || VaultProvider.defaultPassphrase;
  }

  static async defaultPassphrase(prompt: string, confirm: boolean) {
    if (process.env.KNOWHOW_VAULT_PASSPHRASE) return process.env.KNOWHOW_VAULT_PASSPHRASE;
    const value = await readHidden(prompt);
    if (confirm && (await readHidden("Confirm passphrase: ")) !== value) {
      throw new Error("Passphrases do not match");
    }
    if (!value) throw new Error("Empty passphrase");
    return value;
  }

  static parsePath(refPath: string) {
    const idx = refPath.indexOf("/");
    if (idx < 0) return { group: DEFAULT_GROUP, name: refPath };
    return { group: refPath.slice(0, idx), name: refPath.slice(idx + 1) };
  }

  static validateGroup(group: string) {
    if (!/^[A-Za-z0-9_.-]+$/.test(group) || group.startsWith(".")) {
      throw new Error(`Invalid group name '${group}' (use letters, digits, _ . -)`);
    }
  }

  // ── passphrase sources ──────────────────────────────────────────────────
  addPassphraseSource(source: PassphraseSource) {
    this.passphraseSources.set(source.name, source);
    return this;
  }

  removePassphraseSource(name: string) {
    this.passphraseSources.delete(name);
  }

  getPassphraseSource(name: string) {
    return this.passphraseSources.get(name);
  }

  listPassphraseSources() {
    return [...this.passphraseSources.keys()].sort();
  }

  /** Throws if `passphrase` does not decrypt the group. */
  verifyPassphrase(group: string, passphrase: string) {
    const env = this.readEnvelope(group);
    if (!env) throw new Error(`Secrets group '${group}' does not exist`);
    decryptWithKey(keyForEnvelope(passphrase, env), env);
  }

  /**
   * Let `sourceName` supply this group's passphrase: verifies the passphrase
   * (prompting if not given), stores it in the source and records the opt-in
   * in groups.json. `options.passphraseRef` records a source-specific location
   * (e.g. `op://Private/my-item/password`). When no passphrase is given and the
   * source already holds one that opens the group, it is used as-is (no prompt, no write).
   */
  async enablePassphraseSource(
    group: string,
    sourceName: string,
    passphrase?: string,
    options: { passphraseRef?: string } = {}
  ): Promise<{ stored: boolean }> {
    const source = this.passphraseSources.get(sourceName);
    if (!source) throw new Error(`Passphrase source '${sourceName}' is not available (is its module loaded?)`);
    const optIn: Partial<GroupMeta> = { passphraseSource: sourceName, passphraseRef: options.passphraseRef };
    const meta: GroupMeta = { ...this.getGroup(group), ...optIn };
    if (passphrase === undefined) {
      let existing: string | undefined;
      try {
        existing = await source.get(group, meta);
      } catch {
        existing = undefined; // not there / not signed in: prompt below
      }
      if (existing) {
        try {
          this.verifyPassphrase(group, existing);
          this.setGroup(group, optIn);
          return { stored: false };
        } catch {
          // stale passphrase in the source: prompt and overwrite below
        }
      }
    }
    if (!source.store) throw new Error(`Passphrase source '${sourceName}' cannot store passphrases`);
    const pass = passphrase ?? (await this.getPassphrase(`Passphrase for secrets group '${group}': `, false));
    this.verifyPassphrase(group, pass);
    await source.store(group, pass, meta);
    this.setGroup(group, optIn);
    return { stored: true };
  }

  /** Stop using the group's passphrase source and remove the stored passphrase. */
  async disablePassphraseSource(group: string) {
    const meta = this.getGroup(group);
    const source = meta.passphraseSource ? this.passphraseSources.get(meta.passphraseSource) : undefined;
    if (source?.forget) await source.forget(group, meta);
    const groups = this.readGroups();
    if (groups[group]) {
      delete groups[group].passphraseSource;
      delete groups[group].passphraseRef;
      this.writeGroups(groups);
    }
    return meta.passphraseSource;
  }

  // ── group metadata ──────────────────────────────────────────────────────
  private groupsFile() {
    return path.join(this.dir, "groups.json");
  }

  readGroups(): Record<string, GroupMeta> {
    try {
      return JSON.parse(fs.readFileSync(this.groupsFile(), "utf8")).groups || {};
    } catch {
      return {};
    }
  }

  getGroup(group: string): GroupMeta {
    return this.readGroups()[group] || { unlock: "session" };
  }

  setGroup(group: string, meta: Partial<GroupMeta>) {
    VaultProvider.validateGroup(group);
    const groups = this.readGroups();
    groups[group] = { ...(groups[group] || { unlock: "session" }), ...meta };
    this.writeGroups(groups);
  }

  /** Mark entries public (never redacted) or sensitive again. Returns the group's public list. */
  setPublic(group: string, names: string[], isPublic: boolean) {
    const current = new Set(this.getGroup(group).public || []);
    for (const n of names) isPublic ? current.add(n) : current.delete(n);
    const list = [...current].sort();
    this.setGroup(group, { public: list.length ? list : undefined });
    return list;
  }

  private writeGroups(groups: Record<string, GroupMeta>) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.groupsFile(), JSON.stringify({ groups }, null, 2));
  }

  groupFile(group: string) {
    VaultProvider.validateGroup(group);
    return path.join(this.dir, "vault", `${group}.enc`);
  }

  /** Does the group exist on disk (locked or not)? */
  hasGroup(group: string): boolean {
    return this.readEnvelope(group) !== undefined;
  }

  listGroups(): string[] {
    const names = new Set(Object.keys(this.readGroups()));
    try {
      for (const f of fs.readdirSync(path.join(this.dir, "vault"))) {
        if (f.endsWith(".enc")) names.add(f.slice(0, -4));
      }
    } catch {
      // no vault yet
    }
    return [...names].sort();
  }

  // ── keys / unlock ───────────────────────────────────────────────────────
  private readEnvelope(group: string): Envelope | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.groupFile(group), "utf8"));
    } catch {
      return undefined;
    }
  }

  /** Returns the group's derived key, prompting (or using the session cache) as needed. */
  private async keyFor(group: string, env: Envelope, options?: ResolveOptions): Promise<Buffer> {
    const meta = this.getGroup(group);
    const cached = this.keys.get(group) || (meta.unlock === "session" ? this.session.getKey(group) : undefined);
    if (cached) {
      try {
        decryptWithKey(cached, env);
        this.keys.set(group, cached);
        return cached;
      } catch {
        this.keys.delete(group);
      }
    }
    let key: Buffer | undefined;
    // Opt-in passphrase source (e.g. OS keychain). A missing / wrong stored
    // passphrase falls through to the normal prompt.
    const source = meta.passphraseSource ? this.passphraseSources.get(meta.passphraseSource) : undefined;
    if (source) {
      try {
        const stored = await source.get(group, meta);
        if (stored) {
          const candidate = keyForEnvelope(stored, env);
          decryptWithKey(candidate, env);
          key = candidate;
        }
      } catch {
        process.stderr.write(
          `⚠️  Passphrase from '${source.name}' did not unlock group '${group}'; falling back to prompt\n`
        );
      }
    }
    // Batch unlock (unlockMany): try the passphrase just typed for the previous group before prompting again.
    if (!key && this.reusePassphrase !== undefined && this.reusePassphrase !== "") {
      try {
        const candidate = keyForEnvelope(this.reusePassphrase, env);
        decryptWithKey(candidate, env);
        key = candidate;
      } catch {
        // different passphrase: prompt below
      }
    }
    if (!key) {
      const why = options?.reason ? ` (${options.reason})` : "";
      // Re-prompt on a typo when the passphrase is typed interactively; an env-provided one would just fail again.
      const maxTries = process.env.KNOWHOW_VAULT_PASSPHRASE ? 1 : VaultProvider.MAX_PASSPHRASE_TRIES;
      for (let attempt = 1; !key; attempt++) {
        const pass = await this.getPassphrase(`Passphrase for secrets group '${group}'${why}: `, false);
        const candidate = keyForEnvelope(pass, env);
        try {
          decryptWithKey(candidate, env); // throws on wrong passphrase
        } catch (error) {
          if (attempt >= maxTries) {
            throw new Error(
              `Wrong passphrase for secrets group '${group}' (${(error as Error).message}). ` +
                `If you forgot it, see 'knowhow secrets --help' (rekey / reset the group).`
            );
          }
          process.stderr.write(`Wrong passphrase for secrets group '${group}', try again (${attempt}/${maxTries}).\n`);
          continue;
        }
        key = candidate;
        if (this.reusePassphrase !== undefined) this.reusePassphrase = pass;
      }
    }
    if (meta.unlock === "session") {
      this.keys.set(group, key);
      this.session.putKey(group, key);
    }
    return key;
  }

  private reusePassphrase: string | undefined;

  /**
   * Unlock several groups, prompting once when they share a passphrase (a different one is asked for separately).
   * Never throws for a group that fails: returns it in `failed` with the reason.
   */
  async unlockMany(groups: string[], options?: ResolveOptions) {
    const failed: { group: string; error: string }[] = [];
    this.reusePassphrase = "";
    try {
      for (const group of groups) {
        try {
          await this.unlock(group, options);
        } catch (err: any) {
          failed.push({ group, error: String(err?.message || err) });
        }
      }
    } finally {
      this.reusePassphrase = undefined;
    }
    return failed;
  }

  async unlock(group = DEFAULT_GROUP, options?: ResolveOptions) {
    const env = this.readEnvelope(group);
    if (!env) throw new Error(`Secrets group '${group}' does not exist`);
    await this.keyFor(group, env, options);
  }

  /** Forget in-process keys and the inherited session. */
  lock() {
    this.keys.clear();
    this.session.clear();
  }

  async readGroup(group: string, options?: ResolveOptions): Promise<Record<string, string>> {
    const env = this.readEnvelope(group);
    if (!env) return {};
    const key = await this.keyFor(group, env, options);
    const values = JSON.parse(decryptWithKey(key, env));
    this.notifyRead(group, values);
    return values;
  }

  private notifyRead(group: string, values: Record<string, string>) {
    try {
      this.onRead?.(group, values);
    } catch {
      // best effort
    }
  }

  /**
   * Read a group ONLY if it is already unlocked in this process or in the
   * inherited session (session groups). Never prompts and never consults
   * passphrase sources; returns undefined when locked. `always` groups are
   * only readable when unlocked in this process.
   */
  readGroupIfUnlocked(group: string): Record<string, string> | undefined {
    const env = this.readEnvelope(group);
    if (!env) return undefined;
    const meta = this.getGroup(group);
    const key = this.keys.get(group) || (meta.unlock === "session" ? this.session.getKey(group) : undefined);
    if (!key) return undefined;
    try {
      const values = JSON.parse(decryptWithKey(key, env));
      this.notifyRead(group, values);
      return values;
    } catch {
      return undefined;
    }
  }

  /** Values of every group that is already unlocked (see readGroupIfUnlocked). Never prompts. */
  readUnlockedGroups(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    for (const group of this.listGroups()) {
      const values = this.readGroupIfUnlocked(group);
      if (values) out[group] = values;
    }
    return out;
  }

  /**
   * Find `name` in already-unlocked groups without prompting. Groups listed in
   * `preferGroups` are searched first. Returns the value and its reference.
   */
  findUnlocked(name: string, preferGroups: string[] = []): { value: string; ref: string } | undefined {
    const groups = [...new Set([...preferGroups, ...this.listGroups()])];
    for (const group of groups) {
      const values = this.readGroupIfUnlocked(group);
      const value = values?.[name];
      if (typeof value === "string" && value !== "") return { value, ref: `vault://${group}/${name}` };
    }
    return undefined;
  }

  async writeGroup(group: string, values: Record<string, string>) {
    let env = this.readEnvelope(group);
    let key: Buffer;
    let salt: Buffer;
    if (env) {
      key = await this.keyFor(group, env);
      salt = Buffer.from(env.salt, "base64");
    } else {
      salt = crypto.randomBytes(16);
      const pass = await this.getPassphrase(`New passphrase for secrets group '${group}': `, true);
      key = deriveKey(pass, salt);
      if (this.getGroup(group).unlock === "session") {
        this.keys.set(group, key);
        this.session.putKey(group, key);
      }
    }
    const params = env ? { N: env.N, r: env.r, p: env.p } : KDF_PARAMS;
    env = encryptWithKey(key, salt, JSON.stringify(values), params);
    if (!this.readGroups()[group]) this.setGroup(group, {});
    writeFileAtomic(this.groupFile(group), JSON.stringify(env));
  }

  /**
   * Create an empty group with `passphrase` (prompts for a new one, with confirmation, when omitted) and leave it
   * unlocked for this process / session. No-op when the group already exists.
   */
  async createGroup(group: string, passphrase?: string, meta: Partial<GroupMeta> = {}) {
    VaultProvider.validateGroup(group);
    if (this.readEnvelope(group)) return false;
    const prompted = passphrase === undefined;
    const pass = passphrase ?? (await this.getPassphrase(`New passphrase for secrets group '${group}': `, true));
    if (!pass) throw new Error("Empty passphrase");
    const salt = crypto.randomBytes(16);
    const key = deriveKey(pass, salt, KDF_PARAMS);
    this.setGroup(group, meta);
    writeFileAtomic(this.groupFile(group), JSON.stringify(encryptWithKey(key, salt, JSON.stringify({}), KDF_PARAMS)));
    // A freshly prompted passphrase is remembered by the requested source (e.g. the OS keychain); if that fails the
    // group must not claim a source that does not hold its passphrase.
    const source = prompted && meta.passphraseSource ? this.passphraseSources.get(meta.passphraseSource) : undefined;
    if (prompted && meta.passphraseSource) {
      try {
        if (!source?.store) throw new Error("source cannot store passphrases");
        await source.store(group, pass, this.getGroup(group));
      } catch {
        const groups = this.readGroups();
        if (groups[group]) {
          delete groups[group].passphraseSource;
          this.writeGroups(groups);
        }
      }
    }
    if (this.getGroup(group).unlock === "session") {
      this.keys.set(group, key);
      this.session.putKey(group, key);
    }
    return true;
  }

  /**
   * A passphrase that a registered passphrase source (e.g. the OS keychain) holds for an existing group, verified
   * against that group. Never prompts. Used to create a new group under the same passphrase without asking.
   */
  async findSourcePassphrase(): Promise<
    { source: PassphraseSource; passphrase: string; from: string; passphraseRef?: string } | undefined
  > {
    const groups = this.readGroups();
    for (const group of this.listGroups()) {
      const meta = groups[group];
      if (!meta?.passphraseSource || meta.unlock === "always") continue;
      const source = this.passphraseSources.get(meta.passphraseSource);
      if (!source) continue;
      try {
        const passphrase = await source.get(group, meta);
        if (!passphrase) continue;
        this.verifyPassphrase(group, passphrase);
        return { source, passphrase, from: group, passphraseRef: meta.passphraseRef };
      } catch {
        // stale / unavailable: try the next group
      }
    }
    return undefined;
  }

  /** True when the group can be unlocked without a prompt (already unlocked, or a registered source supplies it). */
  hasUsablePassphraseSource(group: string): boolean {
    const meta = this.getGroup(group);
    return !!meta.passphraseSource && this.passphraseSources.has(meta.passphraseSource);
  }

  /**
   * Re-encrypt a group under a new passphrase with a fresh salt and the
   * current KDF parameters (so this also upgrades old parameters).
   * Unlocks with the old passphrase first. Updates the in-process key, the
   * session cache (session groups) and the group's passphrase source.
   */
  async rekey(group: string, newPassphrase?: string) {
    const env = this.readEnvelope(group);
    if (!env) throw new Error(`Secrets group '${group}' does not exist`);
    const oldKey = await this.keyFor(group, env, { reason: "rekey: current passphrase" });
    const plaintext = decryptWithKey(oldKey, env);
    const pass = newPassphrase ?? (await this.getPassphrase(`New passphrase for secrets group '${group}': `, true));
    if (!pass) throw new Error("Empty passphrase");
    const salt = crypto.randomBytes(16);
    const key = deriveKey(pass, salt, KDF_PARAMS);
    writeFileAtomic(this.groupFile(group), JSON.stringify(encryptWithKey(key, salt, plaintext, KDF_PARAMS)));
    const meta = this.getGroup(group);
    this.keys.delete(group);
    if (meta.unlock === "session") {
      this.keys.set(group, key);
      this.session.putKey(group, key);
    }
    const source = meta.passphraseSource ? this.passphraseSources.get(meta.passphraseSource) : undefined;
    let sourceUpdated: string | undefined;
    if (source?.store) {
      try {
        await source.store(group, pass, meta);
        sourceUpdated = source.name;
      } catch (err: any) {
        // The group is already re-encrypted: never fail the rekey over the copy in the source.
        process.stderr.write(
          `⚠️  Could not update the passphrase in '${source.name}' for group '${group}': ${String(err?.message || err)}\n`
        );
      }
    } else if (meta.passphraseSource) {
      process.stderr.write(
        `⚠️  Group '${group}' uses passphrase source '${meta.passphraseSource}', which is not loaded; update it manually\n`
      );
    }
    return { group, kdf: { ...KDF_PARAMS }, sourceUpdated };
  }

  // ── CredentialProvider ──────────────────────────────────────────────────
  async resolveMany(refs: SecretRef[], options?: ResolveOptions) {
    const out: Record<string, string | undefined> = {};
    const byGroup = new Map<string, SecretRef[]>();
    for (const ref of refs) {
      const { group } = VaultProvider.parsePath(ref.path);
      byGroup.set(group, [...(byGroup.get(group) || []), ref]);
    }
    for (const [group, groupRefs] of byGroup) {
      const values = await this.readGroup(group, options);
      for (const ref of groupRefs) {
        out[ref.raw] = values[VaultProvider.parsePath(ref.path).name];
      }
    }
    return out;
  }

  async set(refPath: string, value: string) {
    const { group, name } = VaultProvider.parsePath(refPath);
    const values = await this.readGroup(group);
    values[name] = value;
    await this.writeGroup(group, values);
  }

  async setMany(group: string, entries: Record<string, string>) {
    const values = await this.readGroup(group);
    await this.writeGroup(group, { ...values, ...entries });
  }

  /** Names only, as `group/NAME`. Requires unlocking each listed group. */
  async list(prefix?: string) {
    const groups = prefix ? [VaultProvider.parsePath(prefix).group] : this.listGroups();
    const names: string[] = [];
    for (const group of groups) {
      if (!this.readEnvelope(group)) continue;
      for (const name of Object.keys(await this.readGroup(group))) names.push(`${group}/${name}`);
    }
    return names.sort();
  }

  async delete(refPath: string) {
    const { group, name } = VaultProvider.parsePath(refPath);
    if (!this.readEnvelope(group)) return false;
    const values = await this.readGroup(group);
    if (!(name in values)) return false;
    delete values[name];
    await this.writeGroup(group, values);
    return true;
  }

  missingHint(ref: SecretRef) {
    const { group, name } = VaultProvider.parsePath(ref.path);
    return `run: knowhow secrets set ${group}/${name}`;
  }

  // ── backup ──────────────────────────────────────────────────────────────
  /** Export encrypted group envelopes as-is (never decrypted). */
  exportBundle(groups?: string[]) {
    const out: { kind: string; v: 1; groups: Record<string, { meta: GroupMeta; envelope: Envelope }> } = {
      kind: "knowhow-vault-export",
      v: 1,
      groups: {},
    };
    for (const group of groups?.length ? groups : this.listGroups()) {
      const envelope = this.readEnvelope(group);
      if (envelope) out.groups[group] = { meta: this.getGroup(group), envelope };
    }
    return out;
  }

  /**
   * Import a bundle. New groups are copied verbatim (still encrypted with the
   * exporting passphrase). Existing groups are merged (needs both passphrases).
   */
  async importBundle(bundle: ReturnType<VaultProvider["exportBundle"]>) {
    if (bundle?.kind !== "knowhow-vault-export") throw new Error("Not a knowhow vault export file");
    const result: { group: string; action: "created" | "merged"; count?: number }[] = [];
    for (const [group, { meta, envelope }] of Object.entries(bundle.groups)) {
      if (!this.readEnvelope(group)) {
        // Never carry over a passphrase-source opt-in from another machine.
        const { passphraseSource: _ignored, passphraseRef: _ignoredRef, ...portableMeta } = meta || ({ unlock: "session" } as GroupMeta);
        this.setGroup(group, portableMeta);
        writeFileAtomic(this.groupFile(group), JSON.stringify(envelope));
        result.push({ group, action: "created" });
        continue;
      }
      const pass = await this.getPassphrase(`Passphrase of the backup for group '${group}': `, false);
      const incoming = JSON.parse(decryptWithKey(keyForEnvelope(pass, envelope), envelope));
      await this.setMany(group, incoming);
      result.push({ group, action: "merged", count: Object.keys(incoming).length });
    }
    return result;
  }
}
