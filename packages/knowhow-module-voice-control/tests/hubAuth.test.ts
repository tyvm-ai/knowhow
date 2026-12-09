import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "fs";
import http from "http";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { startEyeTrackingServer } from "../src/eyeTracking";
import {
  defaultHubTokenPath,
  hasValidBearerToken,
  isAllowedHost,
  isAllowedOrigin,
} from "../src/hubAuth";

function rawRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("hubAuth helpers", () => {
  test("isAllowedHost accepts only loopback hosts on the bound port", () => {
    expect(isAllowedHost("127.0.0.1:7465", 7465)).toBe(true);
    expect(isAllowedHost("localhost:7465", 7465)).toBe(true);
    expect(isAllowedHost("LOCALHOST:7465", 7465)).toBe(true);
    expect(isAllowedHost("[::1]:7465", 7465)).toBe(true);

    expect(isAllowedHost(undefined, 7465)).toBe(false);
    expect(isAllowedHost("127.0.0.1:9999", 7465)).toBe(false);
    expect(isAllowedHost("evil.com:7465", 7465)).toBe(false);
    expect(isAllowedHost("127.0.0.1.evil.com:7465", 7465)).toBe(false);
  });

  test("isAllowedOrigin allows absent or matching loopback origins only", () => {
    expect(isAllowedOrigin(undefined, 7465)).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:7465", 7465)).toBe(true);
    expect(isAllowedOrigin("http://localhost:7465", 7465)).toBe(true);
    expect(isAllowedOrigin("http://[::1]:7465", 7465)).toBe(true);

    expect(isAllowedOrigin("https://evil.com", 7465)).toBe(false);
    expect(isAllowedOrigin("http://127.0.0.1:9999", 7465)).toBe(false);
    expect(isAllowedOrigin("null", 7465)).toBe(false);
  });

  test("hasValidBearerToken validates exact Bearer token", () => {
    expect(hasValidBearerToken("Bearer secret-token", "secret-token")).toBe(true);
    expect(hasValidBearerToken("bearer secret-token", "secret-token")).toBe(true);
    expect(hasValidBearerToken("Bearer wrong-token", "secret-token")).toBe(false);
    expect(hasValidBearerToken("Bearer short", "secret-token")).toBe(false);
    expect(hasValidBearerToken("Basic secret-token", "secret-token")).toBe(false);
    expect(hasValidBearerToken(undefined, "secret-token")).toBe(false);
  });

  test("defaultHubTokenPath uses ~/.knowhow/modules/voice-control/eye-tracking.token", () => {
    expect(defaultHubTokenPath()).toBe(
      join(homedir(), ".knowhow", "modules", "voice-control", "eye-tracking.token"),
    );
  });
});

describe("eyeTracking server security", () => {
  test("enforces Host, Origin, and Bearer token authentication and manages 0600 token file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "knowhow-hub-auth-"));
    const modelPath = join(dir, "face.task");
    const tokenFilePath = join(dir, "eye-tracking.token");
    writeFileSync(modelPath, Buffer.alloc(1_000_001));

    const server = await startEyeTrackingServer({
      port: 0,
      open: false,
      modelPath,
      cacheDir: dir,
      worker: false,
      tokenFilePath,
    });
    const port = Number(new URL(server.url).port);

    try {
      // Token file written with 0600 permissions and matching token
      expect(existsSync(tokenFilePath)).toBe(true);
      expect(readFileSync(tokenFilePath, "utf8").trim()).toBe(server.authToken);
      if (process.platform !== "win32") {
        expect(statSync(tokenFilePath).mode & 0o777).toBe(0o600);
      }

      // Bad Host header -> 403 on both / and /api/health
      const badHostRoot = await rawRequest({ port, path: "/", headers: { host: `evil.com:${port}` } });
      expect(badHostRoot.status).toBe(403);
      const badHostApi = await rawRequest({
        port,
        path: "/api/health",
        headers: { host: `evil.com:${port}`, authorization: `Bearer ${server.authToken}` },
      });
      expect(badHostApi.status).toBe(403);

      // Cross-site Origin header -> 403
      const badOrigin = await rawRequest({
        port,
        path: "/api/health",
        headers: {
          host: `127.0.0.1:${port}`,
          origin: "https://evil.example",
          authorization: `Bearer ${server.authToken}`,
        },
      });
      expect(badOrigin.status).toBe(403);

      // Missing or wrong Bearer token on /api/* -> 401
      const noAuth = await fetch(`${server.url}api/health`);
      expect(noAuth.status).toBe(401);
      const wrongAuth = await fetch(`${server.url}api/health`, {
        headers: { authorization: "Bearer wrong-token" },
      });
      expect(wrongAuth.status).toBe(401);

      // Valid Bearer token + loopback Origin -> 200
      const okRes = await rawRequest({
        port,
        path: "/api/health",
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          authorization: `Bearer ${server.authToken}`,
        },
      });
      expect(okRes.status).toBe(200);
      expect(JSON.parse(okRes.body).ok).toBe(true);

      // GET / injects window.__KNOWHOW_EYE_TOKEN__
      const pageRes = await fetch(server.url);
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain(`window.__KNOWHOW_EYE_TOKEN__=${JSON.stringify(server.authToken)}`);
    } finally {
      await server.close();
    }

    // Token file removed on close()
    expect(existsSync(tokenFilePath)).toBe(false);
  });
});
