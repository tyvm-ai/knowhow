import fs from "fs";
import os from "os";
import path from "path";

const registerPublicKey = jest.fn();
const exchangePublicKeyJwt = jest.fn();
const storeJwt = jest.fn();
const getOrCreatePublicKey = jest.fn();
const getConfig = jest.fn();
const updateConfig = jest.fn();

jest.mock("../../../src/auth/keyAuth", () => ({ registerPublicKey, exchangePublicKeyJwt, storeJwt }));
jest.mock("../../../src/auth/keyManager", () => ({ getOrCreatePublicKey }));
jest.mock("../../../src/config", () => ({ getConfig, updateConfig }));

import { decodeJwtPayload, extractOrgIdFromJwt, registerIdentity } from "../../../src/auth/registerIdentity";
import { setJwtVaultForTests, writeVaultRef } from "../../../src/auth/jwtVault";
import { jwtRefForApi } from "../../../src/auth/jwtStore";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";

function makeJwt(payload: Record<string, unknown>): string {
  return `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
}

describe("registerIdentity", () => {
  const originalCwd = process.cwd();
  let workDir: string;
  const sourceJwt = makeJwt({ org: "org-test" });
  const publicKeyBase64 = Buffer.alloc(32, 5).toString("base64");

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-register-identity-"));
    fs.mkdirSync(path.join(workDir, ".knowhow"), { recursive: true });
    process.chdir(workDir);
    delete process.env.KNOWHOW_SECRETS_SESSION;
    setJwtVaultForTests(
      new VaultProvider({ dir: path.join(workDir, "secrets"), getPassphrase: async () => "pw" })
    );
    // The project login token lives in the vault, per remote (never in a .jwt file).
    await writeVaultRef(jwtRefForApi("https://api.example"), sourceJwt);
    await writeVaultRef(jwtRefForApi("https://api.knowhow.tyvm.ai"), sourceJwt);
    getOrCreatePublicKey.mockReturnValue({
      publicKeyBase64,
      fingerprint: "SHA256:test",
      privateKeyPath: path.join(workDir, ".knowhow", "keys", "id_ed25519"),
    });
    registerPublicKey.mockResolvedValue(undefined);
    exchangePublicKeyJwt.mockResolvedValue("identity.jwt.token");
    getConfig.mockResolvedValue({ modelProviders: [] });
    updateConfig.mockResolvedValue(undefined);
  });

  afterEach(() => {
    setJwtVaultForTests(undefined);
    process.chdir(originalCwd);
    fs.rmSync(workDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it("registers from the project JWT and stores the exchanged JWT", async () => {
    await registerIdentity({ apiUrl: "https://api.example" });
    expect(registerPublicKey).toHaveBeenCalledWith(sourceJwt, publicKeyBase64, "https://api.example");
    expect(exchangePublicKeyJwt).toHaveBeenCalledWith("org-test", "https://api.example", undefined);
    expect(storeJwt).toHaveBeenCalledWith("identity.jwt.token", "https://api.example");
    expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
      modelProviders: [{ provider: "knowhow" }],
      cliIdentityPath: expect.stringContaining("id_ed25519"),
      remotes: {
        origin: expect.objectContaining({
          apiUrl: "https://api.example",
          orgId: "org-test",
        }),
      },
    }));
  });

  it("uses an explicitly selected identity", async () => {
    await registerIdentity({ identityPath: "/keys/id", apiUrl: "https://api.example" });
    expect(getOrCreatePublicKey).toHaveBeenCalledWith("/keys/id");
    expect(exchangePublicKeyJwt).toHaveBeenCalledWith("org-test", "https://api.example", "/keys/id");
  });

  it("requires a nonempty project JWT", async () => {
    await writeVaultRef(jwtRefForApi("https://api.knowhow.tyvm.ai"), " ");
    await expect(registerIdentity()).rejects.toThrow(/No login token in vault:\/\/knowhow\/JWT_ORIGIN/);
    expect(registerPublicKey).not.toHaveBeenCalled();
  });

  it("uses KNOWHOW_JWT as the source token and does not store the derived identity JWT", async () => {
    const envJwt = makeJwt({ org: "org-env" });
    process.env.KNOWHOW_JWT = envJwt;
    try {
      await registerIdentity({ apiUrl: "https://api.example" });
    } finally {
      delete process.env.KNOWHOW_JWT;
    }
    expect(registerPublicKey).toHaveBeenCalledWith(envJwt, publicKeyBase64, "https://api.example");
    expect(exchangePublicKeyJwt).toHaveBeenCalledWith("org-env", "https://api.example", undefined);
    expect(storeJwt).not.toHaveBeenCalled();
  });

  it("does not replace the JWT when registration fails", async () => {
    registerPublicKey.mockRejectedValue(new Error("registration failed"));
    await expect(registerIdentity()).rejects.toThrow("registration failed");
    expect(storeJwt).not.toHaveBeenCalled();
  });
});

describe("JWT organization extraction", () => {
  it("decodes payload and accepts canonical org", () => {
    expect(decodeJwtPayload(makeJwt({ org: "one" }))).toMatchObject({ org: "one" });
    expect(extractOrgIdFromJwt(makeJwt({ org: "one" }))).toBe("one");
  });

  it("rejects malformed and organization-less JWTs", () => {
    expect(() => decodeJwtPayload("invalid")).toThrow("Invalid JWT format");
    expect(() => extractOrgIdFromJwt(makeJwt({ sub: "user" }))).toThrow("organization claim");
  });
});
