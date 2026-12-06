/**
 * CLI-7: origin check for the browser login URL.
 *
 * `browserUrl` comes back in the JSON of `POST /api/cli-login/session`. If the
 * API (or something between us and it) is attacker-influenced, an unchecked URL
 * lets it send the user to a look-alike login page. We only open (and print) a
 * URL whose origin is one we expect for the configured API.
 *
 * Trusted origins for an API URL:
 *  - the API origin itself;
 *  - the fixed frontend of the official APIs (api.knowhow.tyvm.ai, api.dev.knowhow.tyvm.ai);
 *  - the explicit `trustedFrontendOrigins` list in ~/.knowhow/knowhow.json (sf4: nothing is derived
 *    from the URL or from KNOWHOW_FRONTEND_URL any more).
 *
 * Carve-outs for local development: when the API host is loopback
 * (localhost / 127.x / ::1), any loopback origin (any port, http allowed) is
 * accepted, since the local frontend is on :3000 and the backend on :4000.
 *
 * Everything else must match one of those origins exactly (scheme included), and must not carry userinfo (`user:pw@host`).
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export class UntrustedLoginUrlError extends Error {
  constructor(message: string, public readonly browserUrl: string) {
    super(message);
    this.name = "UntrustedLoginUrlError";
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

function safeUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Built-in frontends for the OFFICIAL APIs only (a fixed table, not derived from the URL the server hands us).
 * Anything else (self-hosted, staging, ...) must be listed in `trustedFrontendOrigins` in ~/.knowhow/knowhow.json.
 */
const OFFICIAL_FRONTENDS: Record<string, string> = {
  "https://api.knowhow.tyvm.ai": "https://knowhow.tyvm.ai",
  "https://api.dev.knowhow.tyvm.ai": "https://dev.knowhow.tyvm.ai",
};

/** sf4: normalise a `trustedFrontendOrigins` entry to scheme://host[:port], or undefined if unusable.
 *  Needs an explicit http(s) scheme, no userinfo; any path/query/hash is dropped; http only for loopback. */
export function normalizeTrustedOrigin(entry: unknown): string | undefined {
  if (typeof entry !== "string") return undefined;
  const url = safeUrl(entry.trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  if (url.username || url.password) return undefined;
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) return undefined;
  return url.origin;
}

/** Explicit list from the USER-level config (never the project config: a cloned repo must not widen trust). */
export function readTrustedFrontendOrigins(
  file = path.join(os.homedir(), ".knowhow", "knowhow.json")
): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return normalizeTrustedList(parsed?.trustedFrontendOrigins);
  } catch {
    return [];
  }
}

export function normalizeTrustedList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(normalizeTrustedOrigin).filter((o): o is string => !!o))];
}

export interface TrustedOriginOptions {
  /** Explicit trusted frontends; defaults to `trustedFrontendOrigins` from ~/.knowhow/knowhow.json. */
  trustedFrontendOrigins?: string[] | undefined;
}

/** Origins (scheme://host[:port]) that may host the login page for `apiUrl`. */
export function getTrustedLoginOrigins(
  apiUrl: string,
  opts: TrustedOriginOptions = {}
): string[] {
  const origins = new Set<string>();
  const api = safeUrl(apiUrl);
  if (api) {
    origins.add(api.origin);
    const official = OFFICIAL_FRONTENDS[api.origin];
    if (official) origins.add(official);
  }
  const explicit =
    "trustedFrontendOrigins" in opts
      ? normalizeTrustedList(opts.trustedFrontendOrigins)
      : readTrustedFrontendOrigins();
  for (const o of explicit) origins.add(o);
  return [...origins];
}

/**
 * Throws UntrustedLoginUrlError unless `browserUrl` is an http(s) URL on a
 * trusted origin for `apiUrl`. Returns the parsed URL on success.
 */
export function assertTrustedLoginUrl(
  browserUrl: string,
  apiUrl: string,
  opts: TrustedOriginOptions = {}
): URL {
  const url = typeof browserUrl === "string" ? safeUrl(browserUrl) : undefined;
  if (!url) {
    throw new UntrustedLoginUrlError("The server returned an invalid login URL.", String(browserUrl));
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UntrustedLoginUrlError(
      `The server returned a login URL with an unexpected scheme (${url.protocol}).`,
      browserUrl
    );
  }
  if (url.username || url.password) {
    throw new UntrustedLoginUrlError(
      "The server returned a login URL containing credentials.",
      browserUrl
    );
  }

  const api = safeUrl(apiUrl);
  const apiIsLoopback = !!api && isLoopbackHost(api.hostname);

  // Local development carve-out: loopback API -> any loopback frontend, any port, http ok.
  if (apiIsLoopback && isLoopbackHost(url.hostname)) {
    return url;
  }

  // Everything else (including a loopback API pointing at a remote host) needs an exactly
  // matching origin. The scheme is part of the origin, so an https API only ever trusts https
  // frontends; http is accepted only when the API itself (or a loopback entry in trustedFrontendOrigins) is http.
  const trusted = getTrustedLoginOrigins(apiUrl, opts);
  if (!trusted.includes(url.origin)) {
    throw new UntrustedLoginUrlError(
      `The login URL origin ${url.origin} does not match the Knowhow API/frontend you are logging in to ` +
        `(expected ${trusted.join(" or ") || "a known origin"}). ` +
        `If this is your own deployment, add its frontend origin to "trustedFrontendOrigins" in ~/.knowhow/knowhow.json.`,
      browserUrl
    );
  }
  return url;
}
