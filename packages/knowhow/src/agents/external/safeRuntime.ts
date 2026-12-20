/**
 * Hardened defaults for EXPLICIT external-runtime starts (a user/worker
 * selected `claude-code` / `codex` for a child task). Agents defined in
 * knowhow.json keep their configured behavior; only launches that opt into
 * `safe: true` get these rules. Pure helpers, unit tested without real CLIs.
 *
 * Rules:
 *  - never auto-approve: no bypassPermissions / allow_always, unsupported
 *    approvals are rejected;
 *  - caller-supplied args cannot re-enable bypass flags or change the
 *    permission mode behind our back;
 *  - the child gets an allowlisted environment (no inherited platform secrets);
 *    explicit `env` from project config is NOT honored for safe starts;
 *  - no ambient Knowhow MCP bridge unless explicitly requested by the trusted
 *    launcher.
 */

/** Claude permission modes that never auto-approve everything. */
export const SAFE_CLAUDE_PERMISSION_MODES = ["default", "acceptEdits", "plan", "dontAsk"] as const;
/** Default for a safe Claude start: edits inside the workspace, everything else needs approval (denied headless). */
export const SAFE_CLAUDE_PERMISSION_MODE = "acceptEdits";
/** Default ACP approval policy for safe starts: deny approvals we cannot attribute. */
export const SAFE_ACP_PERMISSION_POLICY = "reject";

const DANGEROUS_CLAUDE_FLAGS = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--permission-mode",
  "--settings",
  "--setting-sources",
  "--add-dir",
  "--mcp-config",
  "--plugin-dir",
  "--permission-prompt-tool",
];

const DANGEROUS_ACP_ARG_PATTERNS = [
  /dangerously/i,
  /bypass/i,
  /^--?sandbox/i,
  /danger-full-access/i,
  /approval[-_ ]?policy/i,
  /^-c$/,
  /^--config/,
];

/** Env var names (exact) always kept for the child. */
const ENV_ALLOW = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TZ", "TMPDIR", "TEMP", "TMP",
  "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE",
  // selected per-binding profile locations (opaque paths chosen by the trusted launcher)
  "CODEX_HOME", "CLAUDE_CONFIG_DIR",
  "KNOWHOW_CLAUDE_BIN",
]);
const ENV_ALLOW_PREFIXES = ["LC_", "XDG_"];

/** Build an allowlisted child env. `extra` are trusted launcher-provided vars (never project config). */
export function buildSafeEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (ENV_ALLOW.has(k) || ENV_ALLOW_PREFIXES.some((p) => k.startsWith(p))) env[k] = v;
  }
  return { ...env, ...extra };
}

/** Throw if a safe start asks for a permission mode that auto-approves everything. */
export function assertSafeClaudePermissionMode(mode?: string): string {
  const m = mode ?? SAFE_CLAUDE_PERMISSION_MODE;
  if (!(SAFE_CLAUDE_PERMISSION_MODES as readonly string[]).includes(m)) {
    throw new Error(
      `Permission mode "${m}" is not allowed for an explicitly selected runtime. Allowed: ${SAFE_CLAUDE_PERMISSION_MODES.join(", ")}.`
    );
  }
  return m;
}

/** Throw when extra Claude args would weaken a safe start. */
export function assertSafeClaudeExtraArgs(args: string[] = []): void {
  for (const a of args) {
    const flag = String(a).split("=")[0];
    if (DANGEROUS_CLAUDE_FLAGS.includes(flag)) {
      throw new Error(`Argument "${flag}" is not allowed for an explicitly selected runtime.`);
    }
  }
}

/** Throw when extra ACP args would weaken a safe start (e.g. sandbox/approval overrides). */
export function assertSafeAcpArgs(args: string[] = []): void {
  for (const a of args) {
    if (DANGEROUS_ACP_ARG_PATTERNS.some((re) => re.test(String(a)))) {
      throw new Error(`Argument "${a}" is not allowed for an explicitly selected runtime.`);
    }
  }
}

/** Throw unless the ACP approval policy denies/never auto-approves. */
export function assertSafeAcpPolicy(policy?: string): "reject" | "allow" {
  const p = policy ?? SAFE_ACP_PERMISSION_POLICY;
  if (p === "reject" || p === "deny" || p === "plan") return "reject";
  throw new Error(
    `Approval policy "${p}" is not allowed for an explicitly selected runtime; unsupported approvals are rejected.`
  );
}
