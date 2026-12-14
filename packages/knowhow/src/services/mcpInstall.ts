/**
 * `knowhow mcp install` / `knowhow mcp update` (CLI-2): MCP servers that run an
 * npm package through `npx` are always written to config pinned to an EXACT
 * version (and the registry `integrity` seen at pin time). `@latest`, dist-tags
 * and ranges are only ever used as *input*: they are resolved against the npm
 * registry (`npm view`) to the current exact version, npm-style, and that exact
 * version is what lands in the config.
 *
 * npm access goes through an injectable `NpmRegistry` so the logic is unit
 * testable without a network.
 */
import { McpConfig } from "../types";
import {
  getRunnerPackageSpec,
  isExactVersion,
  isUnpinnedRunnerPackage,
  replaceRunnerPackageSpec,
  splitPackageSpec,
} from "../mcpSecurity";
import { runNpm, validateModuleSpec } from "./modules/npmSpec";

export interface ResolvedPackage {
  name: string;
  /** Exact version, never a tag or range. */
  version: string;
  /** SRI string from the registry (`dist.integrity`), when available. */
  integrity?: string;
}

export interface NpmRegistry {
  /**
   * Resolve `name` + (exact version | dist-tag | range | undefined = latest) to
   * the exact version npm would install, plus its registry integrity.
   * Must throw when the package/version does not exist.
   */
  resolve(name: string, requested?: string): ResolvedPackage;
}

/** Real registry: `npm view <name>@<requested> version dist.integrity --json`. */
export const npmRegistry: NpmRegistry = {
  resolve(name, requested) {
    const target = requested ? `${name}@${requested}` : `${name}@latest`;
    // validateModuleSpec guards the argv element (no flags, no metacharacters).
    if (!validateModuleSpec(target)) {
      throw new Error(`Invalid package spec ${JSON.stringify(String(target).slice(0, 80))}`);
    }
    let out: string;
    try {
      out = runNpm(["view", target, "version", "dist.integrity", "--json"], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
      }) as unknown as string;
    } catch (e) {
      const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
      throw new Error(`Could not resolve ${target} from the npm registry (${msg})`);
    }
    return parseNpmView(name, out);
  },
};

/** Parse the JSON `npm view <spec> version dist.integrity --json` prints. */
export function parseNpmView(name: string, output: string): ResolvedPackage {
  let parsed: unknown;
  try {
    parsed = JSON.parse((output ?? "").trim());
  } catch {
    throw new Error(`Unexpected output from npm view for ${name}`);
  }
  // A range matching several versions yields an array (ascending); take the newest.
  const entry = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
  let version: unknown;
  let integrity: unknown;
  if (typeof entry === "string") {
    version = entry; // single field requested -> bare string (older npm / no integrity)
  } else if (entry && typeof entry === "object") {
    const o = entry as Record<string, unknown>;
    version = o["version"];
    integrity = o["dist.integrity"] ?? (o["dist"] as any)?.integrity;
  }
  if (!isExactVersion(version as string)) {
    throw new Error(`npm did not return an exact version for ${name} (got ${JSON.stringify(version)})`);
  }
  return {
    name,
    version: version as string,
    integrity: typeof integrity === "string" && integrity ? integrity : undefined,
  };
}

export interface ParsedInstallSpec {
  name: string;
  /** What the user typed after the name: exact version, tag, range or undefined. */
  requested?: string;
}

/** Validate and split `pkg`, `pkg@1.2.3`, `pkg@latest`, `@scope/pkg@^1`. */
export function parseInstallSpec(raw: string): ParsedInstallSpec {
  if (!validateModuleSpec(raw)) {
    throw new Error(
      `Invalid package spec ${JSON.stringify(String(raw).slice(0, 80))}: only npm registry package names ` +
        `(optionally with @version, @range or @tag) are allowed.`
    );
  }
  const { name, version } = splitPackageSpec(raw);
  return { name, requested: version };
}

/** Default MCP server name for a package: `@playwright/mcp` -> `playwright-mcp`. */
export function defaultMcpName(pkgName: string): string {
  return pkgName.replace(/^@/, "").replace(/\//g, "-");
}

export function pinnedSpec(r: ResolvedPackage): string {
  return `${r.name}@${r.version}`;
}

export interface InstallPlan {
  action: "add" | "update" | "unchanged";
  entry: McpConfig;
  /** Previous exact version (update/unchanged), or "unpinned" / undefined. */
  from?: string;
  to: ResolvedPackage;
  /** Same version as recorded, but the registry now serves different bytes. */
  integrityChanged?: boolean;
}

export interface InstallOptions {
  /** MCP server name (default: derived from package). */
  name?: string;
  /** Re-resolve to the newest version even if one is already pinned and none was requested. */
  update?: boolean;
  /** Extra args appended after the package spec (e.g. ["--headless"]). */
  extraArgs?: string[];
  env?: Record<string, string>;
  autoConnect?: boolean;
}

function findEntryFor(mcps: McpConfig[], name: string, pkg: string): McpConfig | undefined {
  const byName = mcps.find((m) => m.name === name);
  if (byName) return byName;
  return mcps.find((m) => {
    const spec = getRunnerPackageSpec(m);
    return spec ? splitPackageSpec(spec).name === pkg : false;
  });
}

/**
 * Compute what `mcp install <spec>` would do. Pure apart from the registry
 * lookup; does not touch config.
 */
export function planInstall(
  mcps: McpConfig[],
  rawSpec: string,
  opts: InstallOptions = {},
  registry: NpmRegistry = npmRegistry
): InstallPlan {
  const { name: pkg, requested } = parseInstallSpec(rawSpec);
  const serverName = opts.name ?? defaultMcpName(pkg);
  const existing = findEntryFor(mcps, serverName, pkg);

  // What to resolve: an explicit version/range/tag wins. `--update` (or an
  // unpinned existing entry, or a fresh install) resolves to the newest.
  const existingSpec = existing ? getRunnerPackageSpec(existing) : undefined;
  const existingVersion = existingSpec ? splitPackageSpec(existingSpec).version : undefined;
  let toResolve: string | undefined = requested;
  if (!requested && existing && !opts.update && isExactVersion(existingVersion)) {
    toResolve = existingVersion; // keep the pin, but (re)verify integrity below
  }
  const resolved = registry.resolve(pkg, toResolve);

  if (existing) {
    if (existingSpec && splitPackageSpec(existingSpec).name !== pkg) {
      throw new Error(
        `MCP server '${existing.name}' already exists and runs ${existingSpec}, not ${pkg}. Pick another --name.`
      );
    }
    const entry: McpConfig = JSON.parse(JSON.stringify(existing));
    const replaced = replaceRunnerPackageSpec(entry, pinnedSpec(resolved));
    if (!replaced) {
      throw new Error(
        `MCP server '${existing.name}' exists but does not launch ${pkg} through npx; remove it first or pick another --name.`
      );
    }
    const integrityChanged =
      !!entry.integrity &&
      !!resolved.integrity &&
      existingVersion === resolved.version &&
      entry.integrity !== resolved.integrity;
    if (resolved.integrity) entry.integrity = resolved.integrity;
    const unchanged = existingVersion === resolved.version && !integrityChanged && existing.integrity === entry.integrity;
    return {
      action: unchanged ? "unchanged" : "update",
      entry,
      from: isExactVersion(existingVersion) ? existingVersion : "unpinned",
      to: resolved,
      integrityChanged,
    };
  }

  const entry: McpConfig = {
    name: serverName,
    command: "npx",
    args: ["-y", pinnedSpec(resolved), ...(opts.extraArgs ?? [])],
  };
  if (resolved.integrity) entry.integrity = resolved.integrity;
  if (opts.env && Object.keys(opts.env).length) entry.env = opts.env;
  if (opts.autoConnect === false) entry.autoConnect = false;
  return { action: "add", entry, to: resolved };
}

export interface UpdatePlanItem {
  name: string;
  package: string;
  from: string; // exact version or "unpinned"
  to?: ResolvedPackage;
  entry?: McpConfig;
  status: "update" | "pin" | "current" | "integrity-changed" | "error";
  error?: string;
}

/**
 * Compute `mcp update [name]` for local entries launched through npx-style
 * runners. `pin` = was unpinned (@latest / no version) and gets pinned to the
 * current exact version; `update` = pinned older -> newer.
 */
export function planUpdates(
  mcps: McpConfig[],
  opts: { name?: string; to?: string; pinOnly?: boolean } = {},
  registry: NpmRegistry = npmRegistry
): UpdatePlanItem[] {
  const items: UpdatePlanItem[] = [];
  const candidates = mcps.filter((m) => !opts.name || m.name === opts.name);
  if (opts.name && candidates.length === 0) {
    throw new Error(`MCP server '${opts.name}' not found in local config.`);
  }
  for (const mcp of candidates) {
    const spec = getRunnerPackageSpec(mcp);
    if (!spec || /^(\.|\/|~|file:|https?:|git\+)/.test(spec)) {
      if (opts.name) {
        throw new Error(
          `MCP server '${mcp.name}' does not run an npm package through npx/bunx, so there is no version to update.`
        );
      }
      continue;
    }
    const { name: pkg, version } = splitPackageSpec(spec);
    const from = isExactVersion(version) ? version : "unpinned";
    if (opts.pinOnly && from !== "unpinned") continue;
    try {
      const resolved = registry.resolve(pkg, opts.pinOnly ? version || undefined : opts.to);
      const entry: McpConfig = JSON.parse(JSON.stringify(mcp));
      replaceRunnerPackageSpec(entry, pinnedSpec(resolved));
      if (resolved.integrity) entry.integrity = resolved.integrity;
      let status: UpdatePlanItem["status"];
      if (from === "unpinned") status = "pin";
      else if (from !== resolved.version) status = "update";
      else if (mcp.integrity && resolved.integrity && mcp.integrity !== resolved.integrity) {
        status = "integrity-changed";
      } else status = "current";
      items.push({ name: mcp.name, package: pkg, from, to: resolved, entry, status });
    } catch (e) {
      items.push({
        name: mcp.name,
        package: pkg,
        from,
        status: "error",
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return items;
}

/** Apply plan items to `mcps` in place (never touches `integrity-changed` / `error`). Returns names changed. */
export function applyUpdates(mcps: McpConfig[], items: UpdatePlanItem[]): string[] {
  const changed: string[] = [];
  for (const item of items) {
    if ((item.status !== "update" && item.status !== "pin") || !item.entry) continue;
    const idx = mcps.findIndex((m) => m.name === item.name);
    if (idx === -1) continue;
    mcps[idx] = item.entry;
    changed.push(item.name);
  }
  return changed;
}

/**
 * Used by `mcp add`: when a stdio entry runs an unpinned package through a
 * runner, resolve it to an exact version (never persist `@latest`). Mutates
 * `entry`; returns what was pinned, or undefined when nothing needed pinning.
 */
export function pinEntryIfUnpinned(
  entry: McpConfig,
  registry: NpmRegistry = npmRegistry
): ResolvedPackage | undefined {
  const spec = getRunnerPackageSpec(entry);
  if (!spec || !isUnpinnedRunnerPackage(spec)) return undefined;
  const { name, version } = splitPackageSpec(spec);
  if (!validateModuleSpec(name)) {
    throw new Error(`Invalid package name ${JSON.stringify(String(name).slice(0, 80))} in MCP command.`);
  }
  // `foo@latest` / `foo@^1` / `foo` -> exact. A tag/range is resolved, not stored.
  const resolved = registry.resolve(name, version && version !== "latest" ? version : undefined);
  replaceRunnerPackageSpec(entry, pinnedSpec(resolved));
  if (resolved.integrity) entry.integrity = resolved.integrity;
  return resolved;
}
