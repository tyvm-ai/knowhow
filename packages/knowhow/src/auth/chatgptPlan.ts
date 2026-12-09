/**
 * "Sign in with ChatGPT" (SIWC) plan usage for Knowhow.
 *
 * Knowhow registers its OWN OAuth client with auth.openai.com (Codex's
 * ~/.codex/auth.json tokens must never be reused by other apps). The user
 * approves Knowhow once in the browser; requests then bill against their
 * ChatGPT plan limits instead of an API key.
 *
 * Written from the public docs at developers.openai.com/siwc using only Node
 * built-ins (crypto, http, fs, fetch) -- no DevKit code or dependencies.
 *
 * Local use only: the OAuth tokens live in the secrets vault
 * (vault://knowhow/CHATGPT_{ACCESS,REFRESH,ID}_TOKEN_<CLIENT>, encrypted, unlocked
 * like the login JWT). ~/.knowhow/chatgpt-auth.json only keeps non-secret
 * registration metadata (client id, host id, account, scopes, expiry). Tokens
 * are never proxied through a Knowhow server.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import {
  KNOWHOW_SECRET_GROUP,
  readVaultGroup,
  secretKeyPart,
  writeVaultEntries,
} from "./jwtVault";

export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_API_BASE = "https://api.openai.com";
export const CHATGPT_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
];
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const CHATGPT_CALLBACK_PATH = "/auth/callback";
export const CHATGPT_DEFAULT_PORT = 1455;
export const CHATGPT_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const CHATGPT_AGENT_NAME = "Knowhow";
export const CHATGPT_MANAGE_USAGE_URL = "https://chatgpt.com/settings/usage";

/** Refresh when the access token expires within this window. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const CLOCK_TOLERANCE_S = 5;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export interface ChatGptProfile {
  client_id: string;
  ext_agent_host_id: string;
  email?: string;
  subject?: string;
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  /** epoch ms */
  expires_at?: number;
  /** epoch ms; the server asks us not to refresh before this */
  earliest_refresh_at?: number;
  scopes?: string[];
  saved_at?: string;
  /** Metadata flag: tokens for this profile are stored in the vault. */
  signed_in?: boolean;
}

export interface ChatGptAuthStore {
  version: 1;
  active?: string;
  profiles: Record<string, ChatGptProfile>;
}

export interface OidcEndpoints {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  revocation_endpoint?: string;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const ERROR_HINTS: Record<string, string> = {
  subscription_sharing_usage_limit_exceeded: `ChatGPT plan usage limit reached. Manage usage: ${CHATGPT_MANAGE_USAGE_URL}`,
  subscription_sharing_user_not_eligible:
    "This ChatGPT account's plan is not eligible for plan usage in other apps.",
  subscription_sharing_unsupported_capability:
    "This request uses a capability ChatGPT plan usage does not support",
  subscription_sharing_usage_unavailable:
    "ChatGPT plan usage is temporarily unavailable. Try again later.",
  subscription_sharing_user_unavailable:
    "ChatGPT plan usage is temporarily unavailable for this account. Try again later.",
  subscription_sharing_invalid_user:
    "ChatGPT sign-in is no longer valid. Run `knowhow login chatgpt`.",
  subscription_sharing_route_not_supported:
    "This API route is not available with ChatGPT plan usage.",
  chatpass_v2_scope_not_authorized:
    "Plan usage was not granted. Run `knowhow login chatgpt --reconsent`.",
  chatpass_v2_invalid_authorization_context:
    "ChatGPT authorization is invalid. Run `knowhow login chatgpt`.",
  reauth_required: "ChatGPT sign-in expired. Run `knowhow login chatgpt`.",
  not_signed_in: "Not signed in with ChatGPT. Run `knowhow login chatgpt`.",
};

const REAUTH_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export class ChatGptPlanError extends Error {
  constructor(
    public code: string,
    detail?: string,
    public status?: number,
    public param?: string
  ) {
    const hint = ERROR_HINTS[code];
    const base = hint
      ? param
        ? `${hint} (${param})`
        : hint
      : detail || code;
    super(hint && detail && detail !== hint ? `${base} [${code}: ${detail}]` : base);
    this.name = "ChatGptPlanError";
  }

  get needsSignIn(): boolean {
    return (
      this.code === "reauth_required" ||
      this.code === "not_signed_in" ||
      this.code === "subscription_sharing_invalid_user" ||
      this.code.startsWith("chatpass_v2_")
    );
  }
}

// ---------------------------------------------------------------------------
// Paths & storage
// ---------------------------------------------------------------------------

function knowhowHome(): string {
  return process.env.KNOWHOW_CHATGPT_HOME || path.join(os.homedir(), ".knowhow");
}
export function chatGptAuthPath(): string {
  return path.join(knowhowHome(), "chatgpt-auth.json");
}
export function chatGptHostPath(): string {
  return path.join(knowhowHome(), "chatgpt-host.json");
}

function writeFileAtomic0600(file: string, data: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function loadChatGptStore(): ChatGptAuthStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(chatGptAuthPath(), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.profiles) {
      return { version: 1, active: parsed.active, profiles: parsed.profiles };
    }
  } catch {
    // missing or corrupt: start fresh
  }
  return { version: 1, profiles: {} };
}

export function saveChatGptStore(store: ChatGptAuthStore) {
  writeFileAtomic0600(chatGptAuthPath(), JSON.stringify(store, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Tokens: secrets vault (group `knowhow`)
// ---------------------------------------------------------------------------

const TOKEN_FIELDS = ["access_token", "refresh_token", "id_token"] as const;
type TokenField = (typeof TOKEN_FIELDS)[number];
type ProfileTokens = Partial<Record<TokenField, string>>;

/** Vault entry names for a profile's tokens, e.g. CHATGPT_REFRESH_TOKEN_OAIAPP_123. */
export function chatGptTokenSecretNames(clientId: string): Record<TokenField, string> {
  const id = secretKeyPart(clientId) || "DEFAULT";
  return {
    access_token: `CHATGPT_ACCESS_TOKEN_${id}`,
    refresh_token: `CHATGPT_REFRESH_TOKEN_${id}`,
    id_token: `CHATGPT_ID_TOKEN_${id}`,
  };
}

function pickTokens(p: Partial<ChatGptProfile>): ProfileTokens {
  const out: ProfileTokens = {};
  for (const f of TOKEN_FIELDS) if (p[f]) out[f] = p[f];
  return out;
}

function stripTokens(p: ChatGptProfile): ChatGptProfile {
  const out: ChatGptProfile = { ...p };
  for (const f of TOKEN_FIELDS) delete out[f];
  return out;
}

/** Write (or, for missing fields, delete) a profile's tokens in the vault. */
async function writeProfileTokens(clientId: string, tokens: ProfileTokens) {
  const names = chatGptTokenSecretNames(clientId);
  const entries: Record<string, string | undefined> = {};
  for (const f of TOKEN_FIELDS) entries[names[f]] = tokens[f];
  await writeVaultEntries(KNOWHOW_SECRET_GROUP, entries);
}

async function readProfileTokens(clientId: string): Promise<ProfileTokens> {
  const values = await readVaultGroup(KNOWHOW_SECRET_GROUP, "ChatGPT sign-in");
  const names = chatGptTokenSecretNames(clientId);
  const out: ProfileTokens = {};
  for (const f of TOKEN_FIELDS) if (values[names[f]]) out[f] = values[names[f]];
  return out;
}

/** Save non-secret metadata only (token fields are never written to the file). */
function saveProfileMeta(profile: ChatGptProfile, makeActive = true) {
  const store = loadChatGptStore();
  store.profiles[profile.client_id] = {
    ...stripTokens(profile),
    saved_at: new Date().toISOString(),
  };
  if (makeActive) store.active = profile.client_id;
  saveChatGptStore(store);
}

/** Tokens into the vault first, then the metadata (so the file never claims tokens the vault lacks). */
async function saveProfileWithTokens(profile: ChatGptProfile, makeActive = true) {
  const tokens = pickTokens(profile);
  await writeProfileTokens(profile.client_id, tokens);
  saveProfileMeta({ ...profile, signed_in: !!tokens.refresh_token }, makeActive);
}

/** Active profile METADATA (sync, no tokens; legacy files may still carry tokens until migrated). */
export function getActiveChatGptProfile(): ChatGptProfile | undefined {
  const store = loadChatGptStore();
  if (store.active && store.profiles[store.active]) {
    return store.profiles[store.active];
  }
  return Object.values(store.profiles)[0];
}

/**
 * Active profile with its tokens from the vault. Migrates a legacy profile whose tokens are still in
 * chatgpt-auth.json into the vault and strips them from the file.
 */
export async function loadActiveChatGptProfile(): Promise<ChatGptProfile | undefined> {
  const meta = getActiveChatGptProfile();
  if (!meta) return undefined;
  const legacy = pickTokens(meta);
  if (Object.keys(legacy).length) {
    await saveProfileWithTokens(meta, false);
    return { ...meta, signed_in: !!legacy.refresh_token };
  }
  if (!meta.signed_in) return meta;
  return { ...meta, ...(await readProfileTokens(meta.client_id)) };
}

export function profileHasPlanUsage(p: ChatGptProfile | undefined): boolean {
  return !!((p?.refresh_token || p?.signed_in) && p?.scopes?.includes(CHATGPT_PLAN_SCOPE));
}

/** Sync check used by the provider registry. */
export function hasChatGptPlanProfile(): boolean {
  try {
    return profileHasPlanUsage(getActiveChatGptProfile());
  } catch {
    return false;
  }
}

/** Stable per-machine host id (urn:uuid:v4), created once. */
export function getOrCreateHostId(): string {
  const file = chatGptHostPath();
  try {
    const id = JSON.parse(fs.readFileSync(file, "utf8"))?.ext_agent_host_id;
    if (typeof id === "string" && /^urn:uuid:[0-9a-f-]{36}$/i.test(id)) return id;
  } catch {
    // create below
  }
  const id = `urn:uuid:${crypto.randomUUID()}`;
  writeFileAtomic0600(file, JSON.stringify({ ext_agent_host_id: id }) + "\n");
  return id;
}

/** Cross-process lock via O_EXCL lock file (stale after 30s). */
export async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.unlinkSync(lock);
      } catch {
        // raced with the owner releasing it
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

// ---------------------------------------------------------------------------
// PKCE / random
// ---------------------------------------------------------------------------

export function randomUrlToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}


// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const FALLBACK_ENDPOINTS: OidcEndpoints = {
  issuer: CHATGPT_ISSUER,
  authorization_endpoint: `${CHATGPT_ISSUER}/api/accounts/authorize`,
  token_endpoint: `${CHATGPT_ISSUER}/api/accounts/oauth/token`,
  jwks_uri: `${CHATGPT_ISSUER}/.well-known/jwks.json`,
};

let discoveryCache: { at: number; value: OidcEndpoints } | undefined;

export function resetChatGptCachesForTests() {
  discoveryCache = undefined;
  jwksCache = undefined;
}

export async function discoverEndpoints(): Promise<OidcEndpoints> {
  if (discoveryCache && Date.now() - discoveryCache.at < 3600_000) {
    return discoveryCache.value;
  }
  let value = FALLBACK_ENDPOINTS;
  try {
    const res = await fetch(`${CHATGPT_ISSUER}/.well-known/openid-configuration`, {
      redirect: "error",
    });
    if (res.ok) {
      const doc: any = await res.json();
      const sameOrigin = (u: unknown) =>
        typeof u === "string" && new URL(u).origin === CHATGPT_ISSUER;
      if (doc?.issuer !== CHATGPT_ISSUER) {
        throw new Error(`Unexpected issuer ${doc?.issuer}`);
      }
      for (const key of [
        "authorization_endpoint",
        "token_endpoint",
        "jwks_uri",
        "revocation_endpoint",
      ]) {
        if (doc[key] !== undefined && !sameOrigin(doc[key])) {
          throw new Error(`Discovery ${key} is not on ${CHATGPT_ISSUER}`);
        }
      }
      value = {
        issuer: doc.issuer,
        authorization_endpoint:
          doc.authorization_endpoint ?? FALLBACK_ENDPOINTS.authorization_endpoint,
        token_endpoint: doc.token_endpoint ?? FALLBACK_ENDPOINTS.token_endpoint,
        jwks_uri: doc.jwks_uri ?? FALLBACK_ENDPOINTS.jwks_uri,
        revocation_endpoint: doc.revocation_endpoint,
      };
    }
  } catch (err: any) {
    if (/issuer|Discovery/.test(String(err?.message))) throw err;
    // network failure: use documented fallbacks
  }
  discoveryCache = { at: Date.now(), value };
  return value;
}

// ---------------------------------------------------------------------------
// Authorize URL & callback validation
// ---------------------------------------------------------------------------

export interface AuthorizeParams {
  endpoint: string;
  redirectUri: string;
  hostId: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  /** Saved issued client id (returning sign-in); omit on first sign-in. */
  clientId?: string;
  loginHint?: string;
  reconsent?: boolean;
}

export function buildAuthorizeUrl(p: AuthorizeParams): string {
  const url = new URL(p.endpoint);
  const q = url.searchParams;
  const first = !p.clientId;
  q.set("client_id", p.clientId ?? CHATGPT_DYNAMIC_CLIENT_ID);
  if (first) q.set("agent_name_hint", CHATGPT_AGENT_NAME);
  q.set("ext_agent_host_id", p.hostId);
  q.set("response_type", "code");
  q.set("redirect_uri", p.redirectUri);
  q.set("scope", CHATGPT_SCOPES.join(" "));
  q.set("resource", CHATGPT_RESOURCE);
  q.set("state", p.state);
  q.set("nonce", p.nonce);
  q.set("code_challenge_method", "S256");
  q.set("code_challenge", p.codeChallenge);
  if (p.loginHint) q.set("login_hint", p.loginHint);
  if (p.reconsent) q.set("prompt", "consent");
  return url.toString();
}

export interface CallbackResult {
  code: string;
  clientId: string;
}

/**
 * Validate the loopback callback query. Throws on any mismatch. The issued
 * client id may be omitted on returning sign-ins (then the saved id is used).
 */
export function validateCallback(
  query: URLSearchParams,
  expectedState: string,
  savedClientId?: string
): CallbackResult {
  const state = query.get("state") ?? "";
  if (!state || !timingSafeEqualStr(state, expectedState)) {
    throw new ChatGptPlanError("invalid_state", "Sign-in state did not match. Please try again.");
  }
  const error = query.get("error");
  if (error) {
    const desc = query.get("error_description") ?? undefined;
    throw new ChatGptPlanError(
      error,
      error === "access_denied" ? "Sign in with ChatGPT was cancelled." : desc ?? error
    );
  }
  const code = query.get("code");
  if (!code) throw new ChatGptPlanError("invalid_callback", "Callback is missing the authorization code.");
  const clientId = query.get("client_id") ?? savedClientId;
  if (!clientId || clientId === CHATGPT_DYNAMIC_CLIENT_ID) {
    throw new ChatGptPlanError("invalid_callback", "Callback did not include an issued client id.");
  }
  if (savedClientId && clientId !== savedClientId) {
    throw new ChatGptPlanError("invalid_callback", "Callback client id does not match the saved Knowhow registration.");
  }
  return { code, clientId };
}

// ---------------------------------------------------------------------------
// ID token verification (RS256 via JWKS, Node crypto only)
// ---------------------------------------------------------------------------

let jwksCache: { at: number; uri: string; keys: any[] } | undefined;

async function getJwks(uri: string, force = false): Promise<any[]> {
  if (!force && jwksCache && jwksCache.uri === uri && Date.now() - jwksCache.at < 3600_000) {
    return jwksCache.keys;
  }
  const res = await fetch(uri, { redirect: "error" });
  if (!res.ok) throw new Error(`Failed to fetch JWKS (${res.status})`);
  const body: any = await res.json();
  const keys = Array.isArray(body?.keys) ? body.keys : [];
  jwksCache = { at: Date.now(), uri, keys };
  return keys;
}

function decodeJwtPart(part: string): any {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

export interface VerifyIdTokenOptions {
  clientId: string;
  nonce?: string;
  expectedSubject?: string;
  jwksUri?: string;
  /** For tests: supply keys directly. */
  jwks?: any[];
  now?: number;
}

export async function verifyIdToken(
  idToken: string,
  opts: VerifyIdTokenOptions
): Promise<Record<string, any>> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token");
  const header = decodeJwtPart(parts[0]);
  const claims = decodeJwtPart(parts[1]);
  if (header.alg !== "RS256") throw new Error(`Unsupported ID token alg ${header.alg}`);

  const findKey = (keys: any[]) =>
    keys.find((k) => (!header.kid || k.kid === header.kid) && k.kty === "RSA");
  let jwk = opts.jwks ? findKey(opts.jwks) : undefined;
  if (!jwk && !opts.jwks) {
    const uri = opts.jwksUri ?? (await discoverEndpoints()).jwks_uri;
    jwk = findKey(await getJwks(uri)) ?? findKey(await getJwks(uri, true));
  }
  if (!jwk) throw new Error("No matching JWKS key for ID token");

  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const ok = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], "base64url")
  );
  if (!ok) throw new Error("ID token signature is invalid");

  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (claims.iss !== CHATGPT_ISSUER) throw new Error("ID token issuer mismatch");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(opts.clientId)) throw new Error("ID token audience mismatch");
  if (claims.azp !== undefined && claims.azp !== opts.clientId) {
    throw new Error("ID token azp mismatch");
  }
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_TOLERANCE_S < now) {
    throw new Error("ID token expired");
  }
  if (typeof claims.iat === "number" && claims.iat - CLOCK_TOLERANCE_S > now) {
    throw new Error("ID token issued in the future");
  }
  if (typeof claims.sub !== "string" || !claims.sub) throw new Error("ID token has no subject");
  if (opts.nonce !== undefined && claims.nonce !== opts.nonce) {
    throw new Error("ID token nonce mismatch");
  }
  if (opts.expectedSubject && claims.sub !== opts.expectedSubject) {
    throw new ChatGptPlanError(
      "account_mismatch",
      "Signed in with a different ChatGPT account than the saved profile. Run `knowhow logout chatgpt` first."
    );
  }
  return claims;
}


// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  earliest_refresh_at?: number | string;
}

async function postForm(url: string, form: Record<string, string>): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(form).toString(),
  });
  const text = await res.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error_description: text.slice(0, 300) };
  }
  if (!res.ok) {
    const code = body?.error?.code ?? body?.error ?? `http_${res.status}`;
    const desc =
      body?.error_description ?? body?.error?.message ?? body?.detail ?? res.statusText;
    throw new ChatGptPlanError(
      REAUTH_CODES.has(code) ? "reauth_required" : String(code),
      String(desc),
      res.status
    );
  }
  return body;
}

function parseEarliestRefresh(v: unknown): number | undefined {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

function applyTokens(profile: ChatGptProfile, tok: TokenResponse): ChatGptProfile {
  return {
    ...profile,
    access_token: tok.access_token,
    refresh_token: tok.refresh_token ?? profile.refresh_token,
    id_token: tok.id_token ?? profile.id_token,
    expires_at: Date.now() + (tok.expires_in ?? 3600) * 1000,
    earliest_refresh_at: parseEarliestRefresh(tok.earliest_refresh_at),
    scopes: tok.scope ? tok.scope.split(/\s+/).filter(Boolean) : profile.scopes,
  };
}

// ---------------------------------------------------------------------------
// Loopback callback server
// ---------------------------------------------------------------------------

const DONE_HTML = (ok: boolean, msg: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Knowhow</title></head>` +
  `<body style="font-family:system-ui;margin:3em"><h2>${ok ? "Signed in with ChatGPT" : "Sign-in failed"}</h2>` +
  `<p>${msg.replace(/[<>&]/g, "")}</p><p>You can close this tab and return to Knowhow.</p></body></html>`;

export interface LoopbackServer {
  port: number;
  redirectUri: string;
  /** Resolves with the callback query string of the first valid callback. */
  waitForCallback(timeoutMs?: number): Promise<URLSearchParams>;
  /** Answer the browser after the callback was processed. */
  respond(ok: boolean, message: string): void;
  close(): void;
}

export async function startLoopbackServer(port = CHATGPT_DEFAULT_PORT): Promise<LoopbackServer> {
  let resolveQuery!: (q: URLSearchParams) => void;
  const queryPromise = new Promise<URLSearchParams>((r) => (resolveQuery = r));
  let pending: http.ServerResponse | undefined;
  let actualPort = port;

  const server = http.createServer((req, res) => {
    const host = req.headers.host ?? "";
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);
    if (
      req.method !== "GET" ||
      host !== `127.0.0.1:${actualPort}` ||
      url.pathname !== CHATGPT_CALLBACK_PATH ||
      pending
    ) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }
    pending = res;
    resolveQuery(url.searchParams);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  actualPort = (server.address() as any).port;

  return {
    port: actualPort,
    redirectUri: `http://127.0.0.1:${actualPort}${CHATGPT_CALLBACK_PATH}`,
    waitForCallback(timeoutMs = LOGIN_TIMEOUT_MS) {
      let timer: NodeJS.Timeout;
      return Promise.race([
        queryPromise.finally(() => clearTimeout(timer)),
        new Promise<URLSearchParams>((_, reject) => {
          timer = setTimeout(
            () => reject(new ChatGptPlanError("login_timeout", "Timed out waiting for ChatGPT sign-in.")),
            timeoutMs
          );
          timer.unref?.();
        }),
      ]);
    },
    respond(ok, message) {
      if (!pending) return;
      pending.writeHead(ok ? 200 : 400, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      pending.end(DONE_HTML(ok, message));
    },
    close() {
      server.close();
      server.closeAllConnections?.();
    },
  };
}

// ---------------------------------------------------------------------------
// Login / refresh / logout / status
// ---------------------------------------------------------------------------

export interface LoginChatGptOptions {
  reconsent?: boolean;
  port?: number;
  /** Ignore the saved registration and register a fresh client. */
  newProfile?: boolean;
  /** Called with the authorize URL (default: open the browser). */
  openUrl?: (url: string) => Promise<void> | void;
  timeoutMs?: number;
}

export async function loginChatGpt(opts: LoginChatGptOptions = {}): Promise<ChatGptProfile> {
  const endpoints = await discoverEndpoints();
  const hostId = getOrCreateHostId();
  // With tokens (migrates a legacy file first, so a failed sign-in never drops the old refresh token).
  const saved = opts.newProfile ? undefined : await loadActiveChatGptProfile();
  const savedClientId = saved?.client_id;

  const server = await startLoopbackServer(opts.port ?? CHATGPT_DEFAULT_PORT);
  try {
    const verifier = randomUrlToken(48);
    const state = randomUrlToken();
    const nonce = randomUrlToken();
    const url = buildAuthorizeUrl({
      endpoint: endpoints.authorization_endpoint,
      redirectUri: server.redirectUri,
      hostId,
      state,
      nonce,
      codeChallenge: pkceChallenge(verifier),
      clientId: savedClientId,
      loginHint: saved?.email,
      reconsent: opts.reconsent,
    });

    if (opts.openUrl) {
      await opts.openUrl(url);
    } else {
      const { openBrowser } = await import("./browserLogin");
      console.log("Continue with ChatGPT in your browser. If it does not open, visit:");
      console.log(url);
      await openBrowser(url).catch(() => undefined);
    }

    const query = await server.waitForCallback(opts.timeoutMs);
    let profile: ChatGptProfile;
    try {
      const { code, clientId } = validateCallback(query, state, savedClientId);
      // Persist the issued client id BEFORE exchanging the code, so a failed
      // exchange never orphans the registration.
      const base: ChatGptProfile = {
        ...(saved?.client_id === clientId ? saved : {}),
        client_id: clientId,
        ext_agent_host_id: hostId,
      };
      saveProfileMeta(base);

      const tok: TokenResponse = await postForm(endpoints.token_endpoint, {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: server.redirectUri,
        resource: CHATGPT_RESOURCE,
      });
      if (!tok.id_token) throw new ChatGptPlanError("invalid_token_response", "Token response had no id_token.");
      const claims = await verifyIdToken(tok.id_token, {
        clientId,
        nonce,
        expectedSubject: base.subject,
        jwksUri: endpoints.jwks_uri,
      });
      profile = applyTokens(
        { ...base, subject: claims.sub, email: claims.email ?? base.email },
        tok
      );
      await saveProfileWithTokens(profile);
    } catch (err: any) {
      server.respond(false, err?.message ?? String(err));
      throw err;
    }
    server.respond(
      true,
      profileHasPlanUsage(profile)
        ? "Knowhow is now using your ChatGPT plan."
        : "Signed in, but plan usage was not granted."
    );
    return profile;
  } finally {
    // give the browser a moment to receive the page
    setTimeout(() => server.close(), 200).unref?.();
  }
}

/** Serialised (in- and cross-process) refresh of the active profile. */
let refreshInFlight: Promise<ChatGptProfile> | undefined;

export function refreshChatGptProfile(force = false): Promise<ChatGptProfile> {
  if (!refreshInFlight) {
    refreshInFlight = withFileLock(chatGptAuthPath(), () => doRefresh(force)).finally(() => {
      refreshInFlight = undefined;
    });
  }
  return refreshInFlight;
}

async function doRefresh(force: boolean): Promise<ChatGptProfile> {
  // Re-read inside the lock: another process may already have rotated it.
  const profile = await loadActiveChatGptProfile();
  if (!profile?.refresh_token) throw new ChatGptPlanError("not_signed_in");
  if (!force && !needsRefresh(profile)) return profile;

  const endpoints = await discoverEndpoints();
  const tok: TokenResponse = await postForm(endpoints.token_endpoint, {
    grant_type: "refresh_token",
    client_id: profile.client_id,
    refresh_token: profile.refresh_token,
    resource: CHATGPT_RESOURCE,
  });
  if (tok.id_token) {
    await verifyIdToken(tok.id_token, {
      clientId: profile.client_id,
      expectedSubject: profile.subject,
      jwksUri: endpoints.jwks_uri,
    });
  }
  const next = applyTokens(profile, tok);
  await saveProfileWithTokens(next, false);
  return next;
}

export function needsRefresh(p: ChatGptProfile, now = Date.now()): boolean {
  if (!p.access_token || !p.expires_at) return true;
  return p.expires_at - now < REFRESH_SKEW_MS;
}

/** A valid access token for the active profile, refreshing when near expiry. */
export async function getValidChatGptAccessToken(): Promise<string> {
  let profile = await loadActiveChatGptProfile();
  if (!profile?.refresh_token) throw new ChatGptPlanError("not_signed_in");
  if (needsRefresh(profile)) profile = await refreshChatGptProfile();
  if (!profile.access_token) throw new ChatGptPlanError("not_signed_in");
  return profile.access_token;
}

export async function logoutChatGpt(): Promise<{ revoked: boolean; email?: string }> {
  const profile = await loadActiveChatGptProfile();
  if (!profile) return { revoked: false };
  let revoked = false;
  if (profile.refresh_token) {
    try {
      const endpoints = await discoverEndpoints();
      if (endpoints.revocation_endpoint) {
        const res = await fetch(endpoints.revocation_endpoint, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: profile.refresh_token,
            token_type_hint: "refresh_token",
            client_id: profile.client_id,
          }).toString(),
        });
        revoked = res.ok;
      }
    } catch {
      // still clear locally
    }
  }
  // Keep the registration identity so the next sign-in is a returning one (deletes the vault tokens).
  await saveProfileWithTokens({
    client_id: profile.client_id,
    ext_agent_host_id: profile.ext_agent_host_id,
    subject: profile.subject,
    email: profile.email,
  });
  return { revoked, email: profile.email };
}

export interface ChatGptStatus {
  signedIn: boolean;
  planUsage: boolean;
  email?: string;
  clientId?: string;
  expiresAt?: number;
  scopes?: string[];
  authFile: string;
  /** Where the tokens are kept. */
  tokenRefs: string[];
}

export function getChatGptStatus(): ChatGptStatus {
  const p = getActiveChatGptProfile();
  return {
    signedIn: !!(p?.refresh_token || p?.signed_in),
    planUsage: profileHasPlanUsage(p),
    email: p?.email,
    clientId: p?.client_id,
    expiresAt: p?.expires_at,
    scopes: p?.scopes,
    authFile: chatGptAuthPath(),
    tokenRefs: p?.client_id
      ? Object.values(chatGptTokenSecretNames(p.client_id)).map((n) => `vault://${KNOWHOW_SECRET_GROUP}/${n}`)
      : [],
  };
}
