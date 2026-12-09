/**
 * Pure helpers for finding literal credentials in a knowhow config and planning
 * their migration to secret references (CLI-5). No I/O here: the CLI command
 * (`knowhow config migrate-secrets`) and the load-time warning share this code.
 *
 * SAFETY: secret values are held in a NON-ENUMERABLE `value` property so that
 * JSON.stringify / console.log / spreading a finding can never leak them. Only
 * `describe*` helpers (paths and names) are meant to be printed.
 */
import {
  TOKEN_PATTERNS,
  SENSITIVE_ENV_NAME,
  LIKELY_SECRET_NAME,
  classifyEnvEntry,
  isSecretCandidate,
} from "./patterns";
import fs from "fs";
import path from "path";
import { expandHome, isCliManagedJwtFile, looksLikeSecretRef } from "./tokenFiles";

export type FindingKind =
  | "mcp-env"
  | "mcp-authorization-token"
  | "mcp-token-file"
  | "mcp-header"
  | "model-api-key"
  | "model-header";

export interface LiteralSecretFinding {
  kind: FindingKind;
  /** Human readable location, e.g. `mcps[github].env.GITHUB_TOKEN` (never a value) */
  path: string;
  /** Server / provider the entry belongs to (used to name the secret) */
  owner: string;
  /** Env var / header / field name */
  key: string;
  reason: string;
  /** Non-enumerable: the literal value */
  readonly value: string;
  /** For `mcp-token-file`: the plaintext file the value was read from (path only) */
  sourceFile?: string;
}

export interface FindOptions {
  /** Detect references. Defaults to the built-in scheme list. */
  isRef?: (value: unknown) => boolean;
  /** Also scan modelProviders[].apiKey / headers */
  includeModelProviders?: boolean;
}

const DEFAULT_REF = /^(?:env|file|vault|secret|keychain|op|bw):\/\/\S+$/i;
export const defaultIsRef = (value: unknown) =>
  typeof value === "string" && DEFAULT_REF.test(value.trim());

const SENSITIVE_HEADER =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:^|[-_])(?:api[-_]?key|key|token|secret|password|auth|credential)s?(?:$|[-_])/i;

function matchesTokenPattern(value: string): string | undefined {
  for (const p of TOKEN_PATTERNS) {
    const re = new RegExp(p.pattern.source, p.pattern.flags.replace("g", ""));
    if (re.test(value)) return p.rule;
  }
  return undefined;
}

function makeFinding(
  base: Omit<LiteralSecretFinding, "value">,
  value: string
): LiteralSecretFinding {
  const f = { ...base } as LiteralSecretFinding;
  Object.defineProperty(f, "value", { value, enumerable: false });
  return f;
}

/** Env values: reuse the shared env classifier, plus known token formats. */
function classifyEnv(name: string, value: string): string | undefined {
  const c = classifyEnvEntry(name, value);
  if (c.secret) return c.reason;
  return matchesTokenPattern(value.trim());
}

/** Header / token fields are credentials by definition when they hold a real literal. */
function classifyHeader(name: string, value: string): string | undefined {
  if (!isSecretCandidate(value)) return undefined;
  if (SENSITIVE_HEADER.test(name) || SENSITIVE_ENV_NAME.test(name) || LIKELY_SECRET_NAME.test(name)) {
    return "sensitive header";
  }
  return matchesTokenPattern(value.trim());
}

/** Find literal (non-reference) credentials. Never returns values in enumerable props. */
export function findLiteralSecrets(config: any, options: FindOptions = {}): LiteralSecretFinding[] {
  const isRef = options.isRef || defaultIsRef;
  const out: LiteralSecretFinding[] = [];
  if (!config || typeof config !== "object") return out;

  const mcps: any[] = Array.isArray(config.mcps) ? config.mcps : [];
  mcps.forEach((mcp, i) => {
    if (!mcp || typeof mcp !== "object") return;
    const owner = String(mcp.name || `mcp${i}`);
    const label = `mcps[${owner}]`;

    for (const [key, value] of Object.entries(mcp.env || {})) {
      if (typeof value !== "string" || !value || isRef(value)) continue;
      const reason = classifyEnv(key, value);
      if (reason) out.push(makeFinding({ kind: "mcp-env", path: `${label}.env.${key}`, owner, key, reason }, value));
    }

    const token = mcp.authorization_token;
    if (typeof token === "string" && token && !isRef(token) && isSecretCandidate(token)) {
      out.push(
        makeFinding(
          { kind: "mcp-authorization-token", path: `${label}.authorization_token`, owner, key: "authorization_token", reason: "credential field" },
          token
        )
      );
    }

    for (const [key, value] of Object.entries(mcp.headers || {})) {
      if (typeof value !== "string" || !value || isRef(value)) continue;
      const reason = classifyHeader(key, value);
      if (reason) out.push(makeFinding({ kind: "mcp-header", path: `${label}.headers.${key}`, owner, key, reason }, value));
    }
  });

  if (options.includeModelProviders) {
    const providers: any[] = Array.isArray(config.modelProviders) ? config.modelProviders : [];
    providers.forEach((p, i) => {
      if (!p || typeof p !== "object") return;
      const owner = String(p.provider || `provider${i}`);
      const label = `modelProviders[${owner}]`;
      if (typeof p.apiKey === "string" && p.apiKey && !isRef(p.apiKey) && isSecretCandidate(p.apiKey)) {
        out.push(
          makeFinding({ kind: "model-api-key", path: `${label}.apiKey`, owner, key: "apiKey", reason: "credential field" }, p.apiKey)
        );
      }
      for (const [key, value] of Object.entries(p.headers || {})) {
        if (typeof value !== "string" || !value || isRef(value)) continue;
        const reason = classifyHeader(key, value);
        if (reason) out.push(makeFinding({ kind: "model-header", path: `${label}.headers.${key}`, owner, key, reason }, value));
      }
    });
  }
  return out;
}

export interface SkippedTokenFile {
  path: string;
  file: string;
  reason: string;
}

/**
 * CLI-5: find `authorization_token_file` entries that point at a plaintext file whose contents should move to
 * the vault. Reads the files (values are non-enumerable on the findings). Skips references, missing/empty
 * files, and legacy login-token files (`.jwt`, `.jwt.<env>`): those are imported by `knowhow secrets migrate-jwt`
 * (group `knowhow`), not by this command.
 */
export function findTokenFileSecrets(
  config: any,
  options: { baseDir?: string; isRef?: (value: unknown) => boolean } = {}
): { findings: LiteralSecretFinding[]; skipped: SkippedTokenFile[] } {
  const isRef = options.isRef || defaultIsRef;
  const baseDir = options.baseDir || process.cwd();
  const findings: LiteralSecretFinding[] = [];
  const skipped: SkippedTokenFile[] = [];
  const mcps: any[] = Array.isArray(config?.mcps) ? config.mcps : [];
  mcps.forEach((mcp, i) => {
    const file = mcp?.authorization_token_file;
    if (typeof file !== "string" || !file.trim()) return;
    if (isRef(file) || looksLikeSecretRef(file)) return;
    const owner = String(mcp.name || `mcp${i}`);
    const label = `mcps[${owner}].authorization_token_file`;
    if (isCliManagedJwtFile(file)) {
      skipped.push({ path: label, file, reason: "login token file: run `knowhow secrets migrate-jwt --apply` (imports it into vault://knowhow/JWT_<HOST>_<ORG>)" });
      return;
    }
    const abs = path.resolve(baseDir, expandHome(file));
    let value: string;
    try {
      if (!fs.statSync(abs).isFile()) throw new Error("not a file");
      value = fs.readFileSync(abs, "utf8").trim();
    } catch {
      skipped.push({ path: label, file, reason: "file not readable" });
      return;
    }
    if (!value) {
      skipped.push({ path: label, file, reason: "file is empty" });
      return;
    }
    const f = makeFinding(
      { kind: "mcp-token-file", path: label, owner, key: "token", reason: "token file contents" },
      value
    );
    f.sourceFile = abs;
    findings.push(f);
  });
  return { findings, skipped };
}

export interface PlannedMove {
  finding: LiteralSecretFinding;
  group: string;
  name: string;
  /** `vault://group/NAME` */
  ref: string;
}

export interface MigrationPlan {
  group: string;
  moves: PlannedMove[];
}

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^[_.-]+|[_.-]+$/g, "");

/**
 * Assign a vault name `<OWNER>_<KEY>` (sanitized, upper case) to every finding.
 * Names are unique within the plan and never overwrite an existing entry that
 * has a different value (`existing`); an identical value is reused (idempotent).
 */
export function planMigration(
  findings: LiteralSecretFinding[],
  options: { group?: string; existing?: Record<string, string> } = {}
): MigrationPlan {
  const group = options.group || "mcp";
  const existing = options.existing || {};
  const taken = new Map<string, string>(Object.entries(existing));
  const moves: PlannedMove[] = [];

  for (const finding of findings) {
    const base = (sanitize(`${finding.owner}_${finding.key}`) || "SECRET").toUpperCase();
    let name = base;
    for (let n = 2; taken.has(name) && taken.get(name) !== finding.value; n++) {
      name = `${base}_${n}`;
    }
    taken.set(name, finding.value);
    moves.push({ finding, group, name, ref: `vault://${group}/${name}` });
  }
  return { group, moves };
}

/** Entries to write to the vault: `{ NAME: value }` (values only handed to the vault). */
export function vaultEntriesForPlan(plan: MigrationPlan): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const m of plan.moves) entries[m.name] = m.finding.value;
  return entries;
}

/** Return a deep copy of `config` with every planned literal replaced by its reference. */
export function applyPlanToConfig<T>(config: T, plan: MigrationPlan): T {
  const next: any = JSON.parse(JSON.stringify(config));
  const mcps: any[] = Array.isArray(next.mcps) ? next.mcps : [];
  const providers: any[] = Array.isArray(next.modelProviders) ? next.modelProviders : [];

  const byOwner = (list: any[], ownerKey: string, fallback: string, owner: string) =>
    list.find((e, i) => e && String(e[ownerKey] || `${fallback}${i}`) === owner);

  for (const { finding: f, ref } of plan.moves) {
    switch (f.kind) {
      case "mcp-env":
        byOwner(mcps, "name", "mcp", f.owner).env[f.key] = ref;
        break;
      case "mcp-authorization-token":
        byOwner(mcps, "name", "mcp", f.owner).authorization_token = ref;
        break;
      case "mcp-token-file":
        byOwner(mcps, "name", "mcp", f.owner).authorization_token_file = ref;
        break;
      case "mcp-header":
        byOwner(mcps, "name", "mcp", f.owner).headers[f.key] = ref;
        break;
      case "model-api-key":
        byOwner(providers, "provider", "provider", f.owner).apiKey = ref;
        break;
      case "model-header":
        byOwner(providers, "provider", "provider", f.owner).headers[f.key] = ref;
        break;
    }
  }
  return next;
}

/** Printable summary lines: paths and target refs only. */
export function describePlan(plan: MigrationPlan): string[] {
  return plan.moves.map((m) => `${m.finding.path}  (${m.finding.reason})  ->  ${m.ref}`);
}

/** Printable list of entry paths (for the load-time warning). */
export function describeFindings(findings: LiteralSecretFinding[]): string[] {
  return findings.map((f) => f.path);
}
