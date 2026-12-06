import { runNpm } from "./npmSpec";
import { InstalledModuleInfo } from "./moduleLock";

/**
 * Decision (security-fixes-5 #14): for ONE release, first-party `@tyvm/*` modules that are installed but have no lock
 * entry (installed before the lock existed) are trusted automatically - no prompt - when the integrity of the
 * installed tarball (npm's own package-lock.json entry) equals the integrity the npm registry publishes for that exact
 * version. Third-party modules keep the strict lock (`knowhow modules install|trust`).
 *
 * This is a migration aid, not a permanent exemption: it is meant to be removed in the release after the one that
 * ships it (FIRST_PARTY_AUTOTRUST_REMOVE_AFTER). `KNOWHOW_FIRST_PARTY_AUTOTRUST=0` turns it off now.
 * It never applies to a module that HAS a lock entry (mismatch / capability growth still refuse), and a module whose
 * integrity cannot be verified (offline, not on the registry, no package-lock integrity) is refused as before.
 */
export const FIRST_PARTY_SCOPE = "@tyvm/";
export const FIRST_PARTY_AUTOTRUST_REMOVE_AFTER = "0.0.178";

export function isFirstPartyModule(name: string): boolean {
  return name.startsWith(FIRST_PARTY_SCOPE) && /^@tyvm\/[a-z0-9][a-z0-9._-]*$/i.test(name);
}

export function isFirstPartyAutoTrustEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.KNOWHOW_FIRST_PARTY_AUTOTRUST || "").toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

/** Integrity (SRI) the npm registry publishes for `name@version`, or undefined when it cannot be fetched. */
export function fetchRegistryIntegrity(name: string, version: string): string | undefined {
  try {
    const out = runNpm(["view", `${name}@${version}`, "dist.integrity", "--json"], {
      timeout: 20_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString("utf8").trim();
    if (!out) return undefined;
    const parsed = JSON.parse(out);
    const value = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
    return typeof value === "string" && value.startsWith("sha") ? value : undefined;
  } catch {
    return undefined;
  }
}

export interface FirstPartyVerdict {
  trusted: boolean;
  reason: string;
}

export function verifyFirstPartyIntegrity(
  name: string,
  installed: Pick<InstalledModuleInfo, "version" | "integrity"> | undefined,
  opts: { env?: NodeJS.ProcessEnv; fetchIntegrity?: (name: string, version: string) => string | undefined } = {}
): FirstPartyVerdict {
  if (!isFirstPartyModule(name)) return { trusted: false, reason: "not a first-party @tyvm module" };
  if (!isFirstPartyAutoTrustEnabled(opts.env)) return { trusted: false, reason: "KNOWHOW_FIRST_PARTY_AUTOTRUST is off" };
  if (!installed?.integrity) return { trusted: false, reason: "no integrity recorded in package-lock.json for the installed version" };
  const registry = (opts.fetchIntegrity ?? fetchRegistryIntegrity)(name, installed.version);
  if (!registry) return { trusted: false, reason: `the npm registry integrity for ${name}@${installed.version} could not be fetched` };
  if (registry !== installed.integrity) {
    return { trusted: false, reason: `installed integrity differs from the npm registry's for ${name}@${installed.version}` };
  }
  return { trusted: true, reason: "installed integrity matches the npm registry" };
}
