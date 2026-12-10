import type { KnowhowRemote } from "../types";
import { Command } from "commander";
import { getConfig } from "../config";
import { getActiveRemote, getJwtRef, getRemoteByName } from "../remotes";
import { exchangeAvailablePublicKeyJwt } from "../auth/keyAuth";
import { getOrgIdForApi } from "../auth/environmentAuth";
import { loadJwtForRemote, loadJwtFromRef, sanitizeJwt } from "../auth/jwtStore";
import { VaultLockedError, jwtRefForRemoteName, parseVaultRef } from "../auth/jwtVault";
import { formatClaims, summarizeJwt } from "../auth/claims";
import { SCOPE_EXIT, ScopeCommandError, addScopeSubcommands, runScopedTokenRequest, wrapError } from "./authScopes";

/** Exit codes scripts (scripts/jwt.sh) can rely on. */
export const AUTH_EXIT = { OK: 0, ERROR: 1, LOCKED: 3, NOT_LOGGED_IN: 4, EXPIRED: 5, APPROVAL_REQUIRED: 6, DENIED: 7, TIMEOUT: 8 } as const;

class AuthError extends Error {
  constructor(message: string, public code: number) {
    super(message);
  }
}

export interface ResolvedToken {
  jwt: string;
  source: string;
}

/**
 * Resolve the login token for `--remote` / `--ref`.
 * Order: explicit --ref, then KNOWHOW_JWT (only when no --remote/--ref was asked for), then the remote's vault ref.
 * `prod` is an alias for the built-in `origin` remote.
 */
export async function resolveAuthToken(opts: { remote?: string; ref?: string; identity?: boolean }): Promise<ResolvedToken> {
  if (opts.identity) return mintIdentityToken(opts.remote);
  let ref = opts.ref;
  let label = opts.ref ?? "";
  let remote: KnowhowRemote | undefined;
  if (ref && !parseVaultRef(ref)) throw new AuthError(`--ref must be a vault://group/NAME reference, got '${ref}'`, AUTH_EXIT.ERROR);

  if (!ref) {
    if (!opts.remote && process.env.KNOWHOW_JWT) {
      return { jwt: sanitizeJwt(process.env.KNOWHOW_JWT), source: "KNOWHOW_JWT" };
    }
    const config = await getConfig();
    const requested = opts.remote === "prod" ? "origin" : opts.remote;
    const name = requested ?? config.activeRemote ?? "origin";
    remote = getRemoteByName(config, name);
    // Known remote: server+org scoped entry (legacy JWT_<NAME> only when its org matches).
    // Unknown remote name: allow a bare vault entry (e.g. `personal` → vault://knowhow/JWT_PERSONAL).
    ref = remote ? getJwtRef(remote) : jwtRefForRemoteName(name);
    label = `${name} (${ref})`;
  }

  let jwt: string;
  try {
    if (!opts.ref && remote) {
      const loaded = await loadJwtForRemote(remote);
      jwt = loaded.jwt;
      if (loaded.ref !== ref) label = `${label.replace(/ \(.*\)$/, "")} (${loaded.ref})`;
      ref = loaded.ref;
    } else {
      jwt = await loadJwtFromRef(ref);
    }
  } catch (err) {
    if (err instanceof VaultLockedError) throw new AuthError(err.message, AUTH_EXIT.LOCKED);
    throw err;
  }
  if (!jwt) {
    throw new AuthError(
      `Not logged in: no token in ${ref}. Run \`knowhow login${opts.remote ? ` --remote ${opts.remote}` : ""}\`.`,
      AUTH_EXIT.NOT_LOGGED_IN
    );
  }
  return { jwt, source: label || ref };
}

/**
 * Unattended machines (cloud host machines) have no vault and no login token: the registered Ed25519 identity mints a
 * short-lived JWT on demand. Nothing is written anywhere.
 */
async function mintIdentityToken(remoteName?: string): Promise<ResolvedToken> {
  const config = await getConfig();
  const requested = remoteName === "prod" ? "origin" : remoteName;
  const remote = (requested && getRemoteByName(config, requested)) || getActiveRemote(config);
  const orgId = getOrgIdForApi(config, remote.apiUrl);
  if (!orgId) {
    throw new AuthError(`No organization is configured for ${remote.name}; cannot mint a token from the CLI identity.`, AUTH_EXIT.NOT_LOGGED_IN);
  }
  try {
    const jwt = await exchangeAvailablePublicKeyJwt(orgId, remote.apiUrl, config.cliIdentityPath);
    return { jwt, source: `CLI identity (${remote.name})` };
  } catch (err) {
    throw new AuthError(`Could not mint a token from the CLI identity: ${(err as Error).message}`, AUTH_EXIT.NOT_LOGGED_IN);
  }
}

export function fail(err: unknown): never {
  const e = err as AuthError;
  // Approval details were already printed to stderr by the request flow.
  if (e instanceof ScopeCommandError && e.code === SCOPE_EXIT.APPROVAL_REQUIRED) process.exit(e.code);
  console.error(`✗ ${e?.message || err}`);
  process.exit(typeof e?.code === "number" ? e.code : AUTH_EXIT.ERROR);
}

export function addAuthCommand(program: Command): void {
  const auth = program.command("auth").description("Inspect the stored login token (agents / scripts)");

  auth
    .command("token")
    .description("Print the login JWT (stdout only, nothing else) for use as KNOWHOW_JWT=$(knowhow auth token)")
    .option("--remote <name>", "Remote / org entry: dev, prod, local, <name> (default: active remote)")
    .option("--ref <ref>", "Read this vault reference instead (e.g. vault://knowhow/JWT_PERSONAL)")
    .option("--claims", "Print the token's claims (org, user, scopes, expiry) instead; never the token")
    .option("--identity", "Mint a fresh short-lived token from the registered CLI identity (no vault; unattended machines)")
    .option("--allow-expired", "Print the token even when it is expired")
    .option("--scope <scope>", "Request a new token with this scope (repeatable / comma-separated; org:<name> for org bundles)", (v: string, p: string[] = []) => [...p, v])
    .option("--spend-limit <usd>", "Spend limit in USD for the new token (with --scope)")
    .option("--ttl <duration>", "Lifetime of the new token, e.g. 30m, 2h (with --scope)")
    .option("--reason <text>", "Why the scopes are needed (shown to approvers)")
    .option("--wait", "When approval is required, poll until approved / denied / timeout")
    .option("--wait-timeout <duration>", "Max time to wait with --wait (default 10m)")
    .option("--json", "With --scope: print the token response (token, scopes, expiresAt) as one JSON line")
    .action(async (opts) => {
      try {
        if (opts.scope && opts.scope.length) {
          const granted = await runScopedTokenRequest(opts, { resolveAuthToken, fail });
          process.stdout.write((opts.json ? JSON.stringify(granted) : granted.token) + "\n");
          return;
        }
        const { jwt, source } = await resolveAuthToken(opts);
        const claims = summarizeJwt(jwt);
        if (opts.claims) return printClaims(claims, source);
        if (claims?.expired && !opts.allowExpired) {
          throw new AuthError(
            `Token from ${source} expired at ${claims.expiresAt}. Run \`knowhow login${opts.remote ? ` --remote ${opts.remote}` : ""}\` to refresh it.`,
            AUTH_EXIT.EXPIRED
          );
        }
        process.stdout.write(jwt + "\n");
      } catch (e) {
        fail(wrapError(e));
      }
    });

  auth
    .command("claims")
    .description("Show org, user, scopes and expiry of the stored login token (never prints the token)")
    .option("--remote <name>", "Remote / org entry: dev, prod, local, <name> (default: active remote)")
    .option("--ref <ref>", "Read this vault reference instead")
    .option("--json", "Machine readable output")
    .action(async (opts) => {
      try {
        const { jwt, source } = await resolveAuthToken(opts);
        const claims = summarizeJwt(jwt);
        printClaims(claims, source, !!opts.json);
        if (claims?.expired) process.exitCode = AUTH_EXIT.EXPIRED;
      } catch (e) {
        fail(e);
      }
    });

  addScopeSubcommands(auth, { resolveAuthToken, fail });
}

function printClaims(claims: ReturnType<typeof summarizeJwt>, source: string, json = false) {
  if (!claims) throw new AuthError(`The token from ${source} is not a JWT (cannot read claims).`, AUTH_EXIT.ERROR);
  if (json) console.log(JSON.stringify({ source, ...claims }, null, 2));
  else {
    console.log(`source:   ${source}`);
    formatClaims(claims).forEach((l) => console.log(l));
  }
}
