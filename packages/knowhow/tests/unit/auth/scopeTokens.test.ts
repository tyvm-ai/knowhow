const getConfig = jest.fn();
jest.mock("../../../src/config", () => ({ getConfig }));

import fs from "fs";
import os from "os";
import path from "path";
import {
  parseScopeOptions,
  parseDurationMs,
  parseTtlMinutes,
  parseSpendLimit,
  validateBundle,
} from "../../../src/auth/scopeTokens";
import { AUTH_EXIT } from "../../../src/commands/auth";
import {
  SCOPE_EXIT,
  ScopeCommandError,
  runScopedTokenRequest,
  runBundle,
  runGrants,
} from "../../../src/commands/authScopes";
import { scopeMissingMessage, HttpError } from "../../../src/utils/http";

const API = "https://api.test";
const deps = (extra: object = {}) => ({
  resolveAuthToken: jest.fn().mockResolvedValue({ jwt: "parent-jwt", source: "test" }),
  fail: jest.fn() as any,
  pollMs: 1,
  ...extra,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("scope option parsing", () => {
  it("accepts repeated and comma-separated scopes, dedupes, keeps org: verbatim", () => {
    expect(parseScopeOptions(["a:b", "c:d,e:f", " a:b ", "org:smoke"])).toEqual(["a:b", "c:d", "e:f", "org:smoke"]);
    expect(parseScopeOptions(undefined)).toEqual([]);
  });

  it("parses durations, ttl minutes and spend limits", () => {
    expect(parseDurationMs("30m")).toBe(30 * 60_000);
    expect(parseDurationMs("2h")).toBe(2 * 3_600_000);
    expect(parseDurationMs("90s")).toBe(90_000);
    expect(parseTtlMinutes("2h")).toBe(120);
    expect(parseTtlMinutes("30")).toBe(30);
    expect(() => parseDurationMs("soon")).toThrow(/Invalid duration/);
    expect(parseSpendLimit("2.5")).toBe(2.5);
    expect(() => parseSpendLimit("abc")).toThrow();
  });
});

describe("bundle validation", () => {
  const ok = { name: "smoke", description: "d", scopes: ["sandbox:read", "sandbox.snapshot:regenerate:bound"] };
  it("accepts a valid bundle", () => expect(validateBundle(ok)).toEqual([]));
  it("rejects bad names", () => {
    for (const name of ["a", "Smoke", "-x", "has space", "org:smoke", "x".repeat(64)]) {
      expect(validateBundle({ ...ok, name }).join()).toMatch(/name must match/);
    }
  });
  it("rejects wildcards, sensitive scopes, nesting and empty scopes", () => {
    expect(validateBundle({ ...ok, scopes: ["*"] }).join()).toMatch(/wildcard/);
    expect(validateBundle({ ...ok, scopes: ["sandbox:*"] }).join()).toMatch(/wildcard/);
    expect(validateBundle({ ...ok, scopes: ["account:manage"] }).join()).toMatch(/sensitive/);
    expect(validateBundle({ ...ok, scopes: ["platform:admin"] }).join()).toMatch(/sensitive/);
    expect(validateBundle({ ...ok, scopes: ["org:other"] }).join()).toMatch(/nest/);
    expect(validateBundle({ ...ok, scopes: [] }).join()).toMatch(/non-empty/);
    expect(validateBundle("x")).toEqual(["bundle must be a JSON object"]);
  });
});

describe("SCOPE_MISSING mapping", () => {
  it("maps 403 SCOPE_MISSING to a friendly message", () => {
    const msg = scopeMissingMessage(403, { code: "SCOPE_MISSING", requiredScope: "sandbox:write" });
    expect(msg).toBe("missing scope sandbox:write; run `knowhow auth token --scope sandbox:write`");
    expect(scopeMissingMessage(403, { error: { code: "SCOPE_MISSING", requiredScope: "x:y" } })).toContain("x:y");
  });
  it("ignores other responses", () => {
    expect(scopeMissingMessage(401, { code: "SCOPE_MISSING", requiredScope: "x:y" })).toBeUndefined();
    expect(scopeMissingMessage(403, { code: "NOT_ALLOWED" })).toBeUndefined();
    expect(scopeMissingMessage(403, undefined)).toBeUndefined();
  });
  it("surfaces through the real http client as the HttpError message", async () => {
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockResolvedValue(jsonResponse(403, { code: "SCOPE_MISSING", requiredScope: "sandbox:write" }));
    const http = (await import("../../../src/utils/http")).default;
    await expect(http.get(`${API}/api/x`)).rejects.toThrow(/missing scope sandbox:write; run `knowhow auth token --scope sandbox:write`/);
    fetchMock.mockRestore();
  });
});

describe("exit codes", () => {
  it("adds approval-required (6) and denied (7) without changing existing codes", () => {
    expect(AUTH_EXIT).toMatchObject({ OK: 0, ERROR: 1, LOCKED: 3, NOT_LOGGED_IN: 4, EXPIRED: 5, APPROVAL_REQUIRED: 6, DENIED: 7 });
    expect(SCOPE_EXIT.APPROVAL_REQUIRED).toBe(6);
    expect(SCOPE_EXIT.DENIED).toBe(7);
  });
});


describe("knowhow auth token --scope (mock fetch)", () => {
  let fetchMock: jest.SpyInstance;
  let errSpy: jest.SpyInstance;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.KNOWHOW_API_URL;
    delete process.env.GITHUB_ACTIONS;
    getConfig.mockResolvedValue({ activeRemote: "t", remotes: { t: { name: "t", apiUrl: API } } });
    fetchMock = jest.spyOn(global, "fetch");
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    fetchMock.mockRestore();
    errSpy.mockRestore();
    process.env = { ...savedEnv };
  });

  const stderr = () => errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
  const call = (i: number) => {
    const [url, init] = fetchMock.mock.calls[i];
    return { url: String(url), method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined, auth: init?.headers?.Authorization };
  };

  it("POSTs /api/auth/token with the current credential and returns the token", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { token: "new-tok", kind: "exchanged", scopes: ["sandbox:read"] }));
    const res = await runScopedTokenRequest(
      { scope: ["sandbox:read,sandbox:fork", "org:smoke"], spendLimit: "2", ttl: "30m", reason: "ci" },
      deps()
    );
    expect(res.token).toBe("new-tok");
    expect(call(0)).toEqual({
      url: `${API}/api/auth/token`,
      method: "POST",
      auth: "Bearer parent-jwt",
      body: { scopes: ["sandbox:read", "sandbox:fork", "org:smoke"], spendLimitUsd: 2, ttlMinutes: 30, reason: "ci" },
    });
  });

  it("202 APPROVAL_REQUIRED → exit 6, details on stderr, GitHub ::error:: line in Actions", async () => {
    process.env.GITHUB_ACTIONS = "true";
    fetchMock.mockResolvedValue(
      jsonResponse(202, { code: "APPROVAL_REQUIRED", requestId: "r1", approveUrl: "https://app/approve/r1", missingScopes: ["sandbox:delete"] })
    );
    const err = await runScopedTokenRequest({ scope: ["sandbox:delete"] }, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(ScopeCommandError);
    expect(err.code).toBe(6);
    expect(stderr()).toContain("sandbox:delete");
    expect(stderr()).toContain("https://app/approve/r1");
    expect(stderr()).toContain("::error");
  });

  it("no ::error:: line outside GitHub Actions", async () => {
    fetchMock.mockResolvedValue(jsonResponse(202, { code: "APPROVAL_REQUIRED", requestId: "r1", missingScopes: ["a:b"] }));
    await runScopedTokenRequest({ scope: ["a:b"] }, deps()).catch(() => {});
    expect(stderr()).not.toContain("::error");
  });

  it("--wait polls until approved, then re-requests the token", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { code: "APPROVAL_REQUIRED", requestId: "r1", missingScopes: ["a:b"] }))
      .mockResolvedValueOnce(jsonResponse(200, { status: "PENDING" }))
      .mockResolvedValueOnce(jsonResponse(200, { status: "APPROVED" }))
      .mockResolvedValueOnce(jsonResponse(200, { token: "after-approval" }));
    const res = await runScopedTokenRequest({ scope: ["a:b"], wait: true }, deps());
    expect(res.token).toBe("after-approval");
    expect(call(1).url).toBe(`${API}/api/auth/requests/r1`);
    expect(call(3).url).toBe(`${API}/api/auth/token`);
  });

  it("--wait → exit 7 when denied", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { code: "APPROVAL_REQUIRED", requestId: "r1", missingScopes: ["a:b"] }))
      .mockResolvedValueOnce(jsonResponse(200, { status: "DENIED" }));
    const err = await runScopedTokenRequest({ scope: ["a:b"], wait: true }, deps()).catch((e) => e);
    expect(err.code).toBe(7);
  });

  it("--wait → exit 8 on timeout", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { code: "APPROVAL_REQUIRED", requestId: "r1", missingScopes: ["a:b"] }))
      .mockImplementation(async () => jsonResponse(200, { status: "PENDING" }));
    const err = await runScopedTokenRequest({ scope: ["a:b"], wait: true, waitTimeout: "1s" }, deps({ pollMs: 200 })).catch((e) => e);
    expect(err.code).toBe(8);
  });

  it("rejects bad --spend-limit / --ttl before any network call", async () => {
    await expect(runScopedTokenRequest({ scope: ["a:b"], spendLimit: "lots" }, deps())).rejects.toThrow(/spend-limit/);
    await expect(runScopedTokenRequest({ scope: ["a:b"], ttl: "soon" }, deps())).rejects.toThrow(/Invalid duration/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a 403 NOT_ALLOWED surfaces as an HttpError", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { code: "NOT_ALLOWED" }));
    const err = await runScopedTokenRequest({ scope: ["a:b"] }, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(403);
  });
});

describe("knowhow auth bundle / grants (mock fetch)", () => {
  let fetchMock: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let dir: string;
  beforeEach(() => {
    delete process.env.KNOWHOW_API_URL;
    getConfig.mockResolvedValue({ activeRemote: "t", remotes: { t: { name: "t", apiUrl: API } } });
    fetchMock = jest.spyOn(global, "fetch");
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-"));
  });
  afterEach(() => {
    fetchMock.mockRestore();
    logSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const writeBundle = (b: unknown) => {
    const f = path.join(dir, "b.json");
    fs.writeFileSync(f, JSON.stringify(b));
    return f;
  };

  it("register PUTs /api/scope-bundles/{name} and prints version + sha256", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { name: "smoke", version: 3, sha256: "abc123" }));
    const file = writeBundle({ name: "smoke", scopes: ["sandbox:read"] });
    await runBundle("register", undefined, { file }, deps());
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${API}/api/scope-bundles/smoke`);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ name: "smoke", scopes: ["sandbox:read"] });
    expect(logSpy.mock.calls.join("\n")).toMatch(/version 3 sha256 abc123/);
  });

  it("register refuses an invalid bundle locally (no credential lookup, no fetch)", async () => {
    const d = deps();
    const file = writeBundle({ name: "smoke", scopes: ["account:manage", "*"] });
    await expect(runBundle("register", undefined, { file }, d)).rejects.toThrow(/Invalid bundle/);
    expect(d.resolveAuthToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("show / delete accept the org: prefix; delete uses DELETE", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    await runBundle("delete", "org:smoke", {}, deps());
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${API}/api/scope-bundles/smoke`);
    expect(init.method).toBe("DELETE");
    await expect(runBundle("show", undefined, {}, deps())).rejects.toThrow(/needs a <name>/);
  });

  it("grants --revoke POSTs /api/access-grants/{id}/revoke", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    await runGrants({ revoke: "g1" }, deps());
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${API}/api/access-grants/g1/revoke`);
    expect(init.method).toBe("POST");
  });
});
