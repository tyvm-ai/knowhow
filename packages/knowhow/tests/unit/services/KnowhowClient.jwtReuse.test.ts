const mockGet = jest.fn();
const mockExchange = jest.fn();
const mockStoreJwt = jest.fn();
let mockStored = "";

jest.mock("../../../src/utils/http", () => {
  const actual = jest.requireActual("../../../src/utils/http");
  const mockedHttp = { get: (...args: unknown[]) => mockGet(...args) };
  return { __esModule: true, ...actual, http: mockedHttp, default: mockedHttp };
});
jest.mock("../../../src/config", () => ({
  getConfigSync: jest.fn().mockReturnValue({ orgId: "org-1", cliIdentityPath: "/tmp/identity" }),
}));
jest.mock("../../../src/auth/keyManager", () => ({ keyPairExists: jest.fn().mockReturnValue(true) }));
jest.mock("../../../src/auth/keyAuth", () => ({
  exchangeAvailablePublicKeyJwt: (...args: unknown[]) => mockExchange(...args),
  storeJwt: (...args: unknown[]) => mockStoreJwt(...args),
}));
jest.mock("../../../src/auth/jwtStore", () => ({
  tryLoadJwtForApiSync: () => mockStored,
}));

import { KnowhowSimpleClient, clearProcessJwtCacheForTests } from "../../../src/services/KnowhowClient";

const API = "https://api.example.test";
function jwt(expSecondsFromNow: number, tag = "x") {
  return [
    Buffer.from('{"alg":"none"}').toString("base64url"),
    Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow, tag })).toString("base64url"),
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
});
