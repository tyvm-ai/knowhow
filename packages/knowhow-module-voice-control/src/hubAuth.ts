import { randomBytes, timingSafeEqual } from "crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

export const HUB_TOKEN_ENV = "KNOWHOW_EYE_HUB_TOKEN";
export const HUB_TOKEN_FILE_ENV = "KNOWHOW_EYE_HUB_TOKEN_FILE";

export function defaultHubTokenPath(): string {
  const fromEnv = process.env[HUB_TOKEN_FILE_ENV]?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), ".knowhow", "modules", "voice-control", "eye-tracking.token");
}

export function generateHubToken(): string {
  return randomBytes(32).toString("hex");
}

export function writeHubToken(token: string, filePath = defaultHubTokenPath()): string {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(filePath, `${token}\n`, { mode: 0o600, encoding: "utf8" });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX chmod
  }
  return filePath;
}

export function removeHubTokenIfMatches(token: string, filePath = defaultHubTokenPath()): void {
  try {
    if (!existsSync(filePath)) return;
    const current = readFileSync(filePath, "utf8").trim();
    if (current === token) {
      unlinkSync(filePath);
    }
  } catch {
    // Best-effort cleanup
  }
}

export function readHubToken(filePath = defaultHubTokenPath()): string | undefined {
  const fromEnv = process.env[HUB_TOKEN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

export function hubAuthHeaders(token = readHubToken()): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

export function isAllowedHost(hostHeader: string | undefined, actualPort: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${actualPort}` ||
    normalized === `localhost:${actualPort}` ||
    normalized === `[::1]:${actualPort}`
  );
}

export function isAllowedOrigin(originHeader: string | undefined, actualPort: number): boolean {
  if (!originHeader) return true;
  const normalized = originHeader.trim().toLowerCase();
  return (
    normalized === `http://127.0.0.1:${actualPort}` ||
    normalized === `http://localhost:${actualPort}` ||
    normalized === `http://[::1]:${actualPort}`
  );
}

export function hasValidBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !expectedToken) return false;
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1].trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}
