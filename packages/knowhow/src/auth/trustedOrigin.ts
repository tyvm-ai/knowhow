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
 *  - the frontend origin from `KNOWHOW_FRONTEND_URL` (self-hosted / custom setups);
 *  - the frontend origin derived from the API host: `api.<host>` -> `<host>`
 *    (https://api.knowhow.tyvm.ai -> https://knowhow.tyvm.ai,
 *     https://api.dev.knowhow.tyvm.ai -> https://dev.knowhow.tyvm.ai).
 *
 * Carve-outs for local development: when the API host is loopback
 * (localhost / 127.x / ::1), any loopback origin (any port, http allowed) is
 * accepted, since the local frontend is on :3000 and the backend on :4000.
 *
 * Everything else must match one of those origins exactly (scheme included), and must not carry userinfo (`user:pw@host`).
 */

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

/** Frontend origin derived from the API url, or undefined if there is no convention to apply. */
export function deriveFrontendOrigin(apiUrl: string): string | undefined {
  const api = safeUrl(apiUrl);
  if (!api) return undefined;
  if (api.hostname.toLowerCase().startsWith("api.") && api.hostname.length > 4) {
    return `${api.protocol}//${api.host.slice(4)}`;
  }
  return undefined;
}

export interface TrustedOriginOptions {
  /** Defaults to process.env.KNOWHOW_FRONTEND_URL. */
  frontendUrl?: string | undefined;
}

/** Origins (scheme://host[:port]) that may host the login page for `apiUrl`. */
export function getTrustedLoginOrigins(
  apiUrl: string,
  opts: TrustedOriginOptions = {}
): string[] {
  const origins = new Set<string>();
  const api = safeUrl(apiUrl);
  if (api) origins.add(api.origin);
  const derived = deriveFrontendOrigin(apiUrl);
  if (derived) origins.add(derived);
  const envFrontend =
    "frontendUrl" in opts ? opts.frontendUrl : process.env.KNOWHOW_FRONTEND_URL;
  if (envFrontend) {
    const parsed = safeUrl(envFrontend);
    if (parsed) origins.add(parsed.origin);
  }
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
  // frontends; http is accepted only when the API / KNOWHOW_FRONTEND_URL itself is http.
  const trusted = getTrustedLoginOrigins(apiUrl, opts);
  if (!trusted.includes(url.origin)) {
    throw new UntrustedLoginUrlError(
      `The login URL origin ${url.origin} does not match the Knowhow API/frontend you are logging in to ` +
        `(expected ${trusted.join(" or ") || "a known origin"}). ` +
        `If this is your own deployment, set KNOWHOW_FRONTEND_URL to its frontend URL.`,
      browserUrl
    );
  }
  return url;
}
