/**
 * Shared secret-detection rules (ported from scripts/scan-staged-secrets.mjs).
 * Used by the live SecretRedactor and by `knowhow secrets audit`.
 */
export const MIN_SECRET_LENGTH = 8;

export const SENSITIVE_ENV_NAME =
  /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_?SECRET)(?:$|_)/i;

export const PLACEHOLDER_VALUE =
  /^(?:true|false|null|undefined|none|changeme|example|placeholder|redacted|test|dummy|your[_-].*|\*+)$/i;

// `\b` treats `-`, `_`, `+` and `/` as word boundaries, so token prefixes such
// as `hf_` or `sk-` would match inside base64 blobs. Require the token not be
// embedded in a longer run of base64/base64url characters on either side.
const NOT_AFTER_BLOB = String.raw`(?<![A-Za-z0-9_+/-])`;
const NOT_BEFORE_BLOB = String.raw`(?![A-Za-z0-9_+/-])`;
const token = (body: string) => new RegExp(`${NOT_AFTER_BLOB}(?:${body})${NOT_BEFORE_BLOB}`, "g");

export interface TokenPattern {
  /** Short label used in `[REDACTED:<label>]` */
  label: string;
  /** Human readable rule name */
  rule: string;
  pattern: RegExp;
}

export const TOKEN_PATTERNS: TokenPattern[] = [
  {
    label: "anthropic-key",
    rule: "Anthropic API key",
    pattern: token(String.raw`sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{40,}`),
  },
  {
    label: "openai-key",
    rule: "OpenAI API key",
    pattern: token(String.raw`sk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}`),
  },
  { label: "hf-token", rule: "Hugging Face token", pattern: token(String.raw`hf_[A-Za-z0-9]{30,}`) },
  {
    label: "github-token",
    rule: "GitHub token",
    pattern: token(String.raw`gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}`),
  },
  { label: "aws-access-key", rule: "AWS access key", pattern: token(String.raw`(?:AKIA|ASIA)[A-Z0-9]{16}`) },
  {
    label: "private-key",
    rule: "private key",
    pattern:
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|$)/g,
  },
];

/** True when `value` looks like a real secret worth tracking (length + placeholder filter). */
export function isSecretCandidate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const v = value.trim();
  return v.length >= MIN_SECRET_LENGTH && !PLACEHOLDER_VALUE.test(v);
}

/** Sensitive-looking env entries (name matches SENSITIVE_ENV_NAME and value passes the filter). */
export function sensitiveEnvironment(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env) {
  return Object.entries(env)
    .filter(([name, value]) => SENSITIVE_ENV_NAME.test(name) && isSecretCandidate(value))
    .map(([name, value]) => ({ name, value: (value as string).trim() }));
}

/** Parse `export NAME=value` / `NAME=value` lines (e.g. ~/.bashrc, .env). Quotes are stripped. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]] = value;
  }
  return out;
}

/** Names that usually hold credentials even without a SENSITIVE_ENV_NAME suffix (PRIV_KEY, *_JWT, *_RPC…). */
export const LIKELY_SECRET_NAME = /(?:^|_)(?:KEY|PRIV|JWT|RPC|AUTH|CRED|CREDENTIALS|PASS|PAT|SESSION|COOKIE|DSN)(?:$|_)/i;

/** Names that are never secrets (paths, shell settings). */
const NEVER_SECRET_NAME = /^(?:PATH|GOPATH|GOROOT|HOME|SHELL|TERM|EDITOR|VISUAL|PAGER|LANG|LC_\w+|PS[1-4]|FZF_\w+|NVM_DIR|PYENV_ROOT|JAVA_HOME|ANDROID_HOME|MANPATH|CDPATH|HISTSIZE|HISTFILESIZE)$/;

/** URL with credentials or a long opaque token in it (e.g. https://rpc.example/v2/<key>, https://user:pass@host). */
function urlCarriesSecret(value: string) {
  try {
    const u = new URL(value);
    if (u.password || u.username) return true;
    const parts = [...u.pathname.split("/"), ...[...u.searchParams.values()]];
    return parts.some((p) => /^[A-Za-z0-9_\-]{20,}$/.test(p) && /\d/.test(p) && /[A-Za-z]/.test(p));
  } catch {
    return false;
  }
}

/**
 * Why a value is plainly public (an email, a URL or host without credentials,
 * a 0x address), or undefined. Deliberately narrow: used for vault values,
 * where anything else (passphrases, mnemonics, opaque ids) stays secret.
 */
export function publicValueReason(value: string): string | undefined {
  const v = (value || "").trim();
  if (/^[^@\s:/]+@[^@\s:/]+\.[a-z]{2,}$/i.test(v)) return "email";
  if (/^0x[0-9a-fA-F]{40}$/.test(v)) return "public address";
  if (/^https?:\/\/\S+$/i.test(v)) return urlCarriesSecret(v) ? undefined : "url";
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?$/i.test(v) && !/\d{6,}/.test(v)) return "hostname";
  return undefined;
}

/**
 * Classify an env-file entry (e.g. from ~/.bashrc) as a secret worth tracking.
 * Paths, shell settings, plain URLs/hosts, public addresses, emails and
 * commands are excluded; URLs that embed a key are included.
 */
export function classifyEnvEntry(name: string, value: string): { secret: boolean; reason: string } {
  const v = (value || "").trim();
  if (!isSecretCandidate(v)) return { secret: false, reason: "short/placeholder" };
  if (NEVER_SECRET_NAME.test(name)) return { secret: false, reason: "shell setting" };
  if (/^\$|\$\{?[A-Za-z_]/.test(v) && v.length < 64) return { secret: false, reason: "references other vars" };
  if (/^(?:~|\.{0,2}\/)/.test(v) || /^[^:\s]*\/[^:\s]*(?::[^:\s]*\/[^:\s]*)+$/.test(v)) return { secret: false, reason: "path" };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    return urlCarriesSecret(v) ? { secret: true, reason: "url with credentials/token" } : { secret: false, reason: "url" };
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(v)) return { secret: false, reason: "public address" };
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return { secret: false, reason: "email" };
  if (/\s/.test(v) && !/^-----BEGIN /.test(v)) return { secret: false, reason: "command/text" };
  if (/^[\w.-]+\.[a-z]{2,}(?::\d+)?$/i.test(v) && !/\d{6,}/.test(v)) return { secret: false, reason: "hostname" };
  if (SENSITIVE_ENV_NAME.test(name) || LIKELY_SECRET_NAME.test(name)) return { secret: true, reason: "name" };
  // Unknown name: track opaque, high-variety values only.
  const opaque = v.length >= 16 && /\d/.test(v) && /[A-Za-z]/.test(v) && new Set(v).size >= 10;
  return opaque ? { secret: true, reason: "opaque value" } : { secret: false, reason: "not secret-looking" };
}
