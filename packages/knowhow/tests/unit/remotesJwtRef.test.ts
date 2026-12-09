import { createRemote, getJwtRef, legacyJwtPathFor } from "../../src/remotes";
import { loadKnowhowJwt } from "../../src/services/KnowhowClient";
import { jwtRefForRemoteName, jwtScopedRef } from "../../src/auth/jwtVault";

describe("remote JWT references", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("createRemote derives the vault ref from server + org and never uses a file path", () => {
    const remote = createRemote("dev", "https://api.dev.knowhow.tyvm.ai/");
    expect(remote.jwtRef).toBeUndefined();
    expect((remote as unknown as { jwtPath?: string }).jwtPath).toBeUndefined();
    // No org yet (before the first login): the legacy per-name entry.
    expect(getJwtRef(remote)).toBe("vault://knowhow/JWT_DEV");
    expect(getJwtRef({ ...remote, orgId: "org-1" })).toBe("vault://knowhow/JWT_API_DEV_KNOWHOW_TYVM_AI_ORG_1");
  });

  it("keys the ref by server AND org, never by remote name alone", () => {
    const prod = "https://api.knowhow.tyvm.ai";
    const a = getJwtRef({ name: "origin", apiUrl: prod, orgId: "50175dca-32e6-4e2e-a43f-310fca5739bb" });
    const b = getJwtRef({ name: "origin", apiUrl: prod, orgId: "8c007a71-0000-0000-0000-000000000000" });
    const dev = getJwtRef({ name: "origin", apiUrl: "https://api.dev.knowhow.tyvm.ai", orgId: "50175dca-32e6-4e2e-a43f-310fca5739bb" });
    expect(a).toBe("vault://knowhow/JWT_API_KNOWHOW_TYVM_AI_50175DCA_32E6_4E2E_A43F_310FCA5739BB");
    expect(new Set([a, b, dev]).size).toBe(3);
    expect(jwtScopedRef("http://localhost:4000", "o1")).toBe("vault://knowhow/JWT_LOCALHOST_4000_O1");
  });

  it("ignores auto jwtRefs (legacy per-name / scoped) and honours custom ones", () => {
    const remote = { name: "origin", apiUrl: "https://api.knowhow.tyvm.ai", orgId: "org-2" };
    expect(getJwtRef({ ...remote, jwtRef: "vault://knowhow/JWT_ORIGIN" })).toBe(jwtScopedRef(remote.apiUrl, "org-2"));
    expect(getJwtRef({ ...remote, jwtRef: jwtScopedRef(remote.apiUrl, "org-1") })).toBe(jwtScopedRef(remote.apiUrl, "org-2"));
    expect(getJwtRef({ ...remote, jwtRef: "vault://other/TOKEN" })).toBe("vault://other/TOKEN");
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
