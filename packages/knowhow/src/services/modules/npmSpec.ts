import { execFileSync, ExecFileSyncOptions } from "child_process";
import * as path from "path";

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

/** Version/range/tag portion of a spec (`undefined` when the spec has no `@…` suffix). */
export function moduleSpecVersion(spec: string): string | undefined {
  const at = spec.indexOf("@", 1);
  return at === -1 ? undefined : spec.slice(at + 1);
}

/** True for registry specs (`name`, `name@x`), false for local paths ("./x", "/abs/x") and anything invalid. */
export function isNpmModuleSpec(spec: unknown): spec is string {
  return (
    typeof spec === "string" &&
    !spec.startsWith(".") &&
    !path.isAbsolute(spec) &&
    validateModuleSpec(spec)
  );
}

const EXACT_VERSION_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const TAG_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;

export type ModuleSpecPin =
  /** `name` or `name@latest`: follows the newest version on update. */
  | { kind: "unpinned"; name: string }
  /** `name@1.2.3`: pinned to exactly this version; `update` leaves it alone. */
  | { kind: "exact"; name: string; version: string }
  /** `name@^1.2.0` / `name@>=1 <2` ...: a semver range. */
  | { kind: "range"; name: string; range: string }
  /** `name@next` ...: a dist-tag other than `latest`. */
  | { kind: "tag"; name: string; tag: string };

/** Classify how (and whether) a module spec pins its version. */
export function classifyModuleSpec(spec: string): ModuleSpecPin {
  const name = moduleSpecName(spec);
  const version = moduleSpecVersion(spec);
  if (version === undefined || version === "" || version === "latest" || version === "*") {
    return { kind: "unpinned", name };
  }
  const exact = EXACT_VERSION_RE.exec(version);
  if (exact) return { kind: "exact", name, version: exact[1] };
  if (TAG_RE.test(version) && !/^[xX]$/.test(version)) return { kind: "tag", name, tag: version };
  return { kind: "range", name, range: version };
}

/**
 * Put `spec` into a config `modules` list. An existing entry for the same package (pinned or not) is REPLACED in
 * place (and further same-package duplicates dropped) so "x" and "x@1.0.0" can never both be configured.
 * Local-path entries are never touched. Returns the new list; does not mutate the input.
 */
export function upsertModuleSpec(
  modules: string[],
  spec: string
): { modules: string[]; previous?: string; changed: boolean } {
  const name = moduleSpecName(spec);
  const out: string[] = [];
  let previous: string | undefined;
  let placed = false;
  let droppedDuplicates = false;
  for (const m of modules) {
    if (isNpmModuleSpec(m) && moduleSpecName(m) === name) {
      if (!placed) {
        out.push(spec);
        placed = true;
        previous = m;
      } else {
        droppedDuplicates = true;
      }
    } else {
      out.push(m);
    }
  }
  if (!placed) out.push(spec);
  return { modules: out, previous, changed: !placed || previous !== spec || droppedDuplicates };
}

/** The configured entry (pinned or not) for package `name`, if any. */
export function findConfiguredModuleSpec(modules: string[], name: string): string | undefined {
  return modules.find((m) => isNpmModuleSpec(m) && moduleSpecName(m) === name);
}

/**
 * Drop entries whose package is already listed earlier (so "x@1.0.0" and "x" load once). The first entry wins.
 * Local paths are de-duplicated only by exact string.
 */
export function dedupeModuleSpecsByName(modules: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of modules) {
    const key = isNpmModuleSpec(m) ? `npm:${moduleSpecName(m)}` : `path:${m}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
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
