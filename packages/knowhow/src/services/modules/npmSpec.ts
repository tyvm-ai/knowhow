import { execFileSync, ExecFileSyncOptions } from "child_process";

/**
 * Strict allow-list for npm package specs that the CLI will hand to `npm`
 * or `require()`. Accepts `name`, `@scope/name`, optionally followed by
 * `@version`, `@range` (no spaces) or `@dist-tag`.
 *
 * Rejects whitespace, shell metacharacters, leading `-` (npm flag injection),
 * URLs/git specs (`git+https:`, `http:`, `file:`), aliases (`npm:`) and paths.
 */
const MODULE_SPEC_RE =
  /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9.^~<>=*+_-]+)?$/i;

export const MAX_MODULE_SPEC_LENGTH = 214;

export function validateModuleSpec(spec: unknown): spec is string {
  return (
    typeof spec === "string" &&
    spec.length > 0 &&
    spec.length <= MAX_MODULE_SPEC_LENGTH &&
    MODULE_SPEC_RE.test(spec)
  );
}

/** Throws a descriptive error if the spec is not a plain registry package spec. */
export function assertModuleSpec(spec: unknown): asserts spec is string {
  if (!validateModuleSpec(spec)) {
    throw new Error(
      `Invalid module spec ${JSON.stringify(
        typeof spec === "string" ? spec.slice(0, 80) : spec
      )}: only npm registry package names (optionally with @version or @tag) are allowed.`
    );
  }
}

/** Package name portion of a validated spec (strips an optional @version). */
export function moduleSpecName(spec: string): string {
  const at = spec.indexOf("@", 1);
  return at === -1 ? spec : spec.slice(0, at);
}

/**
 * Run npm with an argument array (never a shell string). On Windows npm is a
 * `.cmd` shim which needs a shell; callers must only pass validated specs
 * (no shell metacharacters) and paths we control.
 */
export function runNpm(args: string[], options: ExecFileSyncOptions = {}) {
  const isWin = process.platform === "win32";
  return execFileSync(isWin ? "npm.cmd" : "npm", args, {
    ...options,
    ...(isWin ? { shell: true } : {}),
  });
}
