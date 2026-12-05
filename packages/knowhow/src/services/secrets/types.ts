/**
 * Secret references and credential providers.
 *
 * A secret reference is a string such as:
 *   - `env://OPENAI_API_KEY`          → read from the current process environment
 *   - `file:///abs/path/token.txt`    → read (trimmed) from a file
 *   - `vault://api_keys/OPENAI_API_KEY` (alias `secret://…`) → read from the
 *     local encrypted vault (~/.knowhow/secrets/vault.enc)
 *
 * Anything that is not a reference with a registered scheme is passed through
 * unchanged, so plain literal values keep working.
 */
export interface SecretRef {
  /** Scheme without `://`, lower-cased, e.g. "vault" */
  scheme: string;
  /** Everything after `scheme://` */
  path: string;
  /** The original string */
  raw: string;
}

export interface ResolveOptions {
  /** Human readable reason shown in unlock prompts, e.g. "MCP server 'github'" */
  reason?: string;
}

export interface CredentialProvider {
  /** Primary scheme (e.g. "vault") */
  scheme: string;
  /** Additional schemes handled by this provider (e.g. ["secret"]) */
  aliases?: string[];
  /**
   * Resolve a batch of references. Returns a map keyed by `ref.raw`.
   * Missing values should be `undefined` (the service raises a MissingSecretError).
   */
  resolveMany(
    refs: SecretRef[],
    options?: ResolveOptions
  ): Promise<Record<string, string | undefined>>;
  /** Optional explicit unlock (e.g. prompt for a passphrase) */
  unlock?(target?: string, options?: ResolveOptions): Promise<void>;
  /** Store a value at the given path (provider specific, e.g. "group/name") */
  set?(path: string, value: string, options?: Record<string, any>): Promise<void>;
  /** List names (never values) */
  list?(prefix?: string): Promise<string[]>;
  /** Delete a value */
  delete?(path: string): Promise<boolean>;
  /** Hint shown when a reference cannot be resolved */
  missingHint?(ref: SecretRef): string;
}

export class MissingSecretError extends Error {
  constructor(public ref: SecretRef, hint?: string) {
    super(`Missing secret ${ref.raw}${hint ? ` — ${hint}` : ""}`);
    this.name = "MissingSecretError";
  }
}
