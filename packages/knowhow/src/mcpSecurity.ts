/**
 * Supply-chain helpers for MCP server config entries (CLI-2).
 *
 * `npx -y <pkg>@latest` downloads and executes whatever is newest on npm every
 * time the CLI starts, so a compromised release runs on every developer
 * machine. We pin the default entry to an exact version and warn about any
 * other entry that launches an unpinned package through a package runner.
 *
 * Dependency-free on purpose: imported by config.ts and migrations.ts.
 */

/** Exact @playwright/mcp version used by the default config. Bump deliberately. */
export const PLAYWRIGHT_MCP_VERSION = "0.0.86";
export const PLAYWRIGHT_MCP_PACKAGE = "@playwright/mcp";

export const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

type McpLike = {
  name?: string;
  command?: string;
  args?: string[];
  url?: string;
  autoConnect?: boolean;
  integrity?: string;
};

/** Split `name@version` / `@scope/name@version` into its parts. */
export function splitPackageSpec(spec: string): { name: string; version?: string } {
  const at = spec.indexOf("@", 1);
  if (at === -1) return { name: spec };
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/**
 * Returns the package spec an MCP entry launches through a package runner
 * (npx / bunx / pnpx / `pnpm dlx` / `yarn dlx` / `npm exec`), or undefined if
 * the entry does not use one.
 */
export function getRunnerPackageSpec(mcp: McpLike): string | undefined {
  if (!mcp || typeof mcp.command !== "string" || !Array.isArray(mcp.args)) {
    return undefined;
  }
  const cmd = mcp.command.replace(/\\/g, "/").split("/").pop() || "";
  const base = cmd.replace(/\.(cmd|exe)$/i, "");
  let args = mcp.args.map(String);

  if (base === "npx" || base === "bunx" || base === "pnpx") {
    // fall through
  } else if ((base === "pnpm" || base === "yarn") && args[0] === "dlx") {
    args = args.slice(1);
  } else if (base === "npm" && args[0] === "exec") {
    args = args.slice(1);
  } else if (base === "bun" && args[0] === "x") {
    args = args.slice(1);
  } else {
    return undefined;
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-p" || a === "--package") return args[i + 1];
    if (a.startsWith("--package=")) return a.slice("--package=".length);
    if (a.startsWith("-")) continue;
    return a;
  }
  return undefined;
}

/** True for `1.2.3` / `1.2.3-beta.1` (no ranges, no dist-tags). */
export function isExactVersion(version: string | undefined): version is string {
  return typeof version === "string" && EXACT_VERSION_RE.test(version);
}

/**
 * Replace the package spec an MCP entry launches through a runner with
 * `newSpec` (e.g. "@scope/pkg@1.2.3"), keeping flags and every other arg.
 * Handles `npx -y pkg@x`, `-p pkg@x` and `--package=pkg@x`. Returns false when
 * the entry has no runner package or the spec cannot be located in args.
 */
export function replaceRunnerPackageSpec(mcp: McpLike, newSpec: string): boolean {
  const spec = getRunnerPackageSpec(mcp);
  if (!spec || !mcp.args) return false;
  const idx = mcp.args.findIndex((a) => a === spec || a === `--package=${spec}`);
  if (idx === -1) return false;
  mcp.args[idx] = mcp.args[idx] === spec ? newSpec : `--package=${newSpec}`;
  return true;
}

/** True when a runner-launched package is not pinned to an exact version. */
export function isUnpinnedRunnerPackage(spec: string | undefined): boolean {
  if (!spec) return false;
  // Local paths / URLs are a different trust decision; only flag registry specs.
  if (/^(\.|\/|~|file:|https?:|git\+)/.test(spec)) return false;
  const { version } = splitPackageSpec(spec);
  return !version || !EXACT_VERSION_RE.test(version);
}

/** Names of MCP entries that launch an unpinned package through a runner. */
export function findUnpinnedMcpPackages(
  mcps: McpLike[] | undefined
): { name: string; spec: string }[] {
  const found: { name: string; spec: string }[] = [];
  for (const mcp of Array.isArray(mcps) ? mcps : []) {
    const spec = getRunnerPackageSpec(mcp);
    if (spec && isUnpinnedRunnerPackage(spec)) {
      found.push({ name: mcp.name || "(unnamed)", spec });
    }
  }
  return found;
}

/**
 * Rewrite `@playwright/mcp@latest` (or unversioned) to the pinned version in
 * any runner-based MCP entry. Returns true when something changed. Other
 * packages and already-pinned entries are left untouched.
 */
export function pinPlaywrightMcpEntries(mcps: McpLike[] | undefined): boolean {
  let changed = false;
  for (const mcp of Array.isArray(mcps) ? mcps : []) {
    const spec = getRunnerPackageSpec(mcp);
    if (!spec || !mcp.args) continue;
    const { name, version } = splitPackageSpec(spec);
    if (name !== PLAYWRIGHT_MCP_PACKAGE) continue;
    if (version && version !== "latest") continue; // already pinned / user choice
    const idx = mcp.args.findIndex((a) => a === spec || a.endsWith(spec));
    if (idx === -1) continue;
    mcp.args[idx] = mcp.args[idx].replace(
      spec,
      `${PLAYWRIGHT_MCP_PACKAGE}@${PLAYWRIGHT_MCP_VERSION}`
    );
    changed = true;
  }
  return changed;
}

const warned = new Set<string>();

/** Print (once per label per process) a stderr warning for unpinned MCP packages. */
export function warnUnpinnedMcpPackages(
  mcps: McpLike[] | undefined,
  label: string
): string[] {
  const unpinned = findUnpinnedMcpPackages(mcps);
  if (unpinned.length === 0 || process.env.KNOWHOW_SUPPRESS_MCP_PIN_WARNING === "1") {
    return [];
  }
  if (warned.has(label)) return [];
  warned.add(label);
  const pin = label === "~/.knowhow/knowhow.json" ? "knowhow mcp pin --global" : "knowhow mcp pin";
  console.warn(
    `⚠️  ${label}: Unpinned MCP packages may run new code on startup: ` +
      unpinned.map((u) => `${u.name} (${u.spec})`).join(", ") +
      `.\n  Review and pin only these packages: ${pin}\n  Consider "autoConnect": false. ` +
      `Silence with KNOWHOW_SUPPRESS_MCP_PIN_WARNING=1.`
  );
  return unpinned.map((u) => u.name);
}

/** Pinned = launched through a runner at an exact version AND the registry integrity was recorded (`knowhow mcp install`). */
export function isPinnedMcp(mcp: McpLike): boolean {
  const spec = getRunnerPackageSpec(mcp);
  if (!spec || /^(\.|\/|~|file:|https?:|git\+)/.test(spec)) return false;
  return !isUnpinnedRunnerPackage(spec) && typeof mcp.integrity === "string" && mcp.integrity.length > 0;
}

export type AutoConnectDecision = { connect: boolean; reason: string; refusedExplicit?: boolean };

/**
 * sf4: should this MCP entry connect (= spawn / dial) at startup?
 *  - `autoConnect: false`                          -> never.
 *  - pinned registry package (exact version + integrity) -> yes (default true).
 *  - unpinned registry package via npx/pnpm dlx/...   -> NO, even with `autoConnect: true` (refused, warned):
 *    pin it with `knowhow mcp install` first. Connect on demand with the connectMcpServer tool.
 *  - any other entry (own command, URL)             -> only with an explicit `autoConnect: true`.
 */
export function decideAutoConnect(mcp: McpLike): AutoConnectDecision {
  if (mcp.autoConnect === false) return { connect: false, reason: "autoConnect: false" };
  if (isPinnedMcp(mcp)) return { connect: true, reason: "pinned (exact version + integrity)" };
  const spec = getRunnerPackageSpec(mcp);
  const registryRunner = !!spec && !/^(\.|\/|~|file:|https?:|git\+)/.test(spec);
  if (registryRunner) {
    return {
      connect: false,
      reason: mcp.autoConnect === true
        ? "autoConnect: true refused: package is not pinned to an exact version with integrity (run `knowhow mcp install`)"
        : "not pinned (autoConnect defaults to false for unpinned MCP packages)",
      refusedExplicit: mcp.autoConnect === true,
    };
  }
  if (mcp.autoConnect === true) return { connect: true, reason: "explicit autoConnect: true" };
  return { connect: false, reason: "autoConnect defaults to false unless the entry is pinned or sets autoConnect: true" };
}

/** Test helper. */
export function _resetMcpPinWarnings() {
  warned.clear();
}
