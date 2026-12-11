import { createHash } from "crypto";
import http from "../utils/http";

/** Pure helpers + API calls for `knowhow auth token --scope`, grants and scope bundles. */

export const BUNDLE_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{1,62}$/;

export interface ScopeBundleInput {
  name: string;
  description?: string;
  scopes: string[];
}

/** Repeatable and comma-separated `--scope` values → de-duplicated list. `org:<name>` is kept verbatim. */
export function parseScopeOptions(values: string[] | string | undefined): string[] {
  const list = Array.isArray(values) ? values : values ? [values] : [];
  const out: string[] = [];
  for (const v of list) {
    for (const part of String(v).split(",")) {
      const s = part.trim();
      if (s && !out.includes(s)) out.push(s);
    }
  }
  return out;
}

/** "90s" | "30m" | "2h" | "1d" | "45" (minutes) → milliseconds. */
export function parseDurationMs(input: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/i.exec(String(input).trim());
  if (!m) throw new Error(`Invalid duration '${input}' (use e.g. 30m, 2h, 90s)`);
  const n = Number(m[1]);
  const unit = (m[2] ?? "m").toLowerCase();
  const mult = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as "s" | "m" | "h" | "d"];
  const ms = Math.round(n * mult);
  if (ms <= 0) throw new Error(`Duration must be positive: '${input}'`);
  return ms;
}

export function parseTtlMinutes(input: string): number {
  return Math.max(1, Math.ceil(parseDurationMs(input) / 60_000));
}

export function parseSpendLimit(input: string): number {
  const n = Number(input);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid --spend-limit '${input}' (USD amount expected)`);
  return n;
}

/** Local bundle validation (the server re-validates). Returns the list of problems. */
export function validateBundle(bundle: unknown): string[] {
  const errors: string[] = [];
  const b = bundle as Partial<ScopeBundleInput> | null;
  if (!b || typeof b !== "object" || Array.isArray(b)) return ["bundle must be a JSON object"];
  if (typeof b.name !== "string" || !BUNDLE_NAME_PATTERN.test(b.name)) {
    errors.push(`name must match ${BUNDLE_NAME_PATTERN} (stored without the 'org:' prefix)`);
  }
  if (b.description !== undefined && typeof b.description !== "string") errors.push("description must be a string");
  if (!Array.isArray(b.scopes) || b.scopes.length === 0) {
    errors.push("scopes must be a non-empty array");
    return errors;
  }
  for (const s of b.scopes) {
    if (typeof s !== "string" || !s.trim()) errors.push("scopes must be non-empty strings");
    else if (s.includes("*")) errors.push(`scope '${s}': wildcards are not allowed in bundles`);
    else if (s.startsWith("account:") || s.startsWith("platform:")) errors.push(`scope '${s}': sensitive scopes cannot be bundled`);
    else if (s.startsWith("org:")) errors.push(`scope '${s}': bundles cannot nest other org bundles`);
  }
  return errors;
}

/** sha256 of the canonical (sorted, de-duplicated) scopes, for display when the server omits it. */
export function canonicalScopesHash(scopes: string[]): string {
  return createHash("sha256").update(JSON.stringify([...new Set(scopes)].sort())).digest("hex");
}

export interface TokenRequestBody {
  scopes: string[];
  spendLimitUsd?: number;
  ttlMinutes?: number;
  reason?: string;
}

export type TokenExchangeResult =
  | { kind: "token"; token: string; scopes?: string[]; spendLimitUsd?: number | null; expiresAt?: string }
  | { kind: "approval"; requestId: string; approveUrl?: string; missingScopes: string[] };

const authHeaders = (jwt: string) => ({ Authorization: `Bearer ${jwt}` });
const base = (apiUrl: string) => apiUrl.replace(/\/+$/, "");

/** POST /api/auth/token: 200 → token, 202 APPROVAL_REQUIRED → approval details. Other statuses throw HttpError. */
export async function requestScopedToken(apiUrl: string, jwt: string, body: TokenRequestBody): Promise<TokenExchangeResult> {
  const res = await http.post(`${base(apiUrl)}/api/auth/token`, body, { headers: authHeaders(jwt) });
  const data = res.data ?? {};
  if (res.status === 202 || data.code === "APPROVAL_REQUIRED") {
    return {
      kind: "approval",
      requestId: data.requestId,
      approveUrl: data.approveUrl,
      missingScopes: Array.isArray(data.missingScopes) ? data.missingScopes : [],
    };
  }
  if (typeof data.token !== "string" || !data.token) throw new Error("The server returned no token.");
  return { kind: "token", token: data.token, scopes: data.scopes, spendLimitUsd: data.spendLimitUsd, expiresAt: data.expiresAt };
}

export async function getRequestStatus(apiUrl: string, jwt: string, id: string) {
  const res = await http.get(`${base(apiUrl)}/api/auth/requests/${encodeURIComponent(id)}`, { headers: authHeaders(jwt) });
  return res.data as { status: "PENDING" | "APPROVED" | "DENIED"; missingScopes?: string[] };
}

export async function getTokenInfo(apiUrl: string, jwt: string) {
  return (await http.get(`${base(apiUrl)}/api/auth/token-info`, { headers: authHeaders(jwt) })).data;
}


export async function listGrants(apiUrl: string, jwt: string, status?: string) {
  const res = await http.get(`${base(apiUrl)}/api/access-grants`, {
    headers: authHeaders(jwt),
    params: status ? { status } : undefined,
  });
  return res.data;
}

export async function revokeGrant(apiUrl: string, jwt: string, id: string) {
  return (await http.post(`${base(apiUrl)}/api/access-grants/${encodeURIComponent(id)}/revoke`, {}, { headers: authHeaders(jwt) })).data;
}

/** Exact diff between a grant's scopes and a target list (both de-duplicated, sorted). Order-insensitive. */
export function diffScopes(current: readonly string[], target: readonly string[]) {
  const cur = new Set(current);
  const tgt = new Set(target);
  const added = [...tgt].filter((s) => !cur.has(s)).sort();
  const removed = [...cur].filter((s) => !tgt.has(s)).sort();
  const kept = [...tgt].filter((s) => cur.has(s)).sort();
  return { added, removed, kept, unchanged: added.length === 0 && removed.length === 0 };
}

/**
 * Target scope list from a scopes file: a bundle-shaped object `{ name?, description?, scopes: [...] }` (the
 * `.github/knowhow-scopes/*.json` format) or a bare JSON array. Returns the de-duplicated list.
 */
export function readScopesFile(file: string, read: (f: string) => string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(read(file));
  } catch (e) {
    throw new Error(`Cannot read scopes file ${file}: ${(e as Error).message}`);
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { scopes?: unknown })?.scopes;
  if (!Array.isArray(list) || list.length === 0 || !list.every((s) => typeof s === "string" && s.trim() !== "")) {
    throw new Error(`Scopes file ${file} must hold a non-empty "scopes" array of strings`);
  }
  return parseScopeOptions(list as string[]);
}

export interface GrantRef {
  id: string;
  clientKey?: string;
  scopes?: string[];
  revokedAt?: string | null;
  version?: number;
}

/**
 * Find a grant by id, exact clientKey, or a substring of the clientKey that matches exactly one grant
 * (e.g. a job name). Throws with the candidates when ambiguous / not found.
 */
export function findGrant<T extends GrantRef>(grants: readonly T[], ref: string): T {
  const byId = grants.find((g) => g.id === ref);
  if (byId) return byId;
  const exact = grants.filter((g) => g.clientKey === ref);
  if (exact.length === 1) return exact[0];
  const needle = ref.toLowerCase();
  const partial = grants.filter((g) => (g.clientKey ?? "").toLowerCase().includes(needle));
  if (partial.length === 1) return partial[0];
  if (partial.length === 0) throw new Error(`No grant matches '${ref}' (use a grant id or part of its clientKey; see: knowhow auth grants)`);
  throw new Error(
    `'${ref}' matches ${partial.length} grants, use the grant id:\n${partial.map((g) => `  ${g.id}  ${g.clientKey ?? ""}`).join("\n")}`
  );
}

export interface GrantEditBody {
  scopes: string[];
  reason?: string;
  maxSpendLimitUsd?: number;
}

/** Propose setting grant `id` to exactly `scopes`; creates a PENDING request (kind "replace") unless nothing changes. */
export async function editGrant(apiUrl: string, jwt: string, id: string, body: GrantEditBody) {
  return (await http.post(`${base(apiUrl)}/api/access-grants/${encodeURIComponent(id)}/edit`, body, { headers: authHeaders(jwt) })).data;
}

export async function approveRequest(apiUrl: string, jwt: string, id: string) {
  return (await http.post(`${base(apiUrl)}/api/access-grants/requests/${encodeURIComponent(id)}/approve`, {}, { headers: authHeaders(jwt) })).data;
}

export async function denyRequest(apiUrl: string, jwt: string, id: string, reason?: string) {
  return (await http.post(`${base(apiUrl)}/api/access-grants/requests/${encodeURIComponent(id)}/deny`, { reason }, { headers: authHeaders(jwt) })).data;
}

export async function listBundles(apiUrl: string, jwt: string) {
  return (await http.get(`${base(apiUrl)}/api/scope-bundles`, { headers: authHeaders(jwt) })).data;
}

export async function getBundle(apiUrl: string, jwt: string, name: string) {
  return (await http.get(`${base(apiUrl)}/api/scope-bundles/${encodeURIComponent(name)}`, { headers: authHeaders(jwt) })).data;
}

export async function putBundle(apiUrl: string, jwt: string, bundle: ScopeBundleInput) {
  return (await http.put(`${base(apiUrl)}/api/scope-bundles/${encodeURIComponent(bundle.name)}`, bundle, { headers: authHeaders(jwt) })).data;
}

export async function deleteBundle(apiUrl: string, jwt: string, name: string) {
  return (await http.delete(`${base(apiUrl)}/api/scope-bundles/${encodeURIComponent(name)}`, { headers: authHeaders(jwt) })).data;
}
