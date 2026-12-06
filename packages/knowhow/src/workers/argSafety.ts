/**
 * Validation for identifier-like tool arguments that end up in argv (as positionals or option values) or in
 * filesystem paths (e.g. .knowhow/processes/agents/<taskId>). Prevents option injection ("-x", "--foo") and
 * path traversal ("../../x", "a/b", NUL) without needing any shell quoting.
 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@+=-]*$/;
// model names like "gpt-4o", "anthropic/claude-3.5", "models/gemini-2.0" legitimately contain "/"
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@+=/-]*$/;

export function assertSafeId(label: string, value: unknown, opts: { slash?: boolean; max?: number } = {}) {
  if (value === undefined || value === null) return;
  const max = opts.max ?? 200;
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters`);
  }
  const re = opts.slash ? SAFE_MODEL : SAFE_ID;
  if (!re.test(value) || value.includes("..")) {
    throw new Error(
      `${label} contains unsupported characters (allowed: letters, digits and . _ : @ + = -${opts.slash ? " /" : ""}; must not start with '-' or contain '..')`
    );
  }
}
