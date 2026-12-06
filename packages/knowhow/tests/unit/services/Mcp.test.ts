import fs from "fs";
import os from "os";
import path from "path";

interface CapturedTransportOptions {
  requestInit?: { headers?: Record<string, string> };
}

let capturedOptions: CapturedTransportOptions | undefined;

jest.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: jest.fn().mockImplementation(
    (_url: URL, options: unknown) => {
      capturedOptions = options as CapturedTransportOptions;
      return { close: jest.fn() };
    }
  ),
}));

import { McpService } from "../../../src/services/Mcp";

describe("McpService JWT file transport", () => {
  let temporaryDirectory: string;
  let tokenFile: string;

  beforeEach(() => {
    capturedOptions = undefined;
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-mcp-"));
    tokenFile = path.join(temporaryDirectory, "remote-token.txt");
  });

  afterEach(() => {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("reads the refreshed JWT when the transport is created", async () => {
    fs.writeFileSync(tokenFile, "expired-jwt");
    fs.writeFileSync(tokenFile, "fresh-jwt");

    await new McpService().createTransport({
      name: "authenticated-remote",
      url: "https://api.example.test/mcp",
      authorization_token_file: tokenFile,
    });

    expect(capturedOptions).toEqual(
      expect.objectContaining({
        requestInit: {
          headers: expect.objectContaining({
            Authorization: "Bearer fresh-jwt",
          }),
        },
      })
    );
  });
});

describe("McpService legacy .knowhow/.jwt token files", () => {
  const saved = process.env.KNOWHOW_JWT;
  afterEach(() => {
    if (saved === undefined) delete process.env.KNOWHOW_JWT;
    else process.env.KNOWHOW_JWT = saved;
  });

  it("no longer reads a .jwt file: points at migrate-jwt unless KNOWHOW_JWT is set", async () => {
    delete process.env.KNOWHOW_JWT;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-mcp-legacy-"));
    try {
      const legacy = path.join(dir, ".jwt");
      fs.writeFileSync(legacy, "plaintext-legacy-token");
      await expect(
        new McpService().createTransport({
          name: "legacy",
          url: "https://api.example.test/mcp",
          authorization_token_file: legacy,
        })
      ).rejects.toThrow(/migrate-jwt/);

      process.env.KNOWHOW_JWT = "env-token";
      await new McpService().createTransport({
        name: "legacy-env",
        url: "https://api.example.test/mcp",
        authorization_token_file: legacy,
      });
      expect(capturedOptions?.requestInit?.headers).toEqual(
        expect.objectContaining({ Authorization: "Bearer env-token" })
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("McpService authorization_token_file (CLI-5)", () => {
  let dir: string;
  beforeEach(() => {
    capturedOptions = undefined;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-mcp5-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("resolves a secret reference through the secrets service, not fs", async () => {
    const svc = new McpService();
    const resolve = jest.fn(async (v: string) => (v === "vault://mcp/REMOTE" ? "vault-token" : v));
    (svc as any).secrets = { resolve };
    await svc.createTransport({
      name: "r",
      url: "https://api.example.test/mcp",
      authorization_token_file: "vault://mcp/REMOTE",
    });
    expect(resolve).toHaveBeenCalledWith("vault://mcp/REMOTE", expect.anything());
    expect(capturedOptions?.requestInit?.headers).toEqual(
      expect.objectContaining({ Authorization: "Bearer vault-token" })
    );
  });

  (process.platform === "win32" ? it.skip : it)("tightens a world-readable plain token file to 0600", async () => {
    const f = path.join(dir, "token.txt");
    fs.writeFileSync(f, "plain-token");
    fs.chmodSync(f, 0o644);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await new McpService().createTransport({
        name: "r2",
        url: "https://api.example.test/mcp",
        authorization_token_file: f,
      });
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
      expect(capturedOptions?.requestInit?.headers).toEqual(
        expect.objectContaining({ Authorization: "Bearer plain-token" })
      );
    } finally {
      warn.mockRestore();
    }
  });
});
