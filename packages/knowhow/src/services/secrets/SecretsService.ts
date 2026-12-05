import { CredentialProvider, MissingSecretError, ResolveOptions, SecretRef } from "./types";
import { EnvProvider } from "./providers/EnvProvider";
import { FileProvider } from "./providers/FileProvider";
import { PassphraseSource, VaultProvider, VaultProviderOptions } from "./providers/VaultProvider";
import { SecretRedactor, getDefaultRedactor } from "./Redactor";

const REF_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.+)$/;

/**
 * Resolves secret references (`env://`, `file://`, `vault://`, `secret://`,
 * plus any scheme registered by modules, e.g. `op://`, `keychain://`).
 * Values are resolved in memory only: never written to process.env or config.
 * Non-reference strings (including unknown schemes like https://) pass through.
 */
export class SecretsService {
  private providers = new Map<string, CredentialProvider>();
  readonly vault: VaultProvider;
  /**
   * Redacts known secret values from anything shown to models, logs, saved
   * sessions and remote sync. Every value this service resolves (and every
   * vault group it decrypts) is registered here automatically.
   */
  readonly redactor: SecretRedactor;

  constructor(
    options: {
      builtins?: boolean;
      vault?: VaultProviderOptions;
      /** Defaults to the process-wide redactor. */
      redactor?: SecretRedactor;
      /** Poll already-unlocked vault session groups into the redactor (never prompts). Enabled for the services() singleton. */
      watchUnlockedGroups?: boolean;
    } = {}
  ) {
    this.vault = new VaultProvider(options.vault);
    this.redactor = options.redactor || getDefaultRedactor();
    this.vault.onRead = (group, values) =>
      this.redactor.addGroup(group, values, { public: this.vault.getGroup(group).public });
    if (options.watchUnlockedGroups) {
      // Sub-agents inherit the vault session; pick up those values lazily
      // (throttled) so a `grep` of a vault value is redacted even if this
      // process never resolved it.
      let last = 0;
      this.redactor.addSource(() => {
        const now = Date.now();
        if (last && now - last < 30_000) return;
        last = now;
        this.vault.readUnlockedGroups(); // feeds the redactor via onRead
      });
    }
    if (options.builtins !== false) {
      this.register(new EnvProvider());
      this.register(new FileProvider());
      this.register(this.vault);
    }
  }

  register(provider: CredentialProvider) {
    for (const scheme of [provider.scheme, ...(provider.aliases || [])]) {
      this.providers.set(scheme.toLowerCase(), provider);
    }
    return this;
  }

  /** Remove a provider (all of its schemes). Built-ins can be replaced by re-registering. */
  unregister(scheme: string) {
    const provider = this.getProvider(scheme);
    if (!provider) return;
    for (const [key, value] of [...this.providers]) {
      if (value === provider) this.providers.delete(key);
    }
  }

  /** Let a module (e.g. keychain) supply vault passphrases for opted-in groups. */
  registerPassphraseSource(source: PassphraseSource) {
    this.vault.addPassphraseSource(source);
    return this;
  }

  getProvider(scheme: string) {
    return this.providers.get(scheme.toLowerCase());
  }

  listSchemes() {
    return [...this.providers.keys()].sort();
  }

  parse(value: unknown): SecretRef | undefined {
    if (typeof value !== "string") return undefined;
    const match = REF_PATTERN.exec(value.trim());
    if (!match) return undefined;
    const scheme = match[1].toLowerCase();
    if (!this.providers.has(scheme)) return undefined;
    return { scheme, path: match[2], raw: value };
  }

  isRef(value: unknown): value is string {
    return !!this.parse(value);
  }

  async resolve(value: string, options?: ResolveOptions): Promise<string>;
  async resolve(value: string | undefined, options?: ResolveOptions): Promise<string | undefined>;
  async resolve(value: string | undefined, options?: ResolveOptions) {
    if (value === undefined) return undefined;
    return (await this.resolveMany([value], options))[0];
  }

  /** Resolve a list of values, batching references per provider. */
  async resolveMany(values: string[], options?: ResolveOptions): Promise<string[]> {
    const refs = values.map((v) => this.parse(v));
    const groups = new Map<CredentialProvider, SecretRef[]>();
    for (const ref of refs) {
      if (!ref) continue;
      const provider = this.providers.get(ref.scheme)!;
      groups.set(provider, [...(groups.get(provider) || []), ref]);
    }
    const resolved: Record<string, string | undefined> = {};
    for (const [provider, providerRefs] of groups) {
      Object.assign(resolved, await provider.resolveMany(providerRefs, options));
    }
    return values.map((value, i) => {
      const ref = refs[i];
      if (!ref) return value;
      const out = resolved[ref.raw];
      if (out === undefined) {
        const provider = this.providers.get(ref.scheme)!;
        throw new MissingSecretError(ref, provider.missingHint?.(ref));
      }
      this.redactor.add(ref.raw.trim(), out);
      return out;
    });
  }

  /** Resolve every value of a record (e.g. an MCP `env` block). */
  async resolveRecord<T extends Record<string, string | undefined>>(
    record: T | undefined,
    options?: ResolveOptions
  ): Promise<Record<string, string>> {
    if (!record) return {};
    const entries = Object.entries(record).filter(([, v]) => typeof v === "string") as [string, string][];
    const values = await this.resolveMany(entries.map(([, v]) => v), options);
    return Object.fromEntries(entries.map(([k], i) => [k, values[i]]));
  }

  async unlock(target: string, options?: ResolveOptions) {
    const ref = this.parse(target);
    if (ref) {
      const provider = this.providers.get(ref.scheme)!;
      return provider.unlock?.(ref.path, options);
    }
    // Plain group name → vault group
    return this.vault.unlock(target, options);
  }
}
