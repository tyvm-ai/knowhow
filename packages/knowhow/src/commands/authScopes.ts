import fs from "fs";
import type { Command } from "commander";
import { getConfig } from "../config";
import { getActiveRemote, getRemoteByName } from "../remotes";
import {
  approveRequest,
  canonicalScopesHash,
  denyRequest,
  deleteBundle,
  diffScopes,
  editGrant,
  findGrant,
  getBundle,
  getRequestStatus,
  getTokenInfo,
  listBundles,
  listGrants,
  parseDurationMs,
  parseScopeOptions,
  parseSpendLimit,
  parseTtlMinutes,
  putBundle,
  readScopesFile,
  requestScopedToken,
  revokeGrant,
  validateBundle,
  TokenRequestBody,
  TokenExchangeResult,
} from "../auth/scopeTokens";

/** Exit codes for the scoped-token commands (superset of AUTH_EXIT in auth.ts). */
export const SCOPE_EXIT = { APPROVAL_REQUIRED: 6, DENIED: 7, TIMEOUT: 8 } as const;

export class ScopeCommandError extends Error {
  constructor(message: string, public code: number = 1) {
    super(message);
  }
}

export interface ScopeCommandDeps {
  resolveAuthToken: (opts: { remote?: string; ref?: string; identity?: boolean }) => Promise<{ jwt: string; source: string }>;
  fail: (err: unknown) => never;
  /** Poll interval for --wait (tests override). */
  pollMs?: number;
}

export interface CommonOpts {
  remote?: string;
  ref?: string;
  identity?: boolean;
  json?: boolean;
}

/** API url for the selected remote (KNOWHOW_API_URL / activeRemote when none was asked for). */
export async function resolveApiUrl(opts: { remote?: string }): Promise<string> {
  const config = await getConfig();
  if (opts.remote) {
    const name = opts.remote === "prod" ? "origin" : opts.remote;
    const remote = getRemoteByName(config, name);
    if (!remote) throw new ScopeCommandError(`Unknown remote '${opts.remote}'. Add it with: knowhow remote add ${opts.remote} <api-url>`);
    return remote.apiUrl;
  }
  return getActiveRemote(config).apiUrl;
}

/** Human message for a failed API call (HttpError carries `.body`). */
export function describeApiError(e: any): string {
  const body = e?.body;
  const inner = body?.error && typeof body.error === "object" ? body.error : body;
  const detail = inner?.message && inner.message !== "" ? inner.message : undefined;
  const code = body?.code ?? inner?.code;
  if (e?.status && code && detail) return `HTTP ${e.status} ${code}: ${detail}`;
  return e?.message || String(e);
}

export type TokenGranted = Extract<TokenExchangeResult, { kind: "token" }>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TokenCommandOpts extends CommonOpts {
  scope?: string[];
  spendLimit?: string;
  ttl?: string;
  reason?: string;
  wait?: boolean;
  waitTimeout?: string;
}

/**
 * Exchange the current credential for a scoped token. Returns the token; throws ScopeCommandError (exit 6 approval
 * required, 7 denied, 8 timeout). Writes approval details to stderr, never to stdout.
 */
export async function runScopedTokenRequest(opts: TokenCommandOpts, deps: ScopeCommandDeps): Promise<TokenGranted> {
  const scopes = parseScopeOptions(opts.scope);
  if (scopes.length === 0) throw new ScopeCommandError("--scope is required");
  const body: TokenRequestBody = { scopes };
  try {
    if (opts.spendLimit !== undefined) body.spendLimitUsd = parseSpendLimit(opts.spendLimit);
    if (opts.ttl !== undefined) body.ttlMinutes = parseTtlMinutes(opts.ttl);
  } catch (e) {
    throw new ScopeCommandError((e as Error).message);
  }
  if (opts.reason) body.reason = opts.reason;
  const waitMs = opts.wait ? parseDurationMs(opts.waitTimeout ?? "10m") : 0;

  const { jwt } = await deps.resolveAuthToken(opts);
  const apiUrl = await resolveApiUrl(opts);

  let result = await requestScopedToken(apiUrl, jwt, body);
  if (result.kind === "token") return result;

  const pending = result;
  reportApprovalRequired(pending.missingScopes, pending.approveUrl);
  if (!opts.wait) throw new ScopeCommandError("approval required", SCOPE_EXIT.APPROVAL_REQUIRED);

  const deadline = Date.now() + waitMs;
  console.error(`Waiting for approval (up to ${opts.waitTimeout ?? "10m"})...`);
  for (;;) {
    if (Date.now() >= deadline) {
      throw new ScopeCommandError(`Timed out waiting for approval of request ${pending.requestId}`, SCOPE_EXIT.TIMEOUT);
    }
    await sleep(deps.pollMs ?? 3000);
    const st = await getRequestStatus(apiUrl, jwt, pending.requestId);
    if (st.status === "DENIED") throw new ScopeCommandError(`Request ${pending.requestId} was denied`, SCOPE_EXIT.DENIED);
    if (st.status === "APPROVED") {
      result = await requestScopedToken(apiUrl, jwt, body);
      if (result.kind === "token") return result;
      throw new ScopeCommandError("Request was approved but the server still requires approval", SCOPE_EXIT.APPROVAL_REQUIRED);
    }
  }
}

function reportApprovalRequired(missing: string[], approveUrl?: string) {
  const list = missing.join(", ") || "(unknown)";
  console.error(`✗ Approval required for scopes: ${list}`);
  if (approveUrl) console.error(`  Approve at: ${approveUrl}`);
  if (process.env.GITHUB_ACTIONS === "true") {
    console.error(`::error title=Knowhow approval required::Missing scopes: ${list}${approveUrl ? ` - approve at ${approveUrl}` : ""}`);
  }
}


function printJsonOrLines(data: unknown, json: boolean | undefined, lines: () => string[]) {
  if (json) console.log(JSON.stringify(data, null, 2));
  else lines().forEach((l) => console.log(l));
}

export async function runTokenInfo(opts: CommonOpts, deps: ScopeCommandDeps) {
  const { jwt } = await deps.resolveAuthToken(opts);
  const info = await getTokenInfo(await resolveApiUrl(opts), jwt);
  printJsonOrLines(info, opts.json, () => [
    `kind:        ${info?.kind ?? "(unknown)"}`,
    `org:         ${info?.orgId ?? "(none)"}`,
    `principal:   ${info?.principal ? `${info.principal.name ?? info.principal.id} (${info.principal.type})` : "(none)"}`,
    `scopes:      ${(info?.scopes ?? []).join(", ") || "(none)"}`,
    `raw scopes:  ${(info?.rawScopes ?? []).join(", ") || "(none)"}`,
    `spend:       ${info?.spendLimitUsd != null ? `$${info?.spentUsd ?? 0} of $${info.spendLimitUsd}` : "(no limit)"}`,
    `owner tag:   ${info?.ownerTag ?? "(none)"}`,
    `expires:     ${info?.expiresAt ?? "(unknown)"}`,
    `grant:       ${info?.grantId ?? "(none)"}`,
  ]);
}

export interface GrantsCommandOpts extends CommonOpts {
  revoke?: string;
  status?: string;
  /** Grant id, clientKey or a unique part of it: propose an edit setting the grant to exactly --file / --scope. */
  edit?: string;
  file?: string;
  scope?: string[];
  reason?: string;
  spendLimit?: string;
  dryRun?: boolean;
}

const grantRows = (data: any): any[] => (Array.isArray(data) ? data : data?.grants ?? data?.items ?? []);
const plusMinus = (added: string[], removed: string[]) => [
  ...added.map((s) => `  + ${s}`),
  ...removed.map((s) => `  - ${s}`),
];

export async function runGrants(opts: GrantsCommandOpts, deps: ScopeCommandDeps) {
  if (opts.edit !== undefined) return runGrantEdit(opts, deps);
  if (opts.file || opts.scope?.length || opts.dryRun) {
    throw new ScopeCommandError("--file / --scope / --dry-run need --edit <grant>");
  }
  const { jwt } = await deps.resolveAuthToken(opts);
  const apiUrl = await resolveApiUrl(opts);
  if (opts.revoke) {
    await revokeGrant(apiUrl, jwt, opts.revoke);
    console.log(`Revoked grant ${opts.revoke}`);
    return;
  }
  const grants = await listGrants(apiUrl, jwt, opts.status);
  const rows = grantRows(grants);
  printJsonOrLines(grants, opts.json, () =>
    rows.length === 0
      ? ["(no grants)"]
      : rows.map((g) => `${g.id}  ${g.clientKey ?? ""}  [${(g.scopes ?? []).join(", ")}]${g.revokedAt ? "  REVOKED" : ""}`)
  );
}

/**
 * `auth grants --edit <grant> --file scopes.json | --scope ...`: the file / scopes are the COMPLETE target list.
 * Whether that narrows, widens or both is worked out here (and again server-side); the server records a PENDING
 * edit request that changes nothing until an OWNER/ADMIN approves it (`auth requests --approve <id>` or the web page).
 */
async function runGrantEdit(opts: GrantsCommandOpts, deps: ScopeCommandDeps) {
  if (opts.revoke) throw new ScopeCommandError("Use only one of --edit / --revoke");
  if (!opts.edit) throw new ScopeCommandError("--edit needs a grant id or clientKey");
  if (opts.file && opts.scope?.length) throw new ScopeCommandError("Use only one of --file / --scope");
  // Validate input before any credential / network work.
  let target: string[];
  try {
    target = opts.file ? readScopesFile(opts.file, (f) => fs.readFileSync(f, "utf8")) : parseScopeOptions(opts.scope);
  } catch (e) {
    throw new ScopeCommandError((e as Error).message);
  }
  if (target.length === 0) throw new ScopeCommandError("--edit needs the target scopes: --file <scopes.json> or --scope <scope> ...");
  let maxSpendLimitUsd: number | undefined;
  try {
    if (opts.spendLimit !== undefined) maxSpendLimitUsd = parseSpendLimit(opts.spendLimit);
  } catch (e) {
    throw new ScopeCommandError((e as Error).message);
  }

  const { jwt } = await deps.resolveAuthToken(opts);
  const apiUrl = await resolveApiUrl(opts);
  let grant: any;
  try {
    grant = findGrant(grantRows(await listGrants(apiUrl, jwt)), opts.edit);
  } catch (e) {
    if (e instanceof Error && !(e as any).status) throw new ScopeCommandError(e.message);
    throw e;
  }
  const current: string[] = grant.revokedAt ? [] : grant.scopes ?? [];

  if (opts.dryRun) {
    // local preview: bundle names / org: refs are only expanded by the server
    const diff = diffScopes(current, target);
    const unexpanded = target.filter((s) => s.startsWith("org:") || !s.includes(":"));
    const preview = { grant: { id: grant.id, clientKey: grant.clientKey, version: grant.version }, ...diff, target, unexpanded };
    printJsonOrLines(preview, opts.json, () => [
      `Grant ${grant.id}  ${grant.clientKey ?? ""}${grant.revokedAt ? "  (REVOKED)" : ""}`,
      diff.unchanged
        ? `No change: the grant already holds exactly these ${target.length} scopes.`
        : `Would propose: ${current.length} → ${target.length} scopes (+${diff.added.length} / -${diff.removed.length})`,
      ...plusMinus(diff.added, diff.removed),
      ...(unexpanded.length ? [`  (bundle entries expanded by the server: ${unexpanded.join(", ")})`] : []),
      "(dry run: nothing was sent)",
    ]);
    return;
  }

  const res = await editGrant(apiUrl, jwt, grant.id, {
    scopes: target,
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(maxSpendLimitUsd !== undefined ? { maxSpendLimitUsd } : {}),
  });
  const added: string[] = res?.added ?? [];
  const removed: string[] = res?.removed ?? [];
  printJsonOrLines(res, opts.json, () => {
    const head = `Grant ${grant.id}  ${grant.clientKey ?? ""}`;
    if (res?.unchanged) return [head, `No change: the grant already holds exactly these ${target.length} scopes. No request created.`];
    const req = res?.request ?? {};
    return [
      head,
      `Proposed edit: ${current.length} → ${(req.requestedScopes ?? target).length} scopes (+${added.length} / -${removed.length})`,
      ...plusMinus(added, removed),
      `Request ${req.id} is PENDING; the grant is unchanged until it is approved.`,
      ...(res?.approveUrl ? [`  Review:  ${res.approveUrl}`] : []),
      `  Approve: knowhow auth requests${opts.remote ? ` --remote ${opts.remote}` : ""} --approve ${req.id}`,
    ];
  });
}

export async function runRequests(opts: CommonOpts & { approve?: string; deny?: string; reason?: string }, deps: ScopeCommandDeps) {
  if (opts.approve && opts.deny) throw new ScopeCommandError("Use only one of --approve / --deny");
  const { jwt } = await deps.resolveAuthToken(opts);
  const apiUrl = await resolveApiUrl(opts);
  if (opts.approve) {
    const res = await approveRequest(apiUrl, jwt, opts.approve);
    printJsonOrLines(res, opts.json, () => {
      const g = res?.grant;
      const added: string[] = res?.added ?? [];
      const removed: string[] = res?.removed ?? [];
      return [
        `Approved request ${opts.approve}`,
        ...(g
          ? [
              `Grant ${g.id} is now version ${g.version} with ${(g.scopes ?? []).length} scopes` +
                (added.length || removed.length ? ` (+${added.length} / -${removed.length})` : ""),
              ...plusMinus(added, removed),
            ]
          : []),
      ];
    });
    return;
  }
  if (opts.deny) {
    await denyRequest(apiUrl, jwt, opts.deny, opts.reason);
    console.log(`Denied request ${opts.deny}`);
    return;
  }
  const data = await listGrants(apiUrl, jwt, "PENDING");
  const rows: any[] = Array.isArray(data) ? data : data?.requests ?? data?.items ?? [];
  printJsonOrLines(data, opts.json, () =>
    rows.length === 0 ? ["(no pending requests)"] : rows.map(formatRequestLine)
  );
}

/** One line per pending request: a widen request lists what it is missing, an edit its +added / -removed. */
export function formatRequestLine(r: any): string {
  if (r?.kind === "replace") {
    const added: string[] = r.missingScopes ?? [];
    const removed: string[] = r.removedScopes ?? [];
    const diff = [...added.map((s) => `+${s}`), ...removed.map((s) => `-${s}`)].join(", ") || "(spend limit only)";
    return `${r.id}  edit  ${r.clientKey ?? ""}  → ${(r.requestedScopes ?? []).length} scopes: ${diff}`;
  }
  return `${r.id}  ${r.clientKey ?? ""}  missing: ${(r.missingScopes ?? []).join(", ")}`;
}

function printBundleResult(res: any, bundle: { name: string; scopes: string[] }) {
  const sha = res?.sha256 ?? canonicalScopesHash(bundle.scopes);
  console.log(`org:${bundle.name} version ${res?.version ?? "?"} sha256 ${sha}`);
}

export async function runBundle(
  action: string,
  arg: string | undefined,
  opts: CommonOpts & { file?: string },
  deps: ScopeCommandDeps
) {
  // Validate before any credential / network work.
  let bundle: { name: string; description?: string; scopes: string[] } | undefined;
  if (action === "register") {
    if (!opts.file) throw new ScopeCommandError("--file <path.json> is required");
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(opts.file, "utf8"));
    } catch (e) {
      throw new ScopeCommandError(`Cannot read bundle file ${opts.file}: ${(e as Error).message}`);
    }
    const errors = validateBundle(parsed);
    if (errors.length) throw new ScopeCommandError(`Invalid bundle:\n  - ${errors.join("\n  - ")}`);
    bundle = parsed as typeof bundle;
  } else if ((action === "show" || action === "delete") && !arg) {
    throw new ScopeCommandError(`bundle ${action} needs a <name>`);
  } else if (!["list", "show", "delete"].includes(action)) {
    throw new ScopeCommandError(`Unknown bundle action '${action}' (register | list | show | delete)`);
  }

  const { jwt } = await deps.resolveAuthToken(opts);
  const apiUrl = await resolveApiUrl(opts);
  const name = (arg ?? "").replace(/^org:/, "");

  if (action === "register" && bundle) {
    const res = await putBundle(apiUrl, jwt, bundle);
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    else printBundleResult(res, bundle);
  } else if (action === "list") {
    const res = await listBundles(apiUrl, jwt);
    const rows: any[] = Array.isArray(res) ? res : res?.bundles ?? res?.items ?? [];
    printJsonOrLines(res, opts.json, () =>
      rows.length === 0 ? ["(no bundles)"] : rows.map((b) => `org:${b.name}  v${b.version ?? "?"}  ${(b.scopes ?? []).length} scopes`)
    );
  } else if (action === "show") {
    const res = await getBundle(apiUrl, jwt, name);
    printJsonOrLines(res, opts.json, () => [
      `org:${res.name}  version ${res.version ?? "?"}  sha256 ${res.sha256 ?? canonicalScopesHash(res.scopes ?? [])}`,
      ...(res.description ? [res.description] : []),
      ...(res.scopes ?? []).map((s: string) => `  ${s}`),
    ]);
  } else if (action === "delete") {
    await deleteBundle(apiUrl, jwt, name);
    console.log(`Deleted bundle org:${name}`);
  }
}

const collect = (v: string, prev: string[] = []) => [...prev, v];

/** Wire the new `auth` subcommands (info, grants, requests, bundle). `auth token --scope` is wired in auth.ts. */
export function addScopeSubcommands(auth: Command, deps: ScopeCommandDeps): void {
  const run = (fn: () => Promise<void>) => fn().catch((e) => deps.fail(wrapError(e)));
  const common = (c: Command) =>
    c
      .option("--remote <name>", "Remote / org entry: dev, prod, local, <name> (default: active remote)")
      .option("--ref <ref>", "Read this vault reference instead")
      .option("--identity", "Mint a fresh short-lived token from the registered CLI identity")
      .option("--json", "Machine readable output");

  common(auth.command("info").description("Show what the current credential can do (GET /api/auth/token-info)")).action(
    (opts) => run(() => runTokenInfo(opts, deps))
  );

  common(
    auth
      .command("grants")
      .description(
        "List, revoke or edit access grants for your org. --edit <grant> --file scopes.json proposes setting the grant " +
          "to exactly the file's scopes (narrowing and/or widening); approve it with: auth requests --approve <id>"
      )
      .option("--status <status>", "Filter by status")
      .option("--revoke <id>", "Revoke this grant")
      .option("--edit <grant>", "Propose an edit of this grant (id, clientKey, or a unique part of the clientKey)")
      .option("--file <path>", "With --edit: scopes JSON {scopes: [...]} (e.g. .github/knowhow-scopes/*.json) = the full target")
      .option("--scope <scope>", "With --edit: target scope (repeatable / comma-separated) instead of --file", collect, [])
      .option("--reason <text>", "With --edit: why (shown to the approver)")
      .option("--spend-limit <usd>", "With --edit: new max spend limit (USD)")
      .option("--dry-run", "With --edit: only show the diff, do not create a request")
  ).action((opts) => run(() => runGrants(opts, deps)));

  common(
    auth
      .command("requests")
      .description("List pending access requests (CI widen requests and grant edits), or --approve / --deny one")
      .option("--approve <id>", "Approve this request")
      .option("--deny <id>", "Deny this request")
      .option("--reason <text>", "Reason (with --deny)")
  ).action((opts) => run(() => runRequests(opts, deps)));

  common(
    auth
      .command("bundle <action> [name]")
      .description("Org scope bundles: register --file <json> | list | show <name> | delete <name>")
      .option("--file <path>", "Bundle JSON {name, description?, scopes[]} (register)")
  ).action((action: string, name: string | undefined, opts) => run(() => runBundle(action, name, opts, deps)));
}

/** Normalise API errors (HttpError) into ScopeCommandError messages. */
export function wrapError(e: any): unknown {
  if (e instanceof ScopeCommandError || typeof e?.code === "number") return e;
  if (typeof e?.status === "number") return new ScopeCommandError(describeApiError(e));
  return e;
}

export { collect as collectOption };
