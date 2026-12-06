export interface JwtClaimsSummary {
  org?: string;
  user?: string;
  scopes: string[];
  worker: boolean;
  sessionId?: string;
  issuedAt?: string;
  expiresAt?: string;
  expired?: boolean;
  /** Seconds until expiry (negative once expired). */
  expiresInSeconds?: number;
}

/** Decode (NOT verify) the payload of a JWT. Returns undefined when it is not a JWT. */
export function decodeJwtPayload(jwt: string): Record<string, unknown> | undefined {
  try {
    const part = jwt.split(".")[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return payload && typeof payload === "object" ? payload : undefined;
  } catch {
    return undefined;
  }
}

/** Non-secret summary of a JWT: org, user, scopes, expiry. Never includes the token or any signature. */
export function summarizeJwt(jwt: string, now = Date.now()): JwtClaimsSummary | undefined {
  const p = decodeJwtPayload(jwt);
  if (!p) return undefined;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const exp = typeof p.exp === "number" ? p.exp : undefined;
  const iat = typeof p.iat === "number" ? p.iat : undefined;
  return {
    org: str(p.org) ?? str(p.orgId),
    user: str(p.userId) ?? str(p.sub),
    scopes: Array.isArray(p.scopes) ? p.scopes.filter((s): s is string => typeof s === "string") : [],
    worker: p.worker === true,
    sessionId: str(p.sessionId),
    issuedAt: iat ? new Date(iat * 1000).toISOString() : undefined,
    expiresAt: exp ? new Date(exp * 1000).toISOString() : undefined,
    expired: exp ? exp * 1000 <= now : undefined,
    expiresInSeconds: exp ? Math.round((exp * 1000 - now) / 1000) : undefined,
  };
}

export function formatClaims(c: JwtClaimsSummary): string[] {
  const lines = [
    `org:      ${c.org ?? "(none)"}`,
    `user:     ${c.user ?? "(none)"}`,
    `scopes:   ${c.scopes.length ? c.scopes.join(", ") : "(none)"}`,
    `worker:   ${c.worker}`,
  ];
  if (c.expiresAt) {
    lines.push(`expires:  ${c.expiresAt} (${c.expired ? "EXPIRED" : `in ${Math.round((c.expiresInSeconds ?? 0) / 60)} min`})`);
  } else {
    lines.push("expires:  never");
  }
  return lines;
}
