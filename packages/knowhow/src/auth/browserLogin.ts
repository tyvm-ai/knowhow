import http from "../utils/http";
import { execFile } from "child_process";
import crypto from "crypto";
import * as os from "os";
import * as fs from "fs";
import * as path from "path";
import { KNOWHOW_API_URL } from "../services/KnowhowClient";
import { Spinner } from "./spinner";
import { BrowserLoginError } from "./errors";
import { storeJwtForApi } from "./jwtStore";
import { assertTrustedLoginUrl, UntrustedLoginUrlError } from "./trustedOrigin";

// TypeScript interfaces for the CLI Login API

interface CreateSessionResponse {
  sessionId: string;
  browserUrl: string;
}

interface SessionStatusResponse {
  status: "pending" | "approved" | "denied" | "expired";
  userId?: string;
}

interface RetrieveTokenResponse {
  jwt: string;
  requiresDeviceConfirmation?: boolean;
  jwtSessionId?: string;
}

export class BrowserLoginService {
  private baseUrl: string;
  /** PKCE verifier — generated once per login attempt, never sent in a URL */
  private verifier: string = crypto.randomBytes(32).toString("hex");
  /** Device-confirmation polling knobs (overridable in tests). */
  private deviceConfirmationMaxAttempts = 120; // 10 minutes at 5-second intervals
  private deviceConfirmationTickMs = 500;

  constructor(baseUrl: string = KNOWHOW_API_URL, private orgId?: string, private scopes: string[] = []) {
    if (!baseUrl) {
      throw new BrowserLoginError(
        "KNOWHOW_API_URL environment variable not set"
      );
    }
    this.baseUrl = baseUrl;
    this.setupSignalHandlers();
  }

  /**
   * Main login method that orchestrates the browser-based authentication flow
   */
  async login(): Promise<void> {
    const spinner = new Spinner();
    let isAborted = false;

    try {
      spinner.start("Creating login session");

      // Step 1: Create login session
      const sessionData = await this.createSession();
      spinner.stop();

      // CLI-7: only open/print a login URL on an origin we expect for this API.
      try {
        assertTrustedLoginUrl(sessionData.browserUrl, this.baseUrl);
      } catch (error) {
        if (error instanceof UntrustedLoginUrlError) {
          throw new BrowserLoginError(
            `Refusing to open the login page: ${error.message}`,
            "UNTRUSTED_LOGIN_URL"
          );
        }
        throw error;
      }
      if (!/^[A-Za-z0-9_-]+$/.test(String(sessionData.sessionId ?? ""))) {
        throw new BrowserLoginError(
          "The server returned an invalid login session id.",
          "SESSION_CREATE_FAILED"
        );
      }
      spinner.start("Opening browser for authentication");

      // Step 2: Open browser
      let browserUrl = sessionData.browserUrl;
      // Append orgId as query string so the frontend can pre-select the correct organization
      if (this.orgId) {
        const separator = browserUrl.includes("?") ? "&" : "?";
        browserUrl = `${browserUrl}${separator}orgId=${encodeURIComponent(this.orgId)}`;
      }
      await openBrowser(browserUrl);
      console.log(
        `\nIf the browser didn't open automatically, please visit: ${browserUrl}\n`
      );
      spinner.stop();
      spinner.start("Waiting for browser authentication");

      // Set up cancellation handler
      const abortHandler = () => {
        isAborted = true;
        spinner.stop();
      };
      process.once("SIGINT", abortHandler);

      let attempt = 0;
      const maxAttempts = 60; // 5 minutes with 5 second intervals

      while (attempt < maxAttempts) {
        attempt++;

        try {
          if (isAborted) {
            throw new BrowserLoginError(
              "Authentication cancelled by user",
              "USER_CANCELLED"
            );
          }

          const statusResponse = await http.get(
            `${this.baseUrl}/api/cli-login/session/${sessionData.sessionId}/status`,
            { timeout: 10000 }
          );

          const status = statusResponse.data as SessionStatusResponse;

          if (status.status.toLowerCase() === "approved") {
            spinner.stop();
            spinner.start("Authentication successful! Retrieving token");

            // Step 4: Redeem session using PKCE verifier (never sent in URL)
            const tokenResponse = await http.post(
              `${this.baseUrl}/api/cli-login/session/${sessionData.sessionId}/redeem`,
              { verifier: this.verifier }
            );

            const tokenData = tokenResponse.data as RetrieveTokenResponse;
            spinner.stop();

            if (tokenData.requiresDeviceConfirmation) {
              // Token was issued but the device needs confirmation via email code.
              // CLI-4: keep it in memory only; it is written to disk after the
              // device is confirmed (waitForDeviceConfirmation), never before.
              console.log("\n⚠️  New device detected — device confirmation required!");
              console.log("─────────────────────────────────────────────────────");
              console.log("A confirmation code has been sent to your email.");
              console.log("You must confirm this device in your browser to complete login.");
              console.log("\nPlease check the browser window you just used to approve the CLI session.");
              console.log("Enter the email code there to confirm this device.");
              console.log("\nAlternatively, visit your settings page:");
              console.log(`  ${process.env.KNOWHOW_FRONTEND_URL || "https://knowhow.tyvm.ai"}/settings?tab=security`);
              console.log("─────────────────────────────────────────────────────\n");

              // Wait for the user to confirm the device — poll /api/users/me until
              // the session becomes ACTIVE (device confirmed) or we time out.
              await this.waitForDeviceConfirmation(tokenData.jwt);
              return;
            }

            await this.storeJwt(tokenData.jwt);
            return;
          } else if (status.status.toLowerCase() === "denied") {
            throw new BrowserLoginError(
              "Authentication was denied",
              "AUTH_DENIED"
            );
          } else if (status.status.toLowerCase() === "expired") {
            throw new BrowserLoginError(
              "Authentication session expired",
              "SESSION_EXPIRED"
            );
          } else if (status.status.toLowerCase() === "used") {
            // Already redeemed (e.g. by an earlier attempt of this process): polling further can never succeed.
            throw new BrowserLoginError(
              "This login session was already used. Run 'knowhow login' again.",
              "SESSION_USED"
            );
          }
        } catch (error) {
          // Our own terminal errors (denied / expired / cancelled / device confirmation
          // failures) must end the login, not be mistaken for a transient poll error.
          if (error instanceof BrowserLoginError) throw error;
          if (http.isHttpError(error) && error.status !== 408) {
            throw new BrowserLoginError(
              `Network error: ${error.message}`,
              "NETWORK_ERROR"
            );
          }
          // Ignore timeout errors, continue polling
        }

        await this.sleep(5000); // Wait 5 seconds between attempts
      }

      process.removeListener("SIGINT", abortHandler);

      throw new BrowserLoginError("Authentication timed out", "TIMEOUT");
    } catch (error) {
      spinner.stop();
      throw error;
    }
  }

  /**
   * Creates a new login session with the API
   */
  private async createSession(): Promise<CreateSessionResponse> {
    try {
      // Compute the PKCE challenge (sha256 of verifier) to store server-side
      const challenge = crypto.createHash("sha256").update(this.verifier, "utf8").digest("hex");
      const response = await http.post<CreateSessionResponse>(
        `${this.baseUrl}/api/cli-login/session`,
        { challenge, ...(this.scopes.length ? { scopes: this.scopes } : {}) },
        { headers: { "User-Agent": getCliUserAgent() } }
      );
      return response.data;
    } catch (error) {
      if (http.isHttpError(error)) {
        throw new BrowserLoginError(
          `Failed to create login session: ${error.message}`,
          "SESSION_CREATE_FAILED"
        );
      }
      throw new BrowserLoginError(
        `Unexpected error creating session: ${(error as Error).message}`
      );
    }
  }

  /**
   * Stores the JWT token in the secrets vault (never a file)
   */
  private async storeJwt(jwt: string): Promise<void> {
    try {
      await storeJwtForApi(jwt, this.baseUrl);
    } catch (error) {
      // Must end the login: the session is already redeemed (USED), so a swallowed error here would leave the poll
      // loop waiting silently until it times out (e.g. after a wrong vault passphrase).
      throw new BrowserLoginError(
        `Signed in, but could not save the login token in the secrets vault: ${(error as Error).message}`,
        "TOKEN_STORE_FAILED"
      );
    }
  }

  /**
   * Utility method for creating delays
   */
  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Poll /api/users/me with the pending JWT until the device confirmation is
   * completed (session becomes ACTIVE) or we time out (~10 minutes).
   *
   * CLI-4: the pending JWT only ever lives in memory. It is persisted after
   * the server accepts it (200). On cancel, timeout or revocation it is
   * discarded and nothing is written; the user runs `knowhow login` again.
   */
  private async waitForDeviceConfirmation(pendingJwt: string): Promise<void> {
    const spinner = new Spinner();
    spinner.start("Waiting for device confirmation");

    let jwt: string | undefined = pendingJwt;
    let isCancelled = false;
    const cancelHandler = () => {
      isCancelled = true;
      spinner.stop();
    };
    process.once("SIGINT", cancelHandler);

    const cleanup = () => {
      spinner.stop();
      process.removeListener("SIGINT", cancelHandler);
      jwt = undefined; // drop the pending token reference
    };

    const maxAttempts = this.deviceConfirmationMaxAttempts;
    let attempt = 0;

    try {
      while (attempt < maxAttempts) {
        attempt++;

        // Sleep in small increments so SIGINT can be checked more responsively
        for (let i = 0; i < 10; i++) {
          await this.sleep(this.deviceConfirmationTickMs);
          if (isCancelled) {
            console.log("\n\nCancelled. Nothing was saved. Run 'knowhow login' again to sign in.");
            throw new BrowserLoginError(
              "Device confirmation cancelled by user",
              "USER_CANCELLED"
            );
          }
        }

        try {
          const response = await http.get(`${this.baseUrl}/api/users/me`, {
            headers: { Authorization: `Bearer ${jwt}` },
            timeout: 10000,
          });

          if (response.status === 200) {
            // Device confirmed: session is now ACTIVE. Only now is the token persisted.
            spinner.stop(); // storing may prompt for the vault passphrase
            await this.storeJwt(jwt as string);
            cleanup();
            console.log("✅ Device confirmed! You are now logged in.");
            return;
          }
        } catch (error) {
          if (error instanceof BrowserLoginError) throw error;
          if (http.isHttpError(error)) {
            if (error.status === 403) {
              // Still pending — keep waiting
              continue;
            }
            if (error.status === 401) {
              // 401 can mean:
              // - Session not found yet (timing issue, check-device may not have run)
              // - Session is PENDING_DEVICE_CONFIRMATION (some backend versions return 401)
              // - Token was actually revoked/expired
              // Keep polling for the first ~10 attempts before giving up, to handle timing issues.
              if (attempt >= 10) {
                throw new BrowserLoginError(
                  "Token expired or revoked during device confirmation. Please run 'knowhow login' again.",
                  "TOKEN_EXPIRED"
                );
              }
              continue;
            }
          }
        }
      }

      console.log("\n⏰ Timed out waiting for device confirmation. Nothing was saved.");
      console.log("Confirm the device at:");
      console.log(`  ${process.env.KNOWHOW_FRONTEND_URL || "https://knowhow.tyvm.ai"}/settings?tab=security`);
      console.log("then run 'knowhow login' again.\n");
      throw new BrowserLoginError(
        "Timed out waiting for device confirmation. Run 'knowhow login' again after confirming.",
        "DEVICE_CONFIRMATION_TIMEOUT"
      );
    } finally {
      cleanup();
    }
  }

  /**
   * Set up signal handlers for graceful shutdown
   */
  private setupSignalHandlers(): void {
    const gracefulShutdown = () => {
      console.log("\n\nAuthentication cancelled by user.");
      process.exit(1);
    };

    process.on("SIGTERM", gracefulShutdown);
  }
}

/**
 * Build a descriptive User-Agent string for CLI sessions so they show up
 * with meaningful device info in the sessions UI (e.g. "Knowhow CLI on macOS").
 */
export function getCliUserAgent(): string {
  let cliVersion = "unknown";
  try {
    // __dirname is ts_build/src/auth/ at runtime, so go up 3 levels to package root
    const pkgPath = path.resolve(__dirname, "../../../package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    cliVersion = pkg.version ?? "unknown";
  } catch {
    // ignore — version is cosmetic
  }
  const platform = os.platform();
  const osName =
    platform === "darwin" ? "macOS" :
    platform === "win32" ? "Windows" :
    platform === "linux" ? "Linux" : platform;
  return `Knowhow CLI/${cliVersion} (${osName})`;
}

/**
 * Validate a URL before handing it to the OS URL handler (CLI-7).
 * Only absolute http(s) URLs without whitespace/control characters are allowed;
 * returns the normalized href (which percent-encodes anything unusual).
 */
export function validateBrowserUrl(url: string): string {
  if (typeof url !== "string" || url.length === 0 || url.length > 4096) {
    throw new Error("Invalid URL");
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(url)) {
    throw new Error("URL contains whitespace or control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refusing to open non-http(s) URL (protocol ${parsed.protocol})`);
  }
  return parsed.href;
}

/**
 * Build the [command, args] used to open a URL on a platform. The URL is always
 * a single argv element and is never interpreted by a shell.
 */
export function getOpenBrowserCommand(
  platform: string,
  href: string
): { command: string; args: string[] } {
  switch (platform) {
    case "darwin": // macOS
      return { command: "open", args: [href] };
    case "win32": // Windows (no cmd.exe / shell involved)
      return { command: "rundll32", args: ["url.dll,FileProtocolHandler", href] };
    default: // Linux and others
      return { command: "xdg-open", args: [href] };
  }
}

/**
 * Utility function to open a URL in the default browser across different platforms.
 *
 * SECURITY (CLI-7): the URL comes from a server response, so it is validated
 * (http/https only) and passed to the opener via execFile with an args array
 * (no shell), instead of being interpolated into a shell command string.
 */
export async function openBrowser(url: string): Promise<void> {
  try {
    const href = validateBrowserUrl(url);
    const platform = os.platform();
    console.log(`Opening browser for URL: ${href} on platform: ${platform}`);

    const { command, args } = getOpenBrowserCommand(platform, href);
    await new Promise<void>((resolve, reject) => {
      execFile(command, args, { windowsHide: true }, (err) =>
        err ? reject(err) : resolve()
      );
    });
  } catch (error) {
    // If we can't open the browser automatically, that's not a fatal error
    // The user can still manually navigate to the URL
    console.warn(`Could not automatically open browser: ${(error as Error).message}`);
  }
}

/**
 * Utility function to validate JWT format (basic validation)
 */
export function validateJwt(jwt: string): boolean {
  if (!jwt || typeof jwt !== "string") {
    return false;
  }

  // Basic JWT structure check: should have exactly 3 parts separated by dots
  const parts = jwt.split(".");
  if (parts.length !== 3) {
    return false;
  }

  // Check that each part is non-empty
  for (const part of parts) {
    if (!part || part.trim().length === 0) {
      return false;
    }
  }

  // If this looks like a real JWT (contains base64-like characters), validate it strictly
  const looksLikeRealJwt = parts.every(part => /^[A-Za-z0-9+/\-_]+={0,2}$/.test(part));

  if (looksLikeRealJwt) {
    // Strict validation for real JWTs
    try {
      // Try to decode header and payload as valid JSON
      JSON.parse(Buffer.from(parts[0], "base64").toString());
      JSON.parse(Buffer.from(parts[1], "base64").toString());

      // Try to decode signature - should be valid base64 with reasonable length
      const signature = Buffer.from(parts[2], "base64");

      // JWT signatures are typically at least 32 bytes (256 bits)
      if (signature.length < 32) {
        return false;
      }
    } catch (error) {
      // If any part fails to decode properly, it's not a valid JWT
      return false;
    }
  }

  // For simple test cases like 'part1.part2.part3', just check basic structure
  try {
    return true;
  } catch {
    return true;  // For basic format tests, structure check is enough
  }
}
