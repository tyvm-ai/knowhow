import {
  assertTrustedLoginUrl,
  getTrustedLoginOrigins,
  normalizeTrustedList,
  normalizeTrustedOrigin,
  UntrustedLoginUrlError,
} from "../../../src/auth/trustedOrigin";

const PROD_API = "https://api.knowhow.tyvm.ai";
const DEV_API = "https://api.dev.knowhow.tyvm.ai";
const NO_ENV = { trustedFrontendOrigins: [] as string[] };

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

  it("accepts an origin on the explicit trustedFrontendOrigins list (self-hosted)", () => {
    const opts = { trustedFrontendOrigins: ["https://web.corp.example/some/path"] };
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

  it("official APIs map to their fixed frontend; nothing is derived from the URL", () => {
    expect(getTrustedLoginOrigins(PROD_API, NO_ENV).sort()).toEqual(
      ["https://api.knowhow.tyvm.ai", "https://knowhow.tyvm.ai"].sort()
    );
    // sf4: api.<host> -> <host> is no longer inferred for arbitrary hosts.
    expect(getTrustedLoginOrigins("https://api.corp.example", NO_ENV)).toEqual(["https://api.corp.example"]);
    expect(() =>
      assertTrustedLoginUrl("https://corp.example/cli/x", "https://api.corp.example", NO_ENV)
    ).toThrow(UntrustedLoginUrlError);
  });

  it("does not read KNOWHOW_FRONTEND_URL any more", () => {
    const prev = process.env.KNOWHOW_FRONTEND_URL;
    process.env.KNOWHOW_FRONTEND_URL = "https://evil.example";
    try {
      expect(() =>
        assertTrustedLoginUrl("https://evil.example/cli/x", "https://api.corp.example", NO_ENV)
      ).toThrow(UntrustedLoginUrlError);
    } finally {
      if (prev === undefined) delete process.env.KNOWHOW_FRONTEND_URL;
      else process.env.KNOWHOW_FRONTEND_URL = prev;
    }
  });

  it("rejects an origin that is not on the list", () => {
    expect(() =>
      assertTrustedLoginUrl("https://other.corp.example/cli/x", "https://api.corp.example", {
        trustedFrontendOrigins: ["https://web.corp.example"],
      })
    ).toThrow(UntrustedLoginUrlError);
  });

  describe("normalizeTrustedOrigin", () => {
    it("strips path/query and keeps scheme+host+port", () => {
      expect(normalizeTrustedOrigin(" https://Web.Corp.example:8443/a/b?x=1#h ")).toBe("https://web.corp.example:8443");
    });
    it.each(["web.corp.example", "https://user:pw@web.corp.example", "http://web.corp.example", "ftp://x.example", "", 5, null])(
      "drops unusable entry %j",
      (v) => expect(normalizeTrustedOrigin(v as any)).toBeUndefined()
    );
    it("allows http only for loopback and de-duplicates", () => {
      expect(normalizeTrustedList(["http://localhost:3000/x", "http://localhost:3000", "https://a.example", "bad"])).toEqual([
        "http://localhost:3000",
        "https://a.example",
      ]);
      expect(normalizeTrustedList("nope")).toEqual([]);
    });
  });
});
