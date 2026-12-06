import fs from "fs";
import os from "os";
import path from "path";

const mockExchange = jest.fn();
jest.mock("../../../src/auth/keyAuth", () => ({
  ...jest.requireActual("../../../src/auth/keyAuth"),
  exchangeAvailablePublicKeyJwt: (...args: unknown[]) => mockExchange(...args),
}));

import { AUTH_EXIT, resolveAuthToken } from "../../../src/commands/auth";

describe("knowhow auth token --identity", () => {
  const originalCwd = process.cwd();
  const originalEnv = { ...process.env };
  let workDir: string;

  const writeConfig = (remote: Record<string, unknown>) => {
    fs.mkdirSync(path.join(workDir, ".knowhow"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".knowhow", "knowhow.json"),
      JSON.stringify({ activeRemote: "dev", remotes: { dev: remote } })
    );
  };

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-auth-ident-"));
    process.chdir(workDir);
    delete process.env.KNOWHOW_SECRETS_SESSION;
    delete process.env.KNOWHOW_JWT;
    delete process.env.KNOWHOW_API_URL;
    mockExchange.mockReset();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.env = { ...originalEnv };
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("mints from the identity without touching the vault or writing any file", async () => {
    writeConfig({
      name: "dev",
      apiUrl: "https://api.dev.knowhow.tyvm.ai",
      jwtRef: "vault://knowhow/JWT_DEV",
      orgId: "org-1",
    });
    mockExchange.mockResolvedValue("minted-jwt");
    const before = fs.readdirSync(path.join(workDir, ".knowhow")).sort();

    const result = await resolveAuthToken({ identity: true, remote: "dev" });

    expect(result.jwt).toBe("minted-jwt");
    expect(mockExchange).toHaveBeenCalledWith("org-1", "https://api.dev.knowhow.tyvm.ai", undefined);
    expect(fs.readdirSync(path.join(workDir, ".knowhow")).sort()).toEqual(before);
    expect(fs.existsSync(path.join(workDir, ".knowhow", ".jwt.dev"))).toBe(false);
  });

  it("fails with the not-logged-in exit code when no org is configured", async () => {
    writeConfig({ name: "dev", apiUrl: "https://api.dev.knowhow.tyvm.ai", jwtRef: "vault://knowhow/JWT_DEV" });
    await expect(resolveAuthToken({ identity: true, remote: "dev" })).rejects.toMatchObject({ code: AUTH_EXIT.NOT_LOGGED_IN });
    expect(mockExchange).not.toHaveBeenCalled();
  });

  it("surfaces the identity error message with the not-logged-in exit code", async () => {
    writeConfig({
      name: "dev",
      apiUrl: "https://api.dev.knowhow.tyvm.ai",
      jwtRef: "vault://knowhow/JWT_DEV",
      orgId: "org-1",
    });
    mockExchange.mockRejectedValue(new Error("no identity registered"));
    await expect(resolveAuthToken({ identity: true, remote: "dev" })).rejects.toMatchObject({
      code: AUTH_EXIT.NOT_LOGGED_IN,
      message: expect.stringContaining("no identity registered"),
    });
  });
});
