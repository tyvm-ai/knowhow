const httpGet = jest.fn();
const browserLogin = jest.fn();
const hasKeyPair = jest.fn();
const authenticateWithKey = jest.fn();
const registerPublicKey = jest.fn();
const getOrCreatePublicKey = jest.fn();
const getConfig = jest.fn();
const updateConfig = jest.fn();
const ask = jest.fn();

jest.mock("../../src/utils/http", () => ({
  __esModule: true,
  default: { get: httpGet, isHttpError: () => false },
}));

jest.mock("../../src/services/KnowhowClient", () => ({
  KNOWHOW_API_URL: "https://api.example",
}));

jest.mock("../../src/auth/browserLogin", () => ({
  BrowserLoginService: jest.fn().mockImplementation(() => ({ login: browserLogin })),
}));

jest.mock("../../src/auth/keyAuth", () => ({
  DeviceConfirmationRequiredError: jest.requireActual("../../src/auth/keyAuth").DeviceConfirmationRequiredError,
  hasKeyPair,
  authenticateWithKey,
  registerPublicKey,
}));

jest.mock("../../src/auth/keyManager", () => ({
  getDefaultPrivateKeyPath: () => "/keys/default",
  getOrCreatePublicKey,
}));
jest.mock("../../src/config", () => ({ getConfig, updateConfig }));
jest.mock("../../src/utils", () => ({ ask }));

import fs from "fs";
import os from "os";
import path from "path";
import { login } from "../../src/login";
import { DeviceConfirmationRequiredError } from "../../src/auth/keyAuth";
import { setJwtVaultForTests, getJwtVault, jwtRefForRemoteName } from "../../src/auth/jwtVault";
import { VaultProvider } from "../../src/services/secrets/providers/VaultProvider";

/** Login tokens live in the secrets vault (group `knowhow`), one entry per remote. */
async function seedJwt(remoteName: string, value: string) {
  const [, group, name] = /^vault:\/\/([^/]+)\/(.+)$/.exec(jwtRefForRemoteName(remoteName))!;
  await getJwtVault().set(`${group}/${name}`, value);
}
async function readSeededJwt(remoteName: string) {
  const [, group, name] = /^vault:\/\/([^/]+)\/(.+)$/.exec(jwtRefForRemoteName(remoteName))!;
  return (await getJwtVault().readGroup(group))[name];
}

describe("login public-key bootstrap", () => {
  const originalCwd = process.cwd();
  let workingDirectory: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-login-"));
    fs.mkdirSync(path.join(workingDirectory, ".knowhow"));
    process.chdir(workingDirectory);
    delete process.env.KNOWHOW_SECRETS_SESSION;
    delete process.env.KNOWHOW_JWT;
    setJwtVaultForTests(
      new VaultProvider({ dir: path.join(workingDirectory, "secrets"), getPassphrase: async () => "pw" })
    );
    await seedJwt("api.example", "raw-jwt");
    hasKeyPair.mockReturnValue(false);
    browserLogin.mockResolvedValue(undefined);
    getConfig.mockResolvedValue({ modelProviders: [] });
    getOrCreatePublicKey.mockReturnValue({
      publicKeyBase64: "raw-key",
      fingerprint: "SHA256:key",
    });
    httpGet.mockResolvedValue({
      data: {
        orgId: "org-1",
        user: {
          email: "user@example.com",
          orgs: [{ organizationId: "org-1", organization: { id: "org-1", name: "Org" } }],
        },
      },
    });
  });

  afterEach(() => {
    setJwtVaultForTests(undefined);
    process.chdir(originalCwd);
    fs.rmSync(workingDirectory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it("bootstraps the selected identity after PKCE without invalidating browser login on registration failure", async () => {
    registerPublicKey.mockRejectedValueOnce(new Error("endpoint unavailable"));

    await expect(login(false, "/keys/custom")).resolves.toBeUndefined();

    expect(browserLogin).toHaveBeenCalledTimes(1);
    expect(getOrCreatePublicKey).toHaveBeenCalledWith("/keys/custom");
    expect(registerPublicKey).toHaveBeenCalledWith(
      "raw-jwt",
      "raw-key",
      "https://api.example"
    );
    expect(updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        activeRemote: "api.example",
        modelProviders: [{ provider: "knowhow" }],
        remotes: expect.objectContaining({
          "api.example": {
            name: "api.example",
            apiUrl: "https://api.example",
            jwtRef: "vault://knowhow/JWT_API_EXAMPLE",
            orgId: "org-1",
          },
        }),
      })
    );
  });

  it("persists an explicit --api-url as the authenticated remote", async () => {
    await seedJwt("local", "local-jwt");

    await login(false, undefined, "http://localhost:4000/", "local");

    expect(updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        activeRemote: "local",
        remotes: expect.objectContaining({
          local: {
            name: "local",
            apiUrl: "http://localhost:4000",
            jwtRef: "vault://knowhow/JWT_LOCAL",
            orgId: "org-1",
          },
        }),
      })
    );
    expect(httpGet).toHaveBeenCalledWith(
      "http://localhost:4000/api/users/me",
      expect.any(Object)
    );
  });

  it("refreshes the selected development remote JWT in vault://knowhow/JWT_DEV", async () => {
    const devApiUrl = "https://api.dev.knowhow.tyvm.ai";
    await seedJwt("dev", "expired-token");
    ask.mockResolvedValueOnce("fresh-dev-token");
    getConfig.mockResolvedValue({ modelProviders: [] });

    await login(true, undefined, devApiUrl, "dev");

    expect(await readSeededJwt("dev")).toBe("fresh-dev-token");
    expect(fs.existsSync(path.join(workingDirectory, ".knowhow", ".jwt.dev"))).toBe(false);
    expect(httpGet).toHaveBeenCalledWith(
      `${devApiUrl}/api/users/me`,
      expect.objectContaining({
        headers: { Authorization: "Bearer fresh-dev-token" },
      })
    );
    expect(updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        activeRemote: "dev",
        remotes: expect.objectContaining({
          dev: {
            name: "dev",
            apiUrl: devApiUrl,
            jwtRef: "vault://knowhow/JWT_DEV",
            orgId: "org-1",
          },
        }),
      })
    );
  });

  it("does not persist a temporary identity path into project configuration", async () => {
    const temporaryIdentity = path.join(os.tmpdir(), "knowhow-login-test-key");
    getConfig.mockResolvedValue({
      orgId: "org-1",
      cliIdentityPath: "/tmp/knowhow-csrf-e2e-key",
      modelProviders: [],
    });
    registerPublicKey.mockResolvedValueOnce(undefined);

    await expect(login(false, temporaryIdentity)).resolves.toBeUndefined();

    expect(getOrCreatePublicKey).toHaveBeenCalledWith(temporaryIdentity);
    expect(updateConfig).toHaveBeenCalledTimes(1);
    expect(updateConfig.mock.calls[0][0]).toEqual(
      expect.not.objectContaining({
        cliIdentityPath: expect.any(String),
      })
    );
  });

  it("persists the default identity selected during browser bootstrap", async () => {
    registerPublicKey.mockResolvedValueOnce(undefined);

    await expect(login(false)).resolves.toBeUndefined();

    expect(getOrCreatePublicKey).toHaveBeenCalledWith("/keys/default");
    expect(updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        cliIdentityPath: "/keys/default",
        modelProviders: [{ provider: "knowhow" }],
        remotes: expect.objectContaining({ "api.example": expect.objectContaining({ orgId: "org-1" }) }),
      })
    );
  });

  it("safely falls back to browser PKCE when the selected key cannot authenticate", async () => {
    hasKeyPair.mockReturnValue(true);
    getConfig.mockResolvedValue({ orgId: "org-1", modelProviders: [] });
    authenticateWithKey.mockRejectedValueOnce(new Error("old backend"));
    registerPublicKey.mockResolvedValueOnce(undefined);

    await expect(login(false, "/keys/dev")).resolves.toBeUndefined();

    expect(authenticateWithKey).toHaveBeenCalledWith(
      "org-1",
      "https://api.example",
      "/keys/dev"
    );
    expect(browserLogin).toHaveBeenCalledTimes(1);
    expect(getOrCreatePublicKey).toHaveBeenCalledWith("/keys/dev");
  });

  it("tells the user to check their email when the key needs device confirmation, and does not register the key again", async () => {
    hasKeyPair.mockReturnValue(true);
    getConfig.mockResolvedValue({ orgId: "org-1", modelProviders: [] });
    authenticateWithKey.mockRejectedValueOnce(new DeviceConfirmationRequiredError());
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(login(false, "/keys/dev")).resolves.toBeUndefined();

    expect(warn.mock.calls.flat().join("\n")).toMatch(/check your email to confirm this device/i);
    expect(browserLogin).toHaveBeenCalledTimes(1);
    expect(registerPublicKey).not.toHaveBeenCalled();
  });

  it("uses the selected API's JWT org instead of an org saved by another environment", async () => {
    const devJwt = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(
      JSON.stringify({ org: "org-dev" })
    ).toString("base64url")}.signature`;
    await seedJwt("api.example", devJwt);
    hasKeyPair.mockReturnValue(true);
    getConfig.mockResolvedValue({
      orgId: "org-local",
      orgIds: { "http://localhost:4000": "org-local" },
      modelProviders: [],
    });
    authenticateWithKey.mockResolvedValueOnce(true);

    await expect(login(false, "/keys/default")).resolves.toBeUndefined();

    expect(authenticateWithKey).toHaveBeenCalledWith(
      "org-dev",
      "https://api.example",
      "/keys/default"
    );
    expect(browserLogin).not.toHaveBeenCalled();
  });

  it("does not attempt key authentication without a configured organization", async () => {
    hasKeyPair.mockReturnValue(true);
    getConfig.mockResolvedValue({ modelProviders: [] });
    registerPublicKey.mockResolvedValueOnce(undefined);

    await expect(login(false, "/keys/dev")).resolves.toBeUndefined();

    expect(hasKeyPair).not.toHaveBeenCalled();
    expect(authenticateWithKey).not.toHaveBeenCalled();
    expect(browserLogin).toHaveBeenCalledTimes(1);
  });

  it("--org (bare) skips key auth for the saved org and lets the user pick the org in the browser", async () => {
    hasKeyPair.mockReturnValue(true);
    getConfig.mockResolvedValue({ orgId: "org-old", modelProviders: [] });
    registerPublicKey.mockResolvedValueOnce(undefined);
    const { BrowserLoginService } = jest.requireMock("../../src/auth/browserLogin");

    await expect(login(false, "/keys/dev", undefined, undefined, { org: true })).resolves.toBeUndefined();

    expect(authenticateWithKey).not.toHaveBeenCalled();
    expect(BrowserLoginService).toHaveBeenLastCalledWith("https://api.example", undefined);
    expect(browserLogin).toHaveBeenCalledTimes(1);
    // The key gets registered for whichever org was chosen, and that org is saved.
    expect(registerPublicKey).toHaveBeenCalled();
    expect(updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        remotes: expect.objectContaining({ "api.example": expect.objectContaining({ orgId: "org-1" }) }),
      })
    );
  });

  it("--org <name> resolves the org by name and authenticates the key for it", async () => {
    hasKeyPair.mockReturnValue(true);
    getConfig.mockResolvedValue({ orgId: "org-1", modelProviders: [] });
    httpGet.mockResolvedValueOnce({
      data: {
        orgId: "org-1",
        user: {
          email: "user@example.com",
          orgs: [
            { organizationId: "org-1", organization: { id: "org-1", name: "Org" } },
            { organizationId: "org-2", organization: { id: "org-2", name: "Acme Corp" } },
          ],
        },
      },
    });
    authenticateWithKey.mockResolvedValueOnce(true);

    await expect(login(false, "/keys/dev", undefined, undefined, { org: "acme" })).resolves.toBeUndefined();

    expect(authenticateWithKey).toHaveBeenCalledWith("org-2", "https://api.example", "/keys/dev");
    expect(browserLogin).not.toHaveBeenCalled();
  });

  it("--org <uuid> works without a valid session", async () => {
    hasKeyPair.mockReturnValue(true);
    getConfig.mockResolvedValue({ orgId: "org-1", modelProviders: [] });
    httpGet.mockRejectedValueOnce(new Error("JWT expired"));
    authenticateWithKey.mockResolvedValueOnce(true);
    const target = "50175dca-32e6-4e2e-a43f-310fca5739bb";

    await expect(login(false, "/keys/dev", undefined, undefined, { org: target })).resolves.toBeUndefined();

    expect(authenticateWithKey).toHaveBeenCalledWith(target, "https://api.example", "/keys/dev");
  });
});

describe("matchOrg", () => {
  const { matchOrg } = jest.requireActual("../../src/login");
  const orgs = [
    { id: "aaaa-1", name: "Personal", current: true },
    { id: "bbbb-2", name: "Acme", current: false },
    { id: "cccc-3", name: "Acme Labs", current: false },
  ];

  it("prefers an exact name over substring matches", () => {
    expect(matchOrg(orgs, "acme").id).toBe("bbbb-2");
  });

  it("matches an id prefix", () => {
    expect(matchOrg(orgs, "cccc").id).toBe("cccc-3");
  });

  it("rejects ambiguous and unknown queries", () => {
    expect(() => matchOrg(orgs, "ac")).toThrow(/more than one/);
    expect(() => matchOrg(orgs, "nope")).toThrow(/No organization matches/);
  });
});

describe("listUserOrgs", () => {
  const { listUserOrgs } = jest.requireActual("../../src/login");

  it("hides archived (soft-deleted) organizations", async () => {
    const fetchMe = jest.fn().mockResolvedValue({
      data: {
        orgId: "aaaa-1",
        user: {
          orgs: [
            { organizationId: "aaaa-1", organization: { name: "Personal", deletedAt: null } },
            { organizationId: "bbbb-2", organization: { name: "Old", deletedAt: "2026-01-01T00:00:00.000Z" } },
            { organizationId: "cccc-3", organization: { name: "Acme" } },
          ],
        },
      },
    });

    const orgs = await listUserOrgs({ apiUrl: "https://api.example" }, fetchMe);

    expect(orgs).toEqual([
      { id: "aaaa-1", name: "Personal", current: true },
      { id: "cccc-3", name: "Acme", current: false },
    ]);
  });
});
