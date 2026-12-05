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

export interface PassphraseSource {
  name: string;
  get(group: string): Promise<string | undefined>;
  store?(group: string, passphrase: string): Promise<void>;
  forget?(group: string): Promise<void>;
}

/** The subset of core's SecretsService used by this module. */
export interface SecretsLike {
  register(provider: CredentialProvider): unknown;
  getProvider(scheme: string): CredentialProvider | undefined;
  registerPassphraseSource?(source: PassphraseSource): unknown;
  vault?: {
    listGroups(): string[];
    getGroup(group: string): { unlock: string; passphraseSource?: string };
    enablePassphraseSource?(group: string, source: string, passphrase?: string): Promise<void>;
    disablePassphraseSource?(group: string): Promise<string | undefined>;
    getPassphraseSource?(name: string): PassphraseSource | undefined;
  };
}
