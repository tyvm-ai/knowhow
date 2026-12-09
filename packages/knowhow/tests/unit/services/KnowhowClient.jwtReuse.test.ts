const mockGet = jest.fn();
const mockExchange = jest.fn();
const mockStoreJwt = jest.fn();
let mockStored = "";

jest.mock("../../../src/utils/http", () => {
  const actual = jest.requireActual("../../../src/utils/http");
  const mockedHttp = { get: (...args: unknown[]) => mockGet(...args) };
  return { __esModule: true, ...actual, http: mockedHttp, default: mockedHttp };
});
let mockConfig: any = { orgId: "org-1", cliIdentityPath: "/tmp/identity" };
jest.mock("../../../src/config", () => ({
  getConfigSync: jest.fn(() => mockConfig),
}));
jest.mock("../../../src/auth/keyManager", () => ({ keyPairExists: jest.fn().mockReturnValue(true) }));
jest.mock("../../../src/auth/keyAuth", () => ({
  exchangeAvailablePublicKeyJwt: (...args: unknown[]) => mockExchange(...args),
  storeJwt: (...args: unknown[]) => mockStoreJwt(...args),
}));
const mockTryLoad = jest.fn((..._args: unknown[]) => mockStored);
jest.mock("../../../src/auth/jwtStore", () => ({
  ...jest.requireActual("../../../src/auth/jwtStore"),
  tryLoadJwtForApiSync: (...args: unknown[]) => mockTryLoad(...args),
}));

import { KnowhowSimpleClient, clearProcessJwtCacheForTests, loadKnowhowJwt } from "../../../src/services/KnowhowClient";

const API = "https://api.example.test";
function jwt(expSecondsFromNow: number, tag = "x", org?: string) {
  return [
    Buffer.from('{"alg":"none"}').toString("base64url"),
    Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow, tag, ...(org ? { org } : {}) })).toString("base64url"),
    "sig",
  ].join(".");
}

describe("KnowhowSimpleClient JWT reuse", () => {
  const savedEnv = process.env.KNOWHOW_JWT;
  beforeEach(() => {
    delete process.env.KNOWHOW_JWT;
    clearProcessJwtCacheForTests();
    jest.clearAllMocks();
    mockStored = "";
    mockConfig = { orgId: "org-1", cliIdentityPath: "/tmp/identity" };
    mockGet.mockImplementation(async (url: string) =>
      url.endsWith("/api/users/me")
        ? { data: { orgId: "org-1", user: { orgs: [{ organizationId: "org-1" }] } } }
        : { data: { data: [] } }
    );
  });
  const modelCalls = () => mockGet.mock.calls.filter((c) => !String(c[0]).endsWith("/api/users/me"));
  afterAll(() => {
    if (savedEnv !== undefined) process.env.KNOWHOW_JWT = savedEnv;
  });

  it("uses a valid token already in the vault without minting", async () => {
    mockStored = jwt(3600, "vault");
    await new KnowhowSimpleClient(API).getModels();
    expect(mockExchange).not.toHaveBeenCalled();
    expect(modelCalls()[0][1].headers.Authorization).toBe(`Bearer ${mockStored}`);
  });

  it("mints once per process even when the vault cannot store it (locked vault)", async () => {
    mockStored = ""; // locked/empty: storeJwt fails, nothing visible in the vault
    mockStoreJwt.mockRejectedValue(new Error("locked"));
    const minted = jwt(3600, "minted");
    mockExchange.mockResolvedValue(minted);

    await new KnowhowSimpleClient(API).getModels();
    await new KnowhowSimpleClient(API).getModels();
    await new KnowhowSimpleClient(API).getModels();

    expect(mockExchange).toHaveBeenCalledTimes(1);
    expect(modelCalls()[2][1].headers.Authorization).toBe(`Bearer ${minted}`);
  });

  it("concurrent renewals across client instances share one mint", async () => {
    mockExchange.mockImplementation(() => new Promise((r) => setTimeout(() => r(jwt(3600, "c")), 10)));
    await Promise.all([1, 2, 3, 4].map(() => new KnowhowSimpleClient(API).getModels()));
    expect(mockExchange).toHaveBeenCalledTimes(1);
  });

  it("reuses a token another process wrote to the vault when the in-memory one expires", async () => {
    mockStored = jwt(60, "old"); // expiring within the 5-min margin
    const client = new KnowhowSimpleClient(API);
    const refreshedByOtherProcess = jwt(3600, "other");
    mockStored = refreshedByOtherProcess;
    await client.getModels();
    expect(mockExchange).not.toHaveBeenCalled();
    expect(modelCalls()[0][1].headers.Authorization).toBe(`Bearer ${refreshedByOtherProcess}`);
  });

  it("reads the stored token for the configured org only and ignores another org's token", async () => {
    mockStored = jwt(3600, "foreign", "org-2"); // e.g. a legacy JWT_ORIGIN written by another project
    expect(loadKnowhowJwt(API)).toBe("");
    expect(mockTryLoad).toHaveBeenCalledWith(API, undefined, "org-1");

    mockStored = jwt(3600, "mine", "org-1");
    expect(loadKnowhowJwt(API)).toBe(mockStored);
  });

  it("renewal never reuses another org's fresh token and mints for this org", async () => {
    const minted = jwt(3600, "minted", "org-1");
    mockExchange.mockResolvedValue(minted);
    mockStored = jwt(60, "old", "org-1");
    const client = new KnowhowSimpleClient(API);
    mockStored = jwt(3600, "foreign", "org-2");
    await client.getModels();
    expect(mockExchange).toHaveBeenCalledWith("org-1", API, "/tmp/identity");
    expect(modelCalls()[0][1].headers.Authorization).toBe(`Bearer ${minted}`);
  });

  it("keys the in-process token cache by API + org", async () => {
    mockStoreJwt.mockRejectedValue(new Error("locked"));
    mockExchange.mockResolvedValueOnce(jwt(3600, "a", "org-1"));
    await new KnowhowSimpleClient(API).getModels();
    expect(mockExchange).toHaveBeenCalledTimes(1);

    // Same process, same API, other org (e.g. after `knowhow org switch`): the org-1 token is not reused.
    mockConfig = { orgId: "org-2", cliIdentityPath: "/tmp/identity" };
    expect(loadKnowhowJwt(API)).toBe("");
    mockExchange.mockResolvedValueOnce(jwt(3600, "b", "org-2"));
    await new KnowhowSimpleClient(API).getModels();
    expect(mockExchange).toHaveBeenCalledTimes(2);
    expect(mockExchange).toHaveBeenLastCalledWith("org-2", API, "/tmp/identity");
  });

  it("KNOWHOW_JWT env still overrides everything", () => {
    process.env.KNOWHOW_JWT = "env-token";
    mockStored = jwt(3600, "mine", "org-1");
    expect(loadKnowhowJwt(API)).toBe("env-token");
    delete process.env.KNOWHOW_JWT;
  });
});
