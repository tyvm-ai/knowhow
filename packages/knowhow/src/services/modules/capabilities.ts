import * as fs from "fs";
import * as path from "path";

/**
 * SECURITY (sf4, decision 6): module capability declarations.
 *
 * A module declares what it needs in its package.json:
 *
 *   "knowhow": { "capabilities": {
 *     "shell": true,                     // runs programs / shells
 *     "network": true | ["host", ...],   // makes network requests (true = any host)
 *     "filesOutsideProject": true,       // reads/writes outside the project dir (home, tmp, system)
 *     "secrets": true                    // reads credentials / API keys / the vault
 *   } }
 *
 * These are CONSENT + AUDIT, not a sandbox: a module is arbitrary Node code and nothing here stops it exceeding
 * its declaration. What we do enforce is that a module can never silently GAIN a capability: the approved set is
 * recorded in modules.lock.json, and an update that adds one is refused until `knowhow modules trust <name>`.
 *
 * Undeclared means EVERYTHING (the safe default for old modules).
 */

export const CAPABILITY_NAMES = ["filesOutsideProject", "network", "secrets", "shell"] as const;
export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

/** Normalised, canonical form: stable key order, `network` = false | true | sorted unique hosts. */
export interface ModuleCapabilities {
  filesOutsideProject: boolean;
  network: boolean | string[];
  secrets: boolean;
  shell: boolean;
}

export const ALL_CAPABILITIES: ModuleCapabilities = Object.freeze({
  filesOutsideProject: true,
  network: true,
  secrets: true,
  shell: true,
}) as ModuleCapabilities;

export interface CapabilityDeclaration {
  /** Normalised set (everything when undeclared). */
  capabilities: ModuleCapabilities;
  declared: boolean;
}

function normHosts(value: unknown): boolean | string[] {
  if (value === true) return true;
  if (Array.isArray(value)) {
    const hosts = [
      ...new Set(
        value
          .filter((h): h is string => typeof h === "string")
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
      ),
    ].sort();
    // "*" means any host
    if (hosts.includes("*")) return true;
    return hosts.length > 0 ? hosts : false;
  }
  return false;
}

/**
 * Parse `pkg.knowhow.capabilities`. Missing/invalid object -> undeclared (everything). Within a declared object,
 * unknown names are ignored and a missing known name means "not needed" (false); a non-boolean value is
 * treated as true (fail towards more capability, never less).
 */
export function parseCapabilities(pkg: unknown): CapabilityDeclaration {
  const raw = (pkg as { knowhow?: { capabilities?: Record<string, unknown> } } | null | undefined)?.knowhow?.capabilities;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { capabilities: { ...ALL_CAPABILITIES }, declared: false };
  }
  const flag = (v: unknown) => (v === undefined || v === false || v === null ? false : true);
  return {
    declared: true,
    capabilities: {
      filesOutsideProject: flag(raw.filesOutsideProject),
      network: raw.network === undefined ? false : Array.isArray(raw.network) ? normHosts(raw.network) : flag(raw.network),
      secrets: flag(raw.secrets),
      shell: flag(raw.shell),
    },
  };
}

/** Normalise an already-stored set (e.g. read from the lock file). Garbage / missing fields -> capability granted. */
export function normalizeCapabilities(value: unknown): ModuleCapabilities {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...ALL_CAPABILITIES };
  const v = value as Partial<Record<keyof ModuleCapabilities, unknown>>;
  return {
    filesOutsideProject: v.filesOutsideProject !== false,
    network: Array.isArray(v.network) ? normHosts(v.network) : v.network === false ? false : true,
    secrets: v.secrets !== false,
    shell: v.shell !== false,
  };
}

/** Deterministic string (same declaration -> same string). */
export function capabilitiesKey(c: ModuleCapabilities): string {
  return JSON.stringify({
    filesOutsideProject: c.filesOutsideProject,
    network: c.network,
    secrets: c.secrets,
    shell: c.shell,
  });
}

export interface CapabilityDiff {
  /** Human lines like `shell`, `network (api.example.com)`, `network: any host`. */
  added: string[];
  removed: string[];
  /** True when something was added (more privilege than approved). */
  grows: boolean;
}

function netHosts(n: boolean | string[]): Set<string> | "any" | "none" {
  if (n === true) return "any";
  if (n === false) return "none";
  return new Set(n);
}

/** Compare approved -> installed. */
export function diffCapabilities(approved: ModuleCapabilities, installed: ModuleCapabilities): CapabilityDiff {
  const added: string[] = [];
  const removed: string[] = [];
  for (const k of ["shell", "secrets", "filesOutsideProject"] as const) {
    if (installed[k] && !approved[k]) added.push(k);
    if (!installed[k] && approved[k]) removed.push(k);
  }
  const a = netHosts(approved.network);
  const i = netHosts(installed.network);
  if (a === "any") {
    if (i !== "any") removed.push(i === "none" ? "network" : "network: any host -> specific hosts");
  } else if (a === "none") {
    if (i === "any") added.push("network: any host");
    else if (i !== "none") added.push(`network (${[...i].join(", ")})`);
  } else {
    if (i === "any") added.push("network: any host");
    else if (i === "none") removed.push("network");
    else {
      const plus = [...i].filter((h) => !a.has(h));
      const minus = [...a].filter((h) => !i.has(h));
      if (plus.length) added.push(`network hosts (${plus.join(", ")})`);
      if (minus.length) removed.push(`network hosts (${minus.join(", ")})`);
    }
  }
  return { added, removed, grows: added.length > 0 };
}

/** One-line summary: `shell, network, secrets` / `none`. */
export function describeCapabilities(c: ModuleCapabilities): string {
  const out: string[] = [];
  if (c.shell) out.push("shell");
  if (c.network === true) out.push("network (any host)");
  else if (Array.isArray(c.network)) out.push(`network (${c.network.join(", ")})`);
  if (c.filesOutsideProject) out.push("files outside project");
  if (c.secrets) out.push("secrets");
  return out.length ? out.join(", ") : "none";
}

/** Read the declaration from an installed module's package.json. */
export function readModuleCapabilities(moduleDir: string): CapabilityDeclaration {
  try {
    return parseCapabilities(JSON.parse(fs.readFileSync(path.join(moduleDir, "package.json"), "utf8")));
  } catch {
    return { capabilities: { ...ALL_CAPABILITIES }, declared: false };
  }
}
