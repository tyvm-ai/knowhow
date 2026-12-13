import { getOrgIdFromJwt } from "../auth/environmentAuth";
import { exchangePublicKeyJwt } from "../auth/keyAuth";
import { configuredOrgIdForApi } from "../remotes";
import type { Config } from "../types";

/** Same in-memory challenge exchange as auth token --identity, pinned to the
 * worker socket's API, org and key for the lifetime of this process. */
export function workerIdentityTokenSource(config: Config, apiUrl: string) {
  const orgId = configuredOrgIdForApi(config, apiUrl);
  if (!orgId) throw new Error("No organization configured for the worker API");
  const keyPath = config.cliIdentityPath;
  return async () => {
    const jwt = await exchangePublicKeyJwt(orgId, apiUrl, keyPath);
    if (getOrgIdFromJwt(jwt) !== orgId) {
      throw new Error("Worker identity token does not match the configured organization");
    }
    return jwt;
  };
}
