import { createRemote, getJwtRef, legacyJwtPathFor } from "../../src/remotes";
import { loadKnowhowJwt } from "../../src/services/KnowhowClient";
import { jwtRefForRemoteName } from "../../src/auth/jwtVault";

describe("remote JWT references", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("createRemote points at a vault ref and never a file path", () => {
    const remote = createRemote("dev", "https://api.dev.knowhow.tyvm.ai/");
    expect(remote.jwtRef).toBe("vault://knowhow/JWT_DEV");
    expect((remote as unknown as { jwtPath?: string }).jwtPath).toBeUndefined();
  });

  it("sanitizes odd remote names into a valid vault key", () => {
    expect(jwtRefForRemoteName("my-org.prod")).toBe("vault://knowhow/JWT_MY_ORG_PROD");
  });

  it("getJwtRef tolerates remotes without a stored ref", () => {
    expect(getJwtRef({ name: "personal" } as never)).toBe("vault://knowhow/JWT_PERSONAL");
    expect(getJwtRef({ name: "x", jwtRef: "vault://other/TOKEN" })).toBe("vault://other/TOKEN");
  });

  it("keeps the legacy file-name mapping for migration only", () => {
    expect(legacyJwtPathFor("https://api.knowhow.tyvm.ai")).toBe(".knowhow/.jwt");
    expect(legacyJwtPathFor("https://api.dev.knowhow.tyvm.ai")).toBe(".knowhow/.jwt.dev");
    expect(legacyJwtPathFor("http://localhost:4000")).toBe(".knowhow/.jwt.local");
  });

  it("KNOWHOW_JWT env wins over the vault in loadKnowhowJwt", () => {
    process.env.KNOWHOW_JWT = "env-token";
    expect(loadKnowhowJwt("https://api.dev.knowhow.tyvm.ai")).toBe("env-token");
  });
});
