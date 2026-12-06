import {
  assertTrustedLoginUrl,
  deriveFrontendOrigin,
  getTrustedLoginOrigins,
  UntrustedLoginUrlError,
} from "../../../src/auth/trustedOrigin";

const PROD_API = "https://api.knowhow.tyvm.ai";
const DEV_API = "https://api.dev.knowhow.tyvm.ai";
const NO_ENV = { frontendUrl: undefined };

describe("assertTrustedLoginUrl (CLI-7)", () => {
  it("accepts the derived prod / dev frontend origins", () => {
    expect(() =>
      assertTrustedLoginUrl("https://knowhow.tyvm.ai/cli/abc", PROD_API, NO_ENV)
    ).not.toThrow();
    expect(() =>
      assertTrustedLoginUrl("https://dev.knowhow.tyvm.ai/cli/abc", DEV_API, NO_ENV)
    ).not.toThrow();
  });

  it("accepts the API origin itself", () => {
    expect(() =>
      assertTrustedLoginUrl("https://api.knowhow.tyvm.ai/cli/abc", PROD_API, NO_ENV)
    ).not.toThrow();
  });

  it("accepts KNOWHOW_FRONTEND_URL for self-hosted setups", () => {
    const opts = { frontendUrl: "https://web.corp.example/" };
    expect(() =>
      assertTrustedLoginUrl("https://web.corp.example/cli/x", "https://api-internal.corp.example", opts)
    ).not.toThrow();
  });

  it.each([
    "https://evil.example.com/cli/abc",
    "https://knowhow.tyvm.ai.evil.example.com/cli/abc",
    "https://evilknowhow.tyvm.ai/cli/abc",
    "https://knowhow.tyvm.ai@evil.example.com/cli/abc",
    "https://user:pw@knowhow.tyvm.ai/cli/abc",
    "https://dev.knowhow.tyvm.ai/cli/abc", // dev frontend is not trusted for prod API
    "https://knowhow.tyvm.ai:8443/cli/abc",
  ])("rejects %s for the prod API", (url) => {
    expect(() => assertTrustedLoginUrl(url, PROD_API, NO_ENV)).toThrow(UntrustedLoginUrlError);
  });

  it("rejects http for an https API (scheme is part of the origin)", () => {
    expect(() => assertTrustedLoginUrl("http://knowhow.tyvm.ai/cli/abc", PROD_API, NO_ENV)).toThrow(
      UntrustedLoginUrlError
    );
  });

  it.each(["javascript:alert(1)", "file:///etc/passwd", "ftp://knowhow.tyvm.ai/", "not a url", ""])(
    "rejects non-http(s) / invalid url %j",
    (url) => {
      expect(() => assertTrustedLoginUrl(url, PROD_API, NO_ENV)).toThrow(UntrustedLoginUrlError);
    }
  );

  describe("local dev carve-out", () => {
    it("allows any loopback origin (http, any port) for a loopback API", () => {
      for (const url of [
        "http://localhost:3000/cli/abc",
        "http://127.0.0.1:3000/cli/abc",
        "http://[::1]:3000/cli/abc",
        "https://localhost:3443/cli/abc",
      ]) {
        expect(() => assertTrustedLoginUrl(url, "http://localhost:4000", NO_ENV)).not.toThrow();
      }
    });

    it("does not let a loopback API send the user to a remote host", () => {
      expect(() =>
        assertTrustedLoginUrl("https://evil.example.com/cli/abc", "http://localhost:4000", NO_ENV)
      ).toThrow(UntrustedLoginUrlError);
    });

    it("does not let a remote API send the user to localhost", () => {
      expect(() =>
        assertTrustedLoginUrl("http://localhost:3000/cli/abc", PROD_API, NO_ENV)
      ).toThrow(UntrustedLoginUrlError);
    });
  });

  it("derives trusted origins", () => {
    expect(deriveFrontendOrigin(PROD_API)).toBe("https://knowhow.tyvm.ai");
    expect(deriveFrontendOrigin("https://example.com")).toBeUndefined();
    expect(getTrustedLoginOrigins(PROD_API, NO_ENV).sort()).toEqual(
      ["https://api.knowhow.tyvm.ai", "https://knowhow.tyvm.ai"].sort()
    );
  });
});
