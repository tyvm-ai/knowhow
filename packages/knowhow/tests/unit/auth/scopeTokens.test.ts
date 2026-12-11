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
  diffScopes,
  readScopesFile,
  findGrant,
} from "../../../src/auth/scopeTokens";
import { AUTH_EXIT } from "../../../src/commands/auth";
import {
  SCOPE_EXIT,
  ScopeCommandError,
  runScopedTokenRequest,
  runBundle,
  runGrants,
  runRequests,
  formatRequestLine,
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

describe("grant edit helpers", () => {
  it("diffScopes: narrowing, widening and both, order-insensitive", () => {
    expect(diffScopes(["a:r", "b:r", "c:r"], ["a:r"])).toEqual({ added: [], removed: ["b:r", "c:r"], kept: ["a:r"], unchanged: false });
    expect(diffScopes(["a:r"], ["b:r", "a:r"])).toEqual({ added: ["b:r"], removed: [], kept: ["a:r"], unchanged: false });
    expect(diffScopes(["a:r", "b:r"], ["c:r", "a:r"])).toMatchObject({ added: ["c:r"], removed: ["b:r"] });
    expect(diffScopes(["b:r", "a:r"], ["a:r", "b:r", "a:r"]).unchanged).toBe(true);
  });

  it("readScopesFile accepts {scopes} and bare arrays, rejects bad shapes", () => {
    const read = (content: string) => () => content;
    expect(readScopesFile("f", read(JSON.stringify({ name: "x", scopes: ["a:r", "b:r", "a:r"] })))).toEqual(["a:r", "b:r"]);
    expect(readScopesFile("f", read(JSON.stringify(["a:r"])))).toEqual(["a:r"]);
    expect(() => readScopesFile("f", read("{"))).toThrow(/Cannot read scopes file/);
    expect(() => readScopesFile("f", read(JSON.stringify({ scopes: [] })))).toThrow(/non-empty/);
    expect(() => readScopesFile("f", read(JSON.stringify({ scopes: [1] })))).toThrow(/non-empty/);
  });

  it("findGrant matches id, exact clientKey, then a unique clientKey substring", () => {
    const grants = [
      { id: "g1", clientKey: "org/repo|wf.yml|2. Sandbox adversarial" },
      { id: "g2", clientKey: "org/repo|wf.yml|3. Sandbox handoff" },
    ];
    expect(findGrant(grants, "g2").id).toBe("g2");
    expect(findGrant(grants, "org/repo|wf.yml|2. Sandbox adversarial").id).toBe("g1");
    expect(findGrant(grants, "handoff").id).toBe("g2");
    expect(() => findGrant(grants, "Sandbox")).toThrow(/matches 2 grants[\s\S]*g1[\s\S]*g2/);
    expect(() => findGrant(grants, "nope")).toThrow(/No grant matches/);
  });

  it("formatRequestLine shows kind and +/- for edits, missing scopes for widen requests", () => {
    expect(formatRequestLine({ id: "r1", clientKey: "k", kind: "widen", missingScopes: ["a:r"] })).toBe("r1  k  missing: a:r");
    expect(
      formatRequestLine({ id: "r2", clientKey: "k", kind: "replace", requestedScopes: ["a:r", "c:r"], missingScopes: ["c:r"], removedScopes: ["b:r"] })
    ).toBe("r2  edit  k  → 2 scopes: +c:r, -b:r");
  });
});

describe("knowhow auth grants --edit / requests --approve (mock fetch)", () => {
  let fetchMock: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let dir: string;
  const grant = { id: "11111111-2222-3333-4444-555555555555", clientKey: "org/repo|wf.yml|3. Sandbox handoff", scopes: ["a:r", "b:r", "c:r"], version: 2 };
  beforeEach(() => {
    delete process.env.KNOWHOW_API_URL;
    getConfig.mockResolvedValue({ activeRemote: "t", remotes: { t: { name: "t", apiUrl: API } } });
    fetchMock = jest.spyOn(global, "fetch");
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "edit-"));
  });
  afterEach(() => {
    fetchMock.mockRestore();
    logSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const out = () => logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
  const scopesFile = (scopes: string[]) => {
    const f = path.join(dir, "s.json");
    fs.writeFileSync(f, JSON.stringify({ name: "sandbox-e2e", scopes }));
    return f;
  };

  it("--edit <clientKey part> --file resolves the grant and POSTs the full target to /edit", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { grants: [grant], requests: [] }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          unchanged: false,
          added: ["d:r"],
          removed: ["b:r", "c:r"],
          request: { id: "req-1", kind: "replace", requestedScopes: ["a:r", "d:r"] },
          approveUrl: "https://app.test/dashboard/access?request=req-1",
        })
      );
    await runGrants({ edit: "handoff", file: scopesFile(["d:r", "a:r"]), reason: "least privilege" }, deps());
    const [url, init] = fetchMock.mock.calls[1];
    expect(String(url)).toBe(`${API}/api/access-grants/${grant.id}/edit`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ scopes: ["d:r", "a:r"], reason: "least privilege" });
    const text = out();
    expect(text).toMatch(/3 → 2 scopes \(\+1 \/ -2\)/);
    expect(text).toMatch(/\+ d:r/);
    expect(text).toMatch(/- b:r/);
    expect(text).toMatch(/Request req-1 is PENDING/);
    expect(text).toMatch(/knowhow auth requests --approve req-1/);
  });

  it("--edit reports an unchanged grant without a request", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { grants: [grant] }))
      .mockResolvedValueOnce(jsonResponse(200, { unchanged: true, added: [], removed: [] }));
    await runGrants({ edit: grant.id, scope: ["a:r,b:r", "c:r"] }, deps());
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ scopes: ["a:r", "b:r", "c:r"] });
    expect(out()).toMatch(/No change/);
  });

  it("--edit --dry-run only lists grants and prints the local diff", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { grants: [grant] }));
    await runGrants({ edit: "handoff", scope: ["a:r", "z:r"], dryRun: true }, deps());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out()).toMatch(/\+1 \/ -2/);
    expect(out()).toMatch(/dry run/);
  });

  it("--edit validates input before any credential lookup", async () => {
    const d = deps();
    await expect(runGrants({ edit: "x" }, d)).rejects.toThrow(/--file <scopes.json> or --scope/);
    await expect(runGrants({ edit: "x", file: path.join(dir, "missing.json") }, d)).rejects.toThrow(/Cannot read scopes file/);
    await expect(runGrants({ edit: "x", file: scopesFile(["a:r"]), scope: ["a:r"] }, d)).rejects.toThrow(/only one of --file/);
    await expect(runGrants({ file: scopesFile(["a:r"]) }, d)).rejects.toThrow(/need --edit/);
    expect(d.resolveAuthToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("--edit with an unknown grant fails with a ScopeCommandError", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { grants: [grant] }));
    await expect(runGrants({ edit: "nope", scope: ["a:r"] }, deps())).rejects.toBeInstanceOf(ScopeCommandError);
  });

  it("requests --approve prints the resulting grant and its diff", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { grant: { id: "g", version: 3, scopes: ["a:r", "d:r"] }, added: ["d:r"], removed: ["b:r"] })
    );
    await runRequests({ approve: "req-1" }, deps());
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${API}/api/access-grants/requests/req-1/approve`);
    expect(out()).toMatch(/Grant g is now version 3 with 2 scopes \(\+1 \/ -1\)/);
  });
});
