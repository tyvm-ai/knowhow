import { defaultConfig } from "../../../src/config";
import { exchangePublicKeyJwt } from "../../../src/auth/keyAuth";
import { workerIdentityTokenSource } from "../../../src/workers/identityToken";

jest.mock("../../../src/auth/keyAuth", () => ({ exchangePublicKeyJwt: jest.fn() }));
const exchange = jest.mocked(exchangePublicKeyJwt);
const api = "https://api.dev.knowhow.tyvm.ai";
const config = {
  ...defaultConfig,
  cliIdentityPath: "/machine/key",
  remotes: { dev: { name: "dev", apiUrl: api, orgId: "one" } },
};
const token = (org: string, nonce: number) =>
  `header.${Buffer.from(JSON.stringify({ org, nonce })).toString("base64url")}.sig`;

beforeEach(() => exchange.mockReset());

it("mints again on reconnect with the socket API and machine key", async () => {
  exchange.mockResolvedValueOnce(token("one", 1)).mockResolvedValueOnce(token("one", 2));
  const mint = workerIdentityTokenSource(config, api);
  await expect(mint()).resolves.toBe(token("one", 1));
  await expect(mint()).resolves.toBe(token("one", 2));
  expect(exchange).toHaveBeenCalledTimes(2);
  expect(exchange).toHaveBeenCalledWith("one", api, "/machine/key");
});

it("rejects a mismatched token without falling back to a login", async () => {
  exchange.mockResolvedValueOnce(token("two", 1));
  await expect(workerIdentityTokenSource(config, api)()).rejects.toThrow("organization");
});

it("does not borrow the org from a different API", () => {
  expect(() => workerIdentityTokenSource(config, "https://example.org")).toThrow("organization");
  expect(exchange).not.toHaveBeenCalled();
});
