import type { SecretsService } from "./SecretsService";

export interface ResolveSecretValueOptions {
  /**
   * Explicit value or reference from config (e.g. `vault://tools/GOOGLE_SEARCH_API_KEY`,
   * `env://MY_KEY`, or a literal). Wins over everything else when set.
   */
  ref?: string;
  /** Vault groups to search first for `vault://<group>/<NAME>` (already-unlocked groups only). */
  groups?: string[];
  /** Search already-unlocked vault groups when env has nothing (default true). Never prompts. */
  vault?: boolean;
  /** Reason shown if resolving `ref` needs an unlock prompt. */
  reason?: string;
  /** Secrets service (default: services().Secrets) */
  secrets?: SecretsService;
  /** Env source (default process.env) */
  env?: Record<string, string | undefined>;
}

export interface ResolvedSecretValue {
  value: string;
  /** Where it came from: the config ref, `env://NAME` or `vault://group/NAME` */
  source: string;
}

function defaultSecrets(): SecretsService | undefined {
  try {
    // Lazy: avoids a require cycle (services() imports most of the codebase).
    return require("../index").services().Secrets;
  } catch {
    return undefined;
  }
}

/**
 * Look up a credential the same way model providers do, for code paths that
 * used to read `process.env` directly. Order:
 *   1. `opts.ref` (config value; secret references are resolved, literals pass through)
 *   2. `process.env[NAME]` for each name, in order
 *   3. `vault://<group>/<NAME>` in groups that are ALREADY unlocked (session
 *      cache / this process). Never prompts and never touches `always` groups
 *      that aren't unlocked in-process.
 * Returns undefined when nothing is found (callers keep their old error).
 * The value is never written to process.env. It is registered with the
 * secret redactor so it can't leak into transcripts by accident.
 */
export async function resolveSecretValueWithSource(
  names: string | string[],
  opts: ResolveSecretValueOptions = {}
): Promise<ResolvedSecretValue | undefined> {
  const list = Array.isArray(names) ? names : [names];
  const env = opts.env || process.env;
  const secrets = opts.secrets || defaultSecrets();

  if (opts.ref) {
    if (secrets?.isRef(opts.ref)) {
      const value = await secrets.resolve(opts.ref, { reason: opts.reason });
      return value ? { value, source: opts.ref } : undefined;
    }
    secrets?.redactor.add(`config:${list[0]}`, opts.ref);
    return { value: opts.ref, source: "config" };
  }

  for (const name of list) {
    const value = env[name];
    if (value) {
      secrets?.redactor.add(`env://${name}`, value);
      return { value, source: `env://${name}` };
    }
  }

  if (secrets && opts.vault !== false) {
    for (const name of list) {
      const found = secrets.vault.findUnlocked(name, opts.groups);
      if (found) {
        secrets.redactor.add(found.ref, found.value);
        return { value: found.value, source: found.ref };
      }
    }
  }
  return undefined;
}

/** {@link resolveSecretValueWithSource}, returning just the value. */
export async function resolveSecretValue(names: string | string[], opts: ResolveSecretValueOptions = {}) {
  return (await resolveSecretValueWithSource(names, opts))?.value;
}
