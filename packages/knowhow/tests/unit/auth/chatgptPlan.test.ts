import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildAuthorizeUrl,
  CHATGPT_DYNAMIC_CLIENT_ID,
  ChatGptPlanError,
  chatGptAuthPath,
  getActiveChatGptProfile,
  getChatGptStatus,
  getOrCreateHostId,
  getValidChatGptAccessToken,
  hasChatGptPlanProfile,
  loginChatGpt,
  logoutChatGpt,
  pkceChallenge,
  refreshChatGptProfile,
  resetChatGptCachesForTests,
  saveChatGptStore,
  validateCallback,
  verifyIdToken,
  loadActiveChatGptProfile,
  chatGptTokenSecretNames,
} from "../../../src/auth/chatgptPlan";
import { setJwtVaultForTests } from "../../../src/auth/jwtVault";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: "jwk" }) as any), kid: "k1", alg: "RS256", use: "sig" };

function signJwt(claims: Record<string, any>, kid = "k1") {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url");
  return `${h}.${p}.${sig}`;
}

const now = () => Math.floor(Date.now() / 1000);
const baseClaims = (extra: Record<string, any> = {}) => ({
  iss: "https://auth.openai.com",
  aud: "oaiapp_123",
  sub: "user-1",
  email: "me@example.com",
  iat: now(),
  exp: now() + 3600,
  ...extra,
});

let home: string;
let vault: VaultProvider;
const realFetch = global.fetch;
const savedSession = process.env.KNOWHOW_SECRETS_SESSION;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kh-chatgpt-"));
  process.env.KNOWHOW_CHATGPT_HOME = home;
  delete process.env.KNOWHOW_SECRETS_SESSION;
  vault = new VaultProvider({ dir: path.join(home, "secrets"), getPassphrase: async () => "test-passphrase" });
  setJwtVaultForTests(vault);
  resetChatGptCachesForTests();
});
afterEach(() => {
  global.fetch = realFetch;
  setJwtVaultForTests(undefined);
  delete process.env.KNOWHOW_CHATGPT_HOME;
  if (savedSession === undefined) delete process.env.KNOWHOW_SECRETS_SESSION;
  else process.env.KNOWHOW_SECRETS_SESSION = savedSession;
  fs.rmSync(home, { recursive: true, force: true });
});

const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const DISCOVERY = {
  issuer: "https://auth.openai.com",
  authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
  token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
  jwks_uri: "https://auth.openai.com/.well-known/jwks.json",
  revocation_endpoint: "https://auth.openai.com/api/accounts/oauth/revoke",
};

describe("PKCE / authorize URL", () => {
  it("computes an unpadded base64url S256 challenge", () => {
    const verifier = "dBjftJeZ4CVP-mJ92K1qUdW9mbypmpX4Ytx7b1nRpXU";
    const expected = crypto
      .createHash("sha256")
      .update(verifier)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const challenge = pkceChallenge(verifier);
    expect(challenge).toBe(expected);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("first sign-in uses the dynamic client and the agent name hint", () => {
    const url = new URL(
      buildAuthorizeUrl({
        endpoint: DISCOVERY.authorization_endpoint,
        redirectUri: "http://127.0.0.1:1455/auth/callback",
        hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
        state: "s",
        nonce: "n",
        codeChallenge: "c",
      })
    );
    const q = url.searchParams;
    expect(q.get("client_id")).toBe(CHATGPT_DYNAMIC_CLIENT_ID);
    expect(q.get("agent_name_hint")).toBe("Knowhow");
    expect(q.get("scope")).toBe(
      "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
    );
    expect(q.get("resource")).toBe("https://api.openai.com/v1");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
    expect(q.get("prompt")).toBeNull();
  });

  it("returning sign-in uses the issued client id, login hint and optional consent", () => {
    const q = new URL(
      buildAuthorizeUrl({
        endpoint: DISCOVERY.authorization_endpoint,
        redirectUri: "http://127.0.0.1:1455/auth/callback",
        hostId: "urn:uuid:x",
        state: "s",
        nonce: "n",
        codeChallenge: "c",
        clientId: "oaiapp_123",
        loginHint: "me@example.com",
        reconsent: true,
      })
    ).searchParams;
    expect(q.get("client_id")).toBe("oaiapp_123");
    expect(q.get("agent_name_hint")).toBeNull();
    expect(q.get("login_hint")).toBe("me@example.com");
    expect(q.get("prompt")).toBe("consent");
  });

  it("creates a stable urn:uuid host id with 0600 perms", () => {
    const a = getOrCreateHostId();
    expect(a).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(getOrCreateHostId()).toBe(a);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(home, "chatgpt-host.json")).mode & 0o777).toBe(0o600);
    }
  });
});

describe("validateCallback", () => {
  const q = (o: Record<string, string>) => new URLSearchParams(o);
  it("accepts a valid callback", () => {
    expect(validateCallback(q({ state: "abc", code: "c1", client_id: "oaiapp_1" }), "abc")).toEqual({
      code: "c1",
      clientId: "oaiapp_1",
    });
  });
  it("rejects a bad state, denial, dynamic client and mismatched client", () => {
    expect(() => validateCallback(q({ state: "x", code: "c", client_id: "oaiapp_1" }), "abc")).toThrow(/state/);
    expect(() => validateCallback(q({ state: "abc", error: "access_denied" }), "abc")).toThrow(/cancelled/);
    expect(() =>
      validateCallback(q({ state: "abc", code: "c", client_id: CHATGPT_DYNAMIC_CLIENT_ID }), "abc")
    ).toThrow(/client id/);
    expect(() => validateCallback(q({ state: "abc", code: "c" }), "abc")).toThrow(/client id/);
    expect(() =>
      validateCallback(q({ state: "abc", code: "c", client_id: "oaiapp_2" }), "abc", "oaiapp_1")
    ).toThrow(/does not match/);
  });
  it("falls back to the saved client id on re-auth", () => {
    expect(validateCallback(q({ state: "abc", code: "c" }), "abc", "oaiapp_1").clientId).toBe("oaiapp_1");
  });
});

describe("verifyIdToken", () => {
  const opts = { clientId: "oaiapp_123", nonce: "n1", jwks: [jwk] };
  it("verifies a valid RS256 token", async () => {
    const claims = await verifyIdToken(signJwt(baseClaims({ nonce: "n1" })), opts);
    expect(claims.sub).toBe("user-1");
  });
  it("rejects bad signature, audience, nonce, expiry, azp and subject", async () => {
    const good = signJwt(baseClaims({ nonce: "n1" }));
    const tampered = good.slice(0, -4) + "AAAA";
    await expect(verifyIdToken(tampered, opts)).rejects.toThrow(/signature/);
    await expect(verifyIdToken(signJwt(baseClaims({ nonce: "n1", aud: "other" })), opts)).rejects.toThrow(/audience/);
    await expect(verifyIdToken(signJwt(baseClaims({ nonce: "zz" })), opts)).rejects.toThrow(/nonce/);
    await expect(verifyIdToken(signJwt(baseClaims({ nonce: "n1", exp: now() - 60 })), opts)).rejects.toThrow(/expired/);
    await expect(verifyIdToken(signJwt(baseClaims({ nonce: "n1", azp: "x" })), opts)).rejects.toThrow(/azp/);
    await expect(
      verifyIdToken(signJwt(baseClaims({ nonce: "n1" })), { ...opts, expectedSubject: "user-2" })
    ).rejects.toThrow(/different ChatGPT account/);
    await expect(verifyIdToken(signJwt(baseClaims({ iss: "https://evil" , nonce: "n1"})), opts)).rejects.toThrow(/issuer/);
  });
});

function seedProfile(extra: Record<string, any> = {}) {
  saveChatGptStore({
    version: 1,
    active: "oaiapp_123",
    profiles: {
      oaiapp_123: {
        client_id: "oaiapp_123",
        ext_agent_host_id: "urn:uuid:x",
        subject: "user-1",
        email: "me@example.com",
        access_token: "old-at",
        refresh_token: "old-rt",
        expires_at: Date.now() - 1000,
        scopes: ["openid", "chatgpt.tokens.use.direct"],
        ...extra,
      },
    },
  });
}

describe("refresh / status / logout", () => {
  it("hasChatGptPlanProfile requires the plan scope", () => {
    expect(hasChatGptPlanProfile()).toBe(false);
    seedProfile({ scopes: ["openid"] });
    expect(hasChatGptPlanProfile()).toBe(false);
    seedProfile();
    expect(hasChatGptPlanProfile()).toBe(true);
  });

  it("rotates the refresh token, keeps scopes, and writes the store 0600", async () => {
    seedProfile();
    const calls: any[] = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), body: init?.body });
      if (String(url).includes("openid-configuration")) return json(DISCOVERY);
      return json({ access_token: "new-at", refresh_token: "new-rt", expires_in: 3600 });
    }) as any;
    const token = await getValidChatGptAccessToken();
    expect(token).toBe("new-at");
    const form = new URLSearchParams(calls.find((c) => c.url.endsWith("/oauth/token")).body);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("client_id")).toBe("oaiapp_123");
    expect(form.get("refresh_token")).toBe("old-rt");
    expect(form.get("resource")).toBe("https://api.openai.com/v1");
    expect(form.has("scope")).toBe(false);
    const p = (await loadActiveChatGptProfile())!;
    expect(p.refresh_token).toBe("new-rt");
    expect(p.scopes).toContain("chatgpt.tokens.use.direct");
    // tokens live in the vault, never in the metadata file
    const file = fs.readFileSync(chatGptAuthPath(), "utf8");
    expect(file).not.toContain("new-rt");
    expect(file).not.toContain("new-at");
    expect(file).not.toContain("old-rt");
    const names = chatGptTokenSecretNames("oaiapp_123");
    const values = await vault.readGroup("knowhow");
    expect(values[names.refresh_token]).toBe("new-rt");
    expect(values[names.access_token]).toBe("new-at");
    if (process.platform !== "win32") {
      expect(fs.statSync(chatGptAuthPath()).mode & 0o777).toBe(0o600);
    }
    expect(fs.existsSync(`${chatGptAuthPath()}.lock`)).toBe(false);
  });

  it("maps refresh_token_reused to a sign-in-again error", async () => {
    seedProfile();
    global.fetch = jest.fn(async (url: any) =>
      String(url).includes("openid-configuration")
        ? json(DISCOVERY)
        : json({ error: "refresh_token_reused" }, 400)
    ) as any;
    const err: any = await refreshChatGptProfile(true).catch((e) => e);
    expect(err).toBeInstanceOf(ChatGptPlanError);
    expect(err.code).toBe("reauth_required");
    expect(err.needsSignIn).toBe(true);
  });

  it("logout revokes and clears tokens but keeps the registration", async () => {
    seedProfile();
    const revoke = jest.fn();
    global.fetch = jest.fn(async (url: any, init: any) => {
      if (String(url).includes("openid-configuration")) return json(DISCOVERY);
      revoke(new URLSearchParams(init.body));
      return new Response("", { status: 200 });
    }) as any;
    const res = await logoutChatGpt();
    expect(res.revoked).toBe(true);
    expect(revoke.mock.calls[0][0].get("token_type_hint")).toBe("refresh_token");
    const p = (await loadActiveChatGptProfile())!;
    expect(p.refresh_token).toBeUndefined();
    const values = await vault.readGroup("knowhow");
    expect(Object.keys(values).filter((k) => k.startsWith("CHATGPT_"))).toEqual([]);
    expect(p.client_id).toBe("oaiapp_123");
    expect(p.subject).toBe("user-1");
    expect(getChatGptStatus().signedIn).toBe(false);
  });
});

describe("vault storage", () => {
  it("migrates legacy tokens from chatgpt-auth.json into the vault", async () => {
    seedProfile({ expires_at: Date.now() + 3600_000 });
    expect(fs.readFileSync(chatGptAuthPath(), "utf8")).toContain("old-rt");
    const p = (await loadActiveChatGptProfile())!;
    expect(p.refresh_token).toBe("old-rt");
    expect(fs.readFileSync(chatGptAuthPath(), "utf8")).not.toContain("old-rt");
    expect(getActiveChatGptProfile()?.signed_in).toBe(true);
    expect(hasChatGptPlanProfile()).toBe(true);
    expect(getChatGptStatus().signedIn).toBe(true);
    expect(await getValidChatGptAccessToken()).toBe("old-at");
  });
});

describe("loginChatGpt (loopback end-to-end with mocked endpoints)", () => {
  it("completes the first sign-in and stores a plan-enabled profile", async () => {
    const http = require("http");
    global.fetch = jest.fn(async (url: any, init: any) => {
      const u = String(url);
      if (u.includes("openid-configuration")) return json(DISCOVERY);
      if (u.endsWith("jwks.json")) return json({ keys: [jwk] });
      if (u.endsWith("/oauth/token")) {
        const form = new URLSearchParams(init.body);
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("client_id")).toBe("oaiapp_123");
        // the client id was persisted before the exchange
        expect(getActiveChatGptProfile()?.client_id).toBe("oaiapp_123");
        return json({
          access_token: "at",
          refresh_token: "rt",
          id_token: signJwt(baseClaims({ nonce: (global as any).__nonce })),
          expires_in: 3600,
          scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        });
      }
      throw new Error(`unexpected ${u}`);
    }) as any;

    const profile = await loginChatGpt({
      port: 0,
      openUrl: (authUrl) => {
        const q = new URL(authUrl).searchParams;
        (global as any).__nonce = q.get("nonce");
        const cb = new URL(q.get("redirect_uri")!);
        cb.searchParams.set("code", "the-code");
        cb.searchParams.set("state", q.get("state")!);
        cb.searchParams.set("client_id", "oaiapp_123");
        setTimeout(() => http.get(cb.toString(), (r: any) => r.resume()), 10);
      },
    });
    expect(profile.email).toBe("me@example.com");
    expect(hasChatGptPlanProfile()).toBe(true);
    const file = fs.readFileSync(chatGptAuthPath(), "utf8");
    expect(file).not.toMatch(/"(access|refresh|id)_token"/);
    const values = await vault.readGroup("knowhow");
    expect(values[chatGptTokenSecretNames("oaiapp_123").refresh_token]).toBe("rt");
    expect((await loadActiveChatGptProfile())?.access_token).toBe("at");
  });
});
