/**
 * Structural copies of the core secrets interfaces (see
 * @tyvm/knowhow `services/secrets`). Kept local so this module compiles and
 * runs against any knowhow version; at runtime it only touches the
 * `Secrets` service handed to it through the module context.
 */
export interface SecretRef {
  scheme: string;
  path: string;
  raw: string;
}

export interface ResolveOptions {
  reason?: string;
}

export interface CredentialProvider {
  scheme: string;
  aliases?: string[];
  resolveMany(refs: SecretRef[], options?: ResolveOptions): Promise<Record<string, string | undefined>>;
  unlock?(target?: string, options?: ResolveOptions): Promise<void>;
  set?(path: string, value: string, options?: Record<string, any>): Promise<void>;
  list?(prefix?: string): Promise<string[]>;
  delete?(path: string): Promise<boolean>;
  missingHint?(ref: SecretRef): string;
}

/** The groups.json entry of a vault group (subset). */
export interface GroupMetaLike {
  unlock?: string;
  passphraseSource?: string;
  /** Source-specific location of the passphrase, e.g. `op://Private/knowhow-vault/password`. */
  passphraseRef?: string;
}

export interface PassphraseSource {
  name: string;
  get(group: string, meta?: GroupMetaLike): Promise<string | undefined>;
  store?(group: string, passphrase: string, meta?: GroupMetaLike): Promise<void>;
  forget?(group: string, meta?: GroupMetaLike): Promise<void>;
}

/** The subset of core's SecretsService used by this module. */
export interface SecretsLike {
  register(provider: CredentialProvider): unknown;
  getProvider(scheme: string): CredentialProvider | undefined;
  registerPassphraseSource?(source: PassphraseSource): unknown;
  vault?: {
    listGroups(): string[];
    getGroup(group: string): { unlock: string; passphraseSource?: string; passphraseRef?: string };
    enablePassphraseSource?(
      group: string,
      source: string,
      passphrase?: string,
      options?: { passphraseRef?: string }
    ): Promise<{ stored: boolean } | void>;
    disablePassphraseSource?(group: string): Promise<string | undefined>;
    getPassphraseSource?(name: string): PassphraseSource | undefined;
  };
}
