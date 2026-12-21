import http from "./utils/http";
import fs from "fs";
import os from "os";
import path from "path";
import { ask } from "./utils";
import { getConfig, updateConfig } from "./config";
import { KNOWHOW_API_URL } from "./services/KnowhowClient";
import { BrowserLoginService } from "./auth/browserLogin";
import {
  authenticateWithKey,
  DeviceConfirmationRequiredError,
  hasKeyPair,
  registerPublicKey,
} from "./auth/keyAuth";
import { getDefaultPrivateKeyPath, getOrCreatePublicKey } from "./auth/keyManager";
import { sanitizeJwt, storeJwtForApi, loadJwtForRemote, jwtRefForToken } from "./auth/jwtStore";
import { getOrgIdForApi, setOrgIdForApi } from "./auth/environmentAuth";
import {
  createRemote,
  findRemoteForApi,
  inferRemoteName,
  registerRemote,
  getJwtRef,
} from "./remotes";
import { KnowhowRemote } from "./types";

/**
 * Log in to Knowhow.
 *
 * Strategy (in order):
 *   1. `--jwt`   flag: prompt for a raw JWT and write it to disk.
 *   2. Key auth: if an Ed25519 key and configured organization exist, sign a
 *                server challenge and exchange it for an organization-bound JWT.
 *   3. Browser:  open the browser approval flow (first-time login or key not yet registered).
 *
 * After any successful login the local config is updated with the current user's orgId.
 *
 * @param jwtFlag      True when --jwt flag is passed.
 * @param identityPath Optional path to a specific private key file (--identity flag).
 * @param options.org  `true` (bare `--org`): ignore the saved org and pick one in the browser.
 *                     A string: log in to that org (id or name).
 */
export async function login(
  jwtFlag?: boolean,
  identityPath?: string,
  apiUrl: string = KNOWHOW_API_URL,
  remoteName?: string,
  options: { org?: string | boolean; scopes?: string[] } = {}
): Promise<void> {
  const config = await getConfig();
  const remote = findRemoteForApi(config, apiUrl) ??
    createRemote(remoteName ?? inferRemoteName(apiUrl), apiUrl);

  if (jwtFlag) {
    const jwt = await ask("Enter your JWT: ");
    // Stored under the token's own org (JWT_<HOST>_<ORG>), so pasting another org's token never clobbers this one.
    const jwtRef = await storeJwtForApi(jwt, remote.apiUrl, jwtRefForToken(jwt, remote));
    console.log(`JWT updated successfully in ${jwtRef} (secrets vault).`);
  } else if (options.org === true) {
    // Reset the org: skip key auth (it is bound to the saved org) and let the user choose on the approval page.
    const selectedIdentityPath = identityPath ?? getDefaultPrivateKeyPath();
    console.log("Choose the organization on the browser approval page.");
    await doBrowserLogin(remote, selectedIdentityPath, undefined, false, options.scopes);
    identityPath = selectedIdentityPath;
  } else {
    const selectedIdentityPath = identityPath ?? getDefaultPrivateKeyPath();
    const orgId = typeof options.org === "string" && options.org
      ? await resolveOrgIdForLogin(remote, options.org)
      : getOrgIdForApi(config, remote.apiUrl);
    // True when the server already knows this key (it answered the key challenge), so browser login must not
    // register it again.
    let keyAlreadyRegistered = false;

    // Key auth mints a full-session token, so a scope-limited login must go through the browser flow.
    if (orgId && hasKeyPair(selectedIdentityPath) && !options.scopes?.length) {
      console.log("Found CLI identity — authenticating with public key...");
      try {
        const success = await authenticateWithKey(orgId, remote.apiUrl, selectedIdentityPath);
        if (success) {
          console.log("✅ Successfully authenticated via public key!");
          return await postLoginConfigUpdate(remote, selectedIdentityPath);
        }
        console.warn("Key authentication returned no JWT, falling back to browser login...");
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof DeviceConfirmationRequiredError) {
          keyAlreadyRegistered = true;
          console.warn(`⚠️  ${message}`);
          console.warn("Falling back to browser approval...");
        } else {
          console.warn(`Key authentication failed (${message}), falling back to browser login...`);
        }
      }
    }

    await doBrowserLogin(remote, selectedIdentityPath, orgId, keyAlreadyRegistered, options.scopes);
    identityPath = selectedIdentityPath;
  }

  await postLoginConfigUpdate(remote, identityPath);
}

export interface KnowhowOrgSummary {
  id: string;
  name: string;
  current: boolean;
}

/** Organizations of the user behind the stored JWT for this remote, with the token's current org marked. */
export async function listUserOrgs(
  remote: KnowhowRemote,
  /** Optional `/api/users/me` fetcher, e.g. a KnowhowSimpleClient that renews an expired JWT with the CLI key. */
  fetchMe?: () => Promise<{ data: any }>
): Promise<KnowhowOrgSummary[]> {
  const response = fetchMe
    ? await fetchMe()
    : await http.get(`${remote.apiUrl}/api/users/me`, {
        headers: { Authorization: `Bearer ${await loadJwt(remote)}` },
      });
  const currentOrgId = response.data.orgId;
  const orgs: Array<{
    organizationId: string;
    organization?: { id?: string; name?: string; deletedAt?: string | null };
  }> = response.data.user?.orgs ?? [];
  return orgs
    // Archived orgs are soft-deleted (deletedAt set); hide them like the web app does.
    .filter((org) => !org.organization?.deletedAt)
    .map((org) => ({
      id: org.organizationId,
      name: org.organization?.name ?? org.organizationId,
      current: org.organizationId === currentOrgId,
    }));
}

/** Pick one org by exact id, exact name (case-insensitive), or a unique id prefix / name substring. */
export function matchOrg(orgs: KnowhowOrgSummary[], query: string): KnowhowOrgSummary {
  const q = query.trim().toLowerCase();
  const exact = orgs.filter((o) => o.id.toLowerCase() === q || o.name.toLowerCase() === q);
  const candidates = exact.length > 0
    ? exact
    : orgs.filter((o) => o.id.toLowerCase().startsWith(q) || o.name.toLowerCase().includes(q));
  if (candidates.length === 1) return candidates[0];
  const available = orgs.map((o) => `  ${o.name} - ${o.id}`).join("\n");
  if (candidates.length === 0) {
    throw new Error(`No organization matches '${query}'. Your organizations:\n${available}`);
  }
  throw new Error(
    `'${query}' matches more than one organization:\n` +
      candidates.map((o) => `  ${o.name} - ${o.id}`).join("\n") +
      "\nUse the full name or id."
  );
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Turn `--org <name|id>` into an org id. A full id is used as-is (works without a valid session); a name needs
 * the stored JWT to look up the user's orgs.
 */
async function resolveOrgIdForLogin(remote: KnowhowRemote, query: string): Promise<string> {
  let orgs: KnowhowOrgSummary[];
  try {
    orgs = await listUserOrgs(remote);
  } catch (error) {
    if (UUID_PATTERN.test(query.trim())) return query.trim();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Can't look up organization '${query}' without a valid session (${message}). ` +
        "Pass the organization id instead, or run `knowhow login --org` to pick it in the browser."
    );
  }
  return matchOrg(orgs, query).id;
}

/** Complete browser PKCE, then best-effort bootstrap the selected identity. */
async function doBrowserLogin(
  remote: KnowhowRemote,
  identityPath?: string,
  orgId?: string,
  skipKeyRegistration = false,
  scopes: string[] = []
): Promise<void> {
  console.log("Starting browser-based authentication...");
  try {
    const browserLoginService = scopes.length
      ? new BrowserLoginService(remote.apiUrl, orgId, scopes)
      : new BrowserLoginService(remote.apiUrl, orgId);
    await browserLoginService.login();
    console.log("✅ Successfully authenticated via browser!");

    try {
      if (skipKeyRegistration) return;
      const keyPair = getOrCreatePublicKey(identityPath);
      await registerPublicKey(
        await loadJwt(remote),
        keyPair.publicKeyBase64,
        remote.apiUrl
      );
      console.log(`Registered CLI identity ${keyPair.fingerprint}`);
    } catch (registrationError: unknown) {
      // Browser login remains valid when key registration is unavailable (for
      // example during a rolling backend deployment or for a partial identity).
      const message = registrationError instanceof Error
        ? registrationError.message
        : String(registrationError);
      console.warn(`Could not register CLI identity (${message}). Browser login is still active.`);
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("Browser authentication failed:", msg);
    console.log("You can try manual JWT login with: knowhow login --jwt");
    throw error;
  }
}

function isTemporaryIdentityPath(identityPath: string): boolean {
  const resolvedIdentity = path.resolve(identityPath);
  const temporaryRoots = new Set([os.tmpdir(), "/tmp", "/var/tmp"]);
  return Array.from(temporaryRoots).some((temporaryRoot) => {
    const relativePath = path.relative(path.resolve(temporaryRoot), resolvedIdentity);
    return relativePath !== "" && !relativePath.startsWith("..") && !path.isAbsolute(relativePath);
  });
}

/** After any successful login, update the local config with the current user/org. */
async function postLoginConfigUpdate(
  remote: KnowhowRemote,
  identityPath?: string
): Promise<void> {
  let fetchedUser = false;
  try {
    const storedJwt = await loadJwt(remote);
    const { user, currentOrg } = await checkJwt(storedJwt, remote.apiUrl);
    fetchedUser = true;
    const orgId = currentOrg?.organizationId;

    console.log(
      `Current user: ${user.email}, \nOrganization: ${currentOrg?.organization?.name} - ${currentOrg?.organization?.id}`
    );

    const config = await getConfig();

    if (!config.modelProviders) {
      config.modelProviders = [];
    }

    const hasProvider = config.modelProviders.find(
      (provider: { provider: string }) => provider.provider === "knowhow"
    );
    if (!hasProvider) {
      config.modelProviders.push({ provider: "knowhow" });
    }

    registerRemote(config, orgId ? { ...remote, orgId } : remote);
    config.activeRemote = remote.name;
    if (orgId) {
      setOrgIdForApi(config, remote.apiUrl, orgId);
    }

    if (identityPath && !isTemporaryIdentityPath(identityPath)) {
      config.cliIdentityPath = path.resolve(identityPath);
    } else if (
      config.cliIdentityPath && isTemporaryIdentityPath(config.cliIdentityPath)
    ) {
      delete config.cliIdentityPath;
    }

    await updateConfig(config);
  } catch (error: unknown) {
    if (http.isHttpError(error) && error.response) {
      const errData = (error as any).body ?? {};
      // The API wraps errors as { error: { message } }; older shapes used a top-level message.
      const detail = errData?.error?.message || errData?.message || (error as any).message || "Unknown error";
      throw new Error(`Error: ${(error as any).status} - ${detail}`);
    }
    const reason = (error as Error)?.message ?? String(error);
    if (fetchedUser) {
      // Login itself worked; only persisting the remote/org into .knowhow/knowhow.json failed. Don't blame the JWT.
      console.log(
        `Logged in, but could not save the login settings to .knowhow/knowhow.json: ${reason}\n` +
          "Run 'knowhow init' in your project directory, then 'knowhow login' again."
      );
      return;
    }
    console.log(
      `Error: Unable to fetch user information (${reason}). Please check your JWT and try again.`
    );
  }
}

export async function loadJwt(remote?: KnowhowRemote): Promise<string> {
  // Cloud workers / CI inject KNOWHOW_JWT; honour it like loadKnowhowJwt does instead of requiring a jwt file.
  if (process.env.KNOWHOW_JWT) {
    return sanitizeJwt(process.env.KNOWHOW_JWT);
  }

  const selectedRemote = remote ??
    findRemoteForApi(await getConfig(), KNOWHOW_API_URL) ??
    createRemote(inferRemoteName(KNOWHOW_API_URL), KNOWHOW_API_URL);
  // Org-checked: never another org's token. preferRecent: a login in this process may have just stored a token
  // for a new org that the config does not record yet (postLoginConfigUpdate reads it back to learn the org).
  const { jwt, ref: jwtRef } = await loadJwtForRemote(selectedRemote, { preferRecent: true });

  if (!jwt) {
    throw new Error(
      `Error: no login token in ${jwtRef}. Run \`knowhow login --remote ${selectedRemote.name}\` (or set KNOWHOW_JWT).`
    );
  }

  return jwt;
}

export async function checkJwt(storedJwt: string, apiUrl: string = KNOWHOW_API_URL) {
  const response = await http.get(`${apiUrl}/api/users/me`, {
    headers: {
      Authorization: `Bearer ${storedJwt}`,
    },
  });
  const user = response.data.user;
  const orgs = user.orgs;
  const orgId = response.data.orgId;

  const currentOrg = orgs.find((org: { organizationId: string }) => {
    return org.organizationId === orgId;
  });

  return { user, currentOrg };
}
