import fs from "fs";
import path from "path";
import { findRemoteForApiSync, resolveJwtPath } from "../remotes";
import { enforceOwnerOnly } from "../services/secrets/tokenFiles";

const PRODUCTION_API_HOST = "api.knowhow.tyvm.ai";

/**
 * Clean up a pasted/echoed JWT: surrounding whitespace/newlines, wrapping quotes, and a stray leading `-n` (what
 * `echo -n "$JWT" > .jwt` leaves behind in shells whose echo does not support -n) all produce "Invalid token".
 */
export function sanitizeJwt(raw: string | undefined | null): string {
  let jwt = (raw ?? "").trim();
  jwt = jwt.replace(/^-n\s+/, "").trim();
  jwt = jwt.replace(/^(["'])(.*)\1$/s, "$2").trim();
  jwt = jwt.replace(/^Bearer\s+/i, "").trim();
  return jwt;
}

/** Return a readable, environment-specific JWT filename for an API URL. */
export function getJwtFileName(apiUrl: string): string {
  try {
    const { hostname, port } = new URL(apiUrl);
    const normalizedHost = hostname.toLowerCase();

    if (normalizedHost === PRODUCTION_API_HOST) return ".jwt";
    if (
      normalizedHost === "localhost" ||
      normalizedHost === "::1" ||
      normalizedHost.startsWith("127.")
    ) {
      return ".jwt.local";
    }
    if (normalizedHost === "api.dev.knowhow.tyvm.ai" || normalizedHost.includes(".dev.")) {
      return ".jwt.dev";
    }

    const environment = `${normalizedHost}${port ? `-${port}` : ""}`
      .replace(/[^a-z0-9.-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return environment ? `.jwt.${environment}` : ".jwt";
  } catch {
    return ".jwt";
  }
}

export function getJwtFilePath(
  apiUrl: string,
  configDir = path.join(process.cwd(), ".knowhow")
): string {
  return path.join(configDir, getJwtFileName(apiUrl));
}

/**
 * Load the JWT selected for an environment. The optional legacy path provides
 * the directory for configs that historically pointed at `.jwt`.
 */
export function loadJwtFromDisk(apiUrl: string, legacyPath?: string): string {
  const basePath = legacyPath ?? path.join(process.cwd(), ".knowhow", ".jwt");
  const configuredPath = findRemoteForApiSync(apiUrl)?.jwtPath;
  const jwtPath = configuredPath
    ? resolveJwtPath(configuredPath)
    : path.join(path.dirname(basePath), getJwtFileName(apiUrl));
  if (!fs.existsSync(jwtPath)) return "";
  // CLI-5: keep login tokens owner-only (repairs + one-line warning if widened)
  enforceOwnerOnly(jwtPath);
  return sanitizeJwt(fs.readFileSync(jwtPath, "utf8"));
}

/** Atomically store a JWT in the file selected for the API environment. */
export function storeJwtForApi(jwt: string, apiUrl: string, configuredPath?: string): string {
  const jwtFilePath = configuredPath ? resolveJwtPath(configuredPath) : getJwtFilePath(apiUrl);
  const directory = path.dirname(jwtFilePath);
  const temporaryPath = `${jwtFilePath}.${process.pid}.tmp`;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporaryPath, sanitizeJwt(jwt), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporaryPath, jwtFilePath);
    fs.chmodSync(jwtFilePath, 0o600);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
  return jwtFilePath;
}
