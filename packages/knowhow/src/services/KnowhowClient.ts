import { createHash } from "crypto";
import { TraceAll } from "../util/Trace";
import http, { HTTP_UNAUTHORIZED_HANDLER, RefreshableHeaders } from "../utils/http";
import fs from "fs";
import { getConfigSync } from "../config";
import { exchangeAvailablePublicKeyJwt, storeJwt } from "../auth/keyAuth";
import { keyPairExists } from "../auth/keyManager";
import { getOrgIdForApi } from "../auth/environmentAuth";
import { jwtMatchesOrg, tryLoadJwtForApiSync } from "../auth/jwtStore";
import { configuredOrgIdForApi, getActiveRemoteSync } from "../remotes";
import { Message } from "../clients/types";
import { getDefaultRedactor } from "./secrets/Redactor";

/** Scrub known secret values from task payloads before they leave the machine. */
function redactPayload<T>(body: T): T {
  return getDefaultRedactor().redactDeep(body).value;
}
import {
  CompletionOptions,
  CompletionResponse,
  EmbeddingOptions,
  EmbeddingResponse,
  AudioTranscriptionOptions,
  AudioTranscriptionResponse,
  AudioGenerationOptions,
  AudioGenerationResponse,
  ImageGenerationOptions,
  ImageGenerationResponse,
  VideoGenerationOptions,
  VideoGenerationResponse,
  VideoStatusOptions,
  VideoStatusResponse,
  FileUploadOptions,
  FileUploadResponse,
  FileDownloadOptions,
  FileDownloadResponse,
} from "../clients";
import { Config } from "../types";

// Remote sync placeholder interfaces
export interface CreateSessionPlaceholderRequest {
  title?: string;
  workerId?: string;
  metadata?: Record<string, any>;
}

/** A client worker as returned by GET /api/worker-tools/ (WorkerToolService.listClientWorkers). */
export interface ClientWorkerInfo {
  id: string;
  clientKind: string | null;
  connected: boolean;
  lastConnected: string;
  userAgent?: string;
  /** phone-companion only */
  companion?: Record<string, unknown> | null;
  tools?: { name: string; description?: string; tier?: string; parameters?: unknown }[];
  toolsError?: string;
  activeGrantIds?: string[];
}

export interface CallClientWorkerToolBody {
  workerId: string;
  tool: string;
  arguments?: Record<string, unknown>;
  approvalId?: string;
  timeoutMs?: number;
}

/** POST /api/worker-tools/call result. status: ok | error | approval_pending | quarantined */
export interface ClientWorkerToolResult {
  tool: string;
  workerId: string;
  tier?: string;
  grantId?: string;
  status: "ok" | "error" | "approval_pending" | "quarantined";
  approval?: { approvalId: string; toolName?: string; args?: Record<string, unknown> };
  workerError?: string;
  untrusted?: boolean;
  injectionSuspected?: boolean;
  heuristicHits?: unknown;
  content?: unknown;
  rawText?: string;
}

export interface CreateSessionPlaceholderResponse {
  sessionId: string;
  orgId: string;
}

/** Execution runtimes a task can run on. Absent/unknown = legacy/unspecified. */
export type TaskRuntime = "knowhow" | "claude-code" | "codex";

export const TASK_RUNTIMES: readonly TaskRuntime[] = ["knowhow", "claude-code", "codex"];

export function isTaskRuntime(value: unknown): value is TaskRuntime {
  return typeof value === "string" && (TASK_RUNTIMES as readonly string[]).includes(value);
}

/**
 * Provider-reported, cumulative per-task usage. Every key is optional: unknown
 * is omitted, never 0. `costUsd` is provider-reported, not billed.
 */
export interface TaskUsage {
  /** Monotonic per task; the backend ignores a seq <= the stored one. */
  seq?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  contextUsed?: number;
  contextSize?: number;
  costUsd?: number;
  /** e.g. "provider" | "estimate" */
  source?: string;
  completeness?: "partial" | "final";
}

/**
 * Additive task metadata any create/update/thread write may carry. `runtime` is
 * the EFFECTIVE runtime (what actually ran); `requestedRuntime` is what the
 * user/parent asked for. A request never implies the effective runtime.
 */
export interface TaskRuntimeFields {
  runtime?: TaskRuntime;
  requestedRuntime?: TaskRuntime;
  /** Effective provider / model */
  provider?: string;
  model?: string;
  usage?: TaskUsage;
}

export interface CreateMessagePlaceholderRequest {
  content: string;
  agentName?: string;
  modelName?: string;
  /** What was requested (never the effective runtime). */
  requestedRuntime?: TaskRuntime;
  runtime?: TaskRuntime;
  provider?: string;
  metadata?: Record<string, any>;
}

export interface CreateMessagePlaceholderResponse {
  messageId: string;
  taskId?: string;
}

// Chat Task interfaces
export interface CreateMessageTaskRequest extends TaskRuntimeFields {
  /** Message to attach the task to (optional when `parentTaskId` is set). */
  messageId?: string;
  prompt: string;
  /**
   * Parent remote task (UUID). The new task becomes a child task attached to the
   * parent's message / chat session (needs a backend that supports it).
   */
  parentTaskId?: string;
}

export interface CreateMessageTaskResponse {
  id: string;
  /** Message the task is attached to (new backends) */
  messageId?: string;
  /** Chat session of that message (new backends) */
  sessionId?: string;
  /** Set when the task was created as a child task (new backends) */
  parentTaskId?: string;
}

export interface UpdateOrgTaskRequest extends TaskRuntimeFields {
  threads: Message[][];
  totalUsdCost: number;
  inProgress: boolean;
  result?: string;
}

export interface UpdateOrgTaskResponse {
  threadCount: Message[][];
  totalCostUsd: number;
  inProgress: boolean;
}

/** Status fields any per-thread write may carry. */
export interface TaskStatusFields extends TaskRuntimeFields {
  inProgress?: boolean;
  totalUsdCost?: number;
  result?: any;
  error?: { message: string; code?: string; details?: any };
}

export interface TaskThreadWriteResponse {
  id: string;
  applied: "appended" | "alreadyApplied" | "replaced" | "noop";
  revision: number;
  /** Stored length of every thread after the write */
  lengths: number[];
  lastHashes?: string[];
  inProgress: boolean;
  /** Owner-written status (servers with desiredStatus report the effective status here for old clients) */
  status: string;
  /** Requested state written by controllers: "paused" | "running" | "cancelled" | null (new servers only) */
  desiredStatus?: string | null;
  /** Bumped on every control write (new servers only) */
  controlVersion?: number;
  totalUsdCost: number;
  updatedAt: string;
  /** Echoed task metadata (new servers only) */
  runtime?: TaskRuntime | null;
  requestedRuntime?: TaskRuntime | null;
  provider?: string | null;
  model?: string | null;
  usage?: (TaskUsage & { updatedAt?: string }) | null;
  /** Unprocessed messages queued for the agent */
  pendingMessages: Array<{ id: string; message: string; role: string; createdAt: string }>;
}

// Agent task synchronization interfaces
export interface TaskDetailsResponse {
  taskId: string;
  /** Task metadata (new servers only) */
  runtime?: TaskRuntime | null;
  requestedRuntime?: TaskRuntime | null;
  provider?: string | null;
  model?: string | null;
  usage?: (TaskUsage & { updatedAt?: string }) | null;
  parentTaskId?: string | null;
  inProgress: boolean;
  status: "running" | "paused" | "killed" | "completed";
  /** Requested state written by controllers (new servers only) */
  desiredStatus?: string | null;
  controlVersion?: number;
  totalUsdCost: number;
  threads: any[][];
  createdAt: string;
  updatedAt: string;
  messageId?: string;
  hasPendingMessages: boolean;
  pendingMessagesCount: number;
  result?: string;
}

export interface GitRepositoryResponse {
  id: string;
  orgId?: string;
  name: string;
  /** hosted repositories: `knowhow://<orgId>/<name>` (lowercase) */
  originUrl: string;
  defaultBranch?: string | null;
  hosting?: "knowhow" | "external" | string;
  bundles?: {
    id: string;
    kind?: string;
    tipSha: string;
    refs?: { name: string; sha: string }[];
    prerequisiteShas?: string[];
    status: string;
  }[];
}

// ---------------------------------------------------------------------------
// Apps (knowhow app publish / env / promote / rollback), routes under /api/apps
// Spec: knowhow-web/.knowhow/tasks/min-app-updates/implementation.md ("API")
// ---------------------------------------------------------------------------

export interface AppRecord {
  id: string;
  slug: string;
  name?: string;
  rootPath?: string;
  /** exact origin of the requested env's frame (prod `{slug}--{appIdHex}`, else `{slug}--{env}--{appIdHex}`) */
  appOrigin?: string;
  /** environment `appOrigin` describes (prod unless GET /apps/{id}?env=) */
  envName?: string;
  /** only on POST /apps/resolve: true when the app was just registered */
  created?: boolean;
  aliases?: string[];
  /** Knowhow repository ("Develop this app" checks it out); null/undefined = no source linked yet */
  sourceRepositoryId?: string | null;
  sourceBranch?: string | null;
  /** app directory inside the repository (null = repository root) */
  sourceSubdir?: string | null;
  [key: string]: unknown;
}

/** PUT /api/apps/{id}/source: `repositoryId: null` detaches the source. */
export interface SetAppSourceRequest {
  repositoryId: string | null;
  branch?: string;
  subdir?: string | null;
}

/** POST /api/apps/{id}/dev-worker */
export interface StartAppDevWorkerRequest {
  env?: string;
}

export interface StartAppDevWorkerResponse {
  cloudWorkerId: string;
  created?: boolean;
  started?: boolean;
  status?: string;
  branch?: string;
}

export interface ResolveAppRequest {
  slug: string;
  rootPath?: string;
  name?: string;
}

export interface AppBuildFileInfo {
  /** path relative to the build output dir, POSIX separators */
  path: string;
  /** hex sha256 of the file content */
  sha256: string;
  size: number;
  contentType: string;
}

export interface CreateAppBuildRequest {
  files: AppBuildFileInfo[];
  manifest: Record<string, unknown>;
  sourceCommit?: string;
}

export interface CreateAppBuildResponse {
  buildId: string;
  status?: string;
  contentHash?: string;
  /** files copied server-side from earlier builds (content-addressed reuse) */
  reused?: number;
  /** only the files whose sha256 is not already stored for this app (presigned PUT urls) */
  uploads: { path: string; uploadUrl: string }[];
  /** true when nothing needs uploading: the build is already `ready` and /complete is not needed */
  ready?: boolean;
}

export interface AppEnvironmentRecord {
  name: string;
  buildId?: string | null;
  branch?: string | null;
  vars?: Record<string, string>;
  dataMode?: "separate" | "shared";
  dataSourceEnv?: string;
  /** the env whose data this env actually reads/writes */
  dataEnv?: string;
  /** secret variable names only (values never leave the server) */
  secretNames?: string[];
  /** exact serving origin of this env (backend-derived: use this, do not rebuild it) */
  origin?: string;
  contentHash?: string | null;
  sourceCommit?: string | null;
  builtAt?: string | null;
  updatedAt?: string;
  url?: string;
  [key: string]: unknown;
}

/** Response of publish / promote / rollback (they share `move()` on the backend). */
export interface AppMoveResponse {
  env: AppEnvironmentRecord;
  publishId: string;
  kind: "publish" | "promote" | "rollback";
  buildId: string;
  previousBuildId: string | null;
  capabilities?: string[];
  versionHash?: string;
  [key: string]: unknown;
}

export interface UpdateAppEnvironmentRequest {
  /** REPLACES the whole vars object (names `[A-Za-z_][A-Za-z0-9_]{0,63}`, string values, max 16 KB) */
  vars?: Record<string, string>;
  /** tracked repo branch; null clears */
  branch?: string | null;
  dataMode?: "separate" | "shared";
  dataSourceEnv?: string;
}

export interface AppPublishRecord {
  id: string;
  appId?: string;
  envName: string;
  buildId?: string | null;
  previousBuildId?: string | null;
  kind: "publish" | "promote" | "rollback" | string;
  sourceCommit?: string | null;
  note?: string | null;
  createdAt?: string;
  [key: string]: unknown;
}

export interface TaskOffloadResponse {
  id: string;
  state: string;
  log?: { at?: string; step?: string; message?: string }[];
  error?: string | null;
  resumedTaskId?: string | null;
  [key: string]: unknown;
}
export interface CloudWorkerRecord {
  id: string;
  name: string;
  status: string;
  workerType?: string;
  sandboxId?: string | null;
  isEphemeral?: boolean | null;
  repoUrl?: string | null;
  workerConfigJson?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SandboxRecord {
  id: string;
  name?: string | null;
  status: string;
  lastSnapshotId?: string | null;
  baseSnapshotId?: string | null;
  cpuCount?: number;
  memoryMb?: number;
  diskGb?: number;
  [key: string]: unknown;
}

/** Body of POST /api/sandboxes/fork. Resizing only works for disk (`disk_only`) checkpoints. */
export interface ForkSandboxBody {
  snapshotId: string;
  name?: string;
  onResumeScript?: string;
  /** integer >= 1 */
  cpuCount?: number;
  /** integer >= 256 */
  memoryMb?: number;
  /** integer >= 1; can only grow vs the snapshot's disk */
  diskGb?: number;
}

/**
 * Body of POST /api/sandboxes/{id}/checkouts. Exactly one of `taskId` (mode A:
 * task workspace incl. WIP) or `repositoryId` (mode B: plain commit/branch).
 */
export interface CreateSandboxCheckoutBody {
  taskId?: string;
  workspaceSnapshotId?: string;
  repositoryId?: string;
  commitSha?: string;
  branch?: string;
  newBranch?: string;
  installDeps?: boolean;
  registerTask?: boolean;
}

export interface SandboxCheckoutCreated {
  id: string;
  sandboxId: string;
  status: "running";
}

export interface SandboxCheckoutRecord {
  id: string;
  sandboxId: string;
  status: "running" | "succeeded" | "failed";
  repoDir?: string;
  cwd?: string;
  commitSha?: string;
  branch?: string;
  verified?: boolean | null;
  error?: string;
  logTail?: string;
}

export interface SandboxSnapshotRecord {
  id: string;
  sandboxId: string;
  label?: string | null;
  status: string;
  snapshotContent?: string;
  sizeBytes?: number | null;
  createdAt: string;
  [key: string]: unknown;
}


export interface OrgWorkerInfo {
  id: string;
  orgId: string;
  userId: string;
  socketId: string;
  /** "knowhow-worker/<ver>/<hostname>" */
  userAgent: string;
  /** worker cwd; "~" or "/home/x/proj" or "C:\\Users\\x\\proj" */
  fsRoot: string;
  connected: boolean;
  lastConnected: string;
  shared: boolean;
  cloudWorkerId: string | null;
  clientKind?: string | null;
  ephemeral?: boolean;
  user?: { id: string; email: string; name: string };
}

export interface PendingMessage {
  id: string;
  message: string;
  role: string;
  createdAt: Date;
  processedAt: Date | null;
}

export interface SendMessageRequest {
  message: string;
  role?: "user" | "system";
}

export interface SendMessageResponse {
  id: string;
  message: string;
}

export interface StatusResponse {
  status: string;
}

export interface MarkProcessedResponse {
  processedCount: number;
}

export interface GitCredentialResponse {
  protocol: string;
  host: string;
  username: string;
  password: string;
  expiresAt: string | null;
}

/**
 * Process-wide cache of the newest JWT minted per API URL. Every `new KnowhowSimpleClient()` (there are dozens of
 * call sites) shares it, so a process whose vault is locked (storeJwt fails) still mints at most once per token
 * lifetime instead of once per client instance.
 */
const processJwtCache = new Map<string, string>();
/** In-flight mint per API URL + org, shared by every client instance so concurrent renewals mint once. */
const inflightJwtMints = new Map<string, Promise<string>>();

/**
 * The org this project uses for `apiUrl`, from config only (never from a stored token): the vault is global and a
 * stored token may belong to another project's org.
 */
function expectedOrgIdForApi(apiUrl: string): string | undefined {
  return configuredOrgIdForApi(getConfigSync(), apiUrl);
}

/** Cache key: one token per (API server, org). A token minted for one org must never serve another. */
function jwtCacheKey(apiUrl: string, orgId: string | undefined): string {
  return `${apiUrl.replace(/\/+$/, "")}|${orgId ?? ""}`;
}

function jwtExpiryMs(jwt: string): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** True when the token is missing or expires within `marginMs`. Tokens without a readable `exp` count as fresh. */
export function jwtExpiresWithin(jwt: string, marginMs = 5 * 60 * 1000): boolean {
  if (!jwt) return true;
  const exp = jwtExpiryMs(jwt);
  return exp !== undefined && exp - Date.now() < marginMs;
}

/** Test hook. */
export function clearProcessJwtCacheForTests() {
  processJwtCache.clear();
  inflightJwtMints.clear();
}

/**
 * A usable token that another client in this process, or another knowhow process (via the shared vault), already
 * obtained and that differs from `current`. Renewal reuses it instead of minting a new one.
 */
function findSharedFreshJwt(
  apiUrl: string,
  current: string,
  orgId: string | undefined = expectedOrgIdForApi(apiUrl)
): string | undefined {
  const candidates = [processJwtCache.get(jwtCacheKey(apiUrl, orgId)), tryLoadJwtForApiSync(apiUrl, undefined, orgId)];
  let best: string | undefined;
  for (const candidate of candidates) {
    if (!candidate || candidate === current || jwtExpiresWithin(candidate)) continue;
    if (!jwtMatchesOrg(candidate, orgId)) continue;
    if (!best || (jwtExpiryMs(candidate) ?? Infinity) > (jwtExpiryMs(best) ?? Infinity)) best = candidate;
  }
  return best;
}

export function loadKnowhowJwt(apiUrl: string = KNOWHOW_API_URL): string {
  // Check env var first — this is how cloud workers/CI runners get auth
  // (injected via KNOWHOW_JWT env var in the runner's .env file by GithubRunnerService).
  // Otherwise the login token comes from the secrets vault (vault://knowhow/JWT_<HOST>_<ORG>); this read never
  // prompts, so it returns "" while the group is still locked (chat/worker unlock it at startup).
  if (process.env.KNOWHOW_JWT) {
    return process.env.KNOWHOW_JWT;
  }

  // Scoped by the org this project's config uses for apiUrl: another project's (or org's) token is never returned.
  const orgId = expectedOrgIdForApi(apiUrl);
  const loaded = tryLoadJwtForApiSync(apiUrl, undefined, orgId);
  const stored = loaded && jwtMatchesOrg(loaded, orgId) ? loaded : "";
  const fromCache = processJwtCache.get(jwtCacheKey(apiUrl, orgId));
  const cached = fromCache && jwtMatchesOrg(fromCache, orgId) ? fromCache : undefined;
  // Prefer the in-process token when the vault is locked/empty or holds an older (expiring) one.
  if (cached && !jwtExpiresWithin(cached) && (!stored || jwtExpiresWithin(stored))) return cached;
  return stored;
}

export const KNOWHOW_API_URL = getActiveRemoteSync().apiUrl;

/**
 * Normalize an org-file folder path to "/a/b/" form. "" and "/" both become "/".
 * The backend stores folder paths with a leading slash, but config/user input
 * may omit it.
 */
export function normalizeOrgFolderPath(folderPath: string | null | undefined): string {
  let p = (folderPath ?? "").trim();
  if (!p.startsWith("/")) p = "/" + p;
  if (!p.endsWith("/")) p = p + "/";
  return p.replace(/\/{2,}/g, "/");
}

/** Normalize a full org-file path (folder + file name) to "/a/b/file" form. */
export function normalizeOrgFilePath(filePath: string): string {
  const lastSlash = filePath.lastIndexOf("/");
  const folder = lastSlash >= 0 ? filePath.substring(0, lastSlash + 1) : "/";
  const fileName = lastSlash >= 0 ? filePath.substring(lastSlash + 1) : filePath;
  return normalizeOrgFolderPath(folder) + fileName;
}

/** Per-task result of an immediate working-set purge (single and bulk endpoints). */
export interface WorkingSetPurgeResult {
  taskId: string;
  /** "purged" | "notFound" | "error" (some stored objects could not be deleted: retry) */
  status?: "purged" | "notFound" | "error";
  deletedSnapshots?: number;
  deletedBundles?: number;
  objectsDeleted?: number;
  versionsDeleted?: number;
  retainedTombstones?: number;
  sharedBundlesRetained?: number;
  failures?: number;
  error?: string;
}

@TraceAll()
export class KnowhowSimpleClient {
  headers: RefreshableHeaders = {};
  jwtValidated = false;
  private readonly canRefreshJwt: boolean;
  private refreshPromise?: Promise<void>;

  constructor(
    private baseUrl = KNOWHOW_API_URL,
    jwt?: string
  ) {
    // Explicit tokens (including KNOWHOW_JWT worker credentials) have no
    // corresponding local identity and must never trigger interactive renewal.
    this.canRefreshJwt = jwt === undefined && !process.env.KNOWHOW_JWT;
    this.jwt = jwt ?? loadKnowhowJwt(this.baseUrl);
    this.setJwt(this.jwt);
    if (this.canRefreshJwt) {
      Object.defineProperty(this.headers, HTTP_UNAUTHORIZED_HANDLER, {
        enumerable: false,
        value: () => this.renewJwt(true),
      });
    }
  }

  private jwt: string;

  /**
   * Reload the JWT from the vault (useful after login refreshes the token).
   */
  refreshJwt() {
    const freshJwt = loadKnowhowJwt(this.baseUrl);
    if (freshJwt) {
      this.setJwt(freshJwt);
      this.jwtValidated = false;
    }
  }

  setJwt(jwt: string) {
    this.jwt = jwt;
    // Keep this object stable: the HTTP wrapper retries with the same reference.
    this.headers.Authorization = `Bearer ${this.jwt}`;
  }

  private jwtExpiresSoon(): boolean {
    return jwtExpiresWithin(this.jwt);
  }

  private async renewJwt(force = false): Promise<void> {
    if (!this.canRefreshJwt) return;
    if (!force && !this.jwtExpiresSoon()) return;
    if (this.refreshPromise) return this.refreshPromise;

    // Another client in this process, or another knowhow process (shared vault), may already hold a newer token:
    // reuse it rather than minting one (each mint costs 2 rate-limited challenge/authenticate calls).
    const expectedOrgId = expectedOrgIdForApi(this.baseUrl);
    const shared = findSharedFreshJwt(this.baseUrl, this.jwt, expectedOrgId);
    if (shared) {
      this.setJwt(shared);
      this.jwtValidated = false;
      return;
    }

    this.refreshPromise = (async () => {
      const config = getConfigSync();
      const identityPath = config.cliIdentityPath;
      // The configured org wins; only fall back to getOrgIdForApi (which may read the org from a token) without one.
      const orgId = expectedOrgId || getOrgIdForApi(config, this.baseUrl);
      if (!orgId || (!keyPairExists(identityPath) && !keyPairExists())) {
        throw new Error("JWT expired and the CLI identity is unavailable. Please run `knowhow login` again.");
      }
      try {
        // Keyed like loadKnowhowJwt's lookup (the configured org), so a token minted here is found again there.
        const mintKey = jwtCacheKey(this.baseUrl, expectedOrgId);
        let mint = inflightJwtMints.get(mintKey);
        if (!mint) {
          const baseUrl = this.baseUrl;
          mint = (async () => {
            const minted = await exchangeAvailablePublicKeyJwt(orgId, baseUrl, identityPath);
            processJwtCache.set(mintKey, minted);
            // Persisting is best-effort and NEVER prompts: this runs in the background (e.g. model loading while
            // `knowhow login` waits for the browser), so a passphrase prompt here would collide with the foreground
            // UI and use up the user's tries. With a locked vault the identity itself is the durable credential,
            // so the renewed token stays in memory (processJwtCache) only.
            try {
              await storeJwt(minted, baseUrl, { prompt: false });
            } catch {
              // keep the token in memory only
            }
            return minted;
          })().finally(() => inflightJwtMints.delete(mintKey));
          inflightJwtMints.set(mintKey, mint);
        }
        const freshJwt = await mint;
        this.setJwt(freshJwt);
        this.jwtValidated = true;
      } catch (error) {
        throw new Error(
          "Unable to renew the CLI session; the identity may have been revoked. Please run `knowhow login` again.",
          { cause: error }
        );
      }
    })().finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  async checkJwt() {
    await this.renewJwt();

    if (!this.jwt) {
      throw new Error(
        "No JWT found. Run `knowhow login` (a locked vault is unlocked automatically when knowhow starts in a terminal)."
      );
    }

    if (!this.jwtValidated) {
      try {
        this.jwtValidated = true;
        const response = await this.me();
        const user = response.data.user;
        const orgs = user.orgs;
        const orgId = response.data.orgId;
        const currentOrg = orgs.find((org) => {
          return org.organizationId === orgId;
        });
      } catch (error) {
        this.jwtValidated = false;
        if (error instanceof Error && error.message.includes("renew the CLI session")) {
          throw error;
        }
        throw new Error("Invalid JWT. Please login again.");
      }
    }
  }

  async me() {
    if (!this.jwt) {
      throw new Error(
        "No JWT found. Run `knowhow login` (a locked vault is unlocked automatically when knowhow starts in a terminal)."
      );
    }

    return http.get(`${this.baseUrl}/api/users/me`, {
      headers: this.headers,
    });
  }

  /**
   * GET /api/worker-tools/ — the user's own connected CLIENT workers (mobile app, phone companion, browser,
   * extension, desktop) with clientKind, tools (+ consent tier) and active grants.
   */
  async listClientWorkersRaw(includeTools = true) {
    await this.checkJwt();
    return http.get<ClientWorkerInfo[]>(
      `${this.baseUrl}/api/worker-tools/?includeTools=${includeTools ? "true" : "false"}`,
      { headers: this.headers, timeout: 60000 }
    );
  }

  /**
   * POST /api/worker-tools/call — call one tool on one client worker without an agent run. The backend applies
   * session grants / approval tiers: mutating tools answer `status: "approval_pending"` until the user approves on
   * the worker UI, then retry with `approvalId`.
   */
  async callClientWorkerTool(body: CallClientWorkerToolBody) {
    await this.checkJwt();
    return http.post<ClientWorkerToolResult>(
      `${this.baseUrl}/api/worker-tools/call`,
      body,
      {
        headers: this.headers,
        timeout: (body.timeoutMs ?? 60000) + 15000,
      }
    );
  }

  async getPresignedUploadUrl(source: Config["embedSources"][0]) {
    await this.checkJwt();
    const id = source.remoteId;
    const presignedUrlResp = await http.post(
      `${this.baseUrl}/api/org-embeddings/${id}/upload`,
      {},
      {
        headers: this.headers,
      }
    );

    console.log(presignedUrlResp.data);

    const presignedUrl = presignedUrlResp.data.uploadUrl;
    return presignedUrl;
  }

  async getPresignedDownloadUrl(source: Config["embedSources"][0]) {
    await this.checkJwt();
    const id = source.remoteId;
    const presignedUrlResp = await http.post(
      `${this.baseUrl}/api/org-embeddings/${id}/download`,
      {},
      {
        headers: this.headers,
      }
    );

    const presignedUrl = presignedUrlResp.data.downloadUrl;
    return presignedUrl;
  }

  async getOrgEmbedding(id: string) {
    await this.checkJwt();
    const resp = await http.get(
      `${this.baseUrl}/api/org-embeddings/${id}`,
      {
        headers: this.headers,
      }
    );
    return resp.data as { id: string; modelName: string; name: string; [key: string]: unknown };
  }

  async updateEmbeddingMetadata(
    id: string,
    data: {
      inputGlob?: string;
      outputPath?: string;
      chunkSize?: number;
      remoteType?: string;
    }
  ) {
    await this.checkJwt();
    return http.put(`${this.baseUrl}/api/org-embeddings/${id}`, data, {
      headers: this.headers,
    });
  }

  async createChatCompletion(options: CompletionOptions) {
    await this.checkJwt();
    return http.post<CompletionResponse>(
      `${this.baseUrl}/api/proxy/v1/chat/completions`,
      options,
      {
        headers: this.headers,
      }
    );
  }

  /**
   * Start a (sandbox) cloud worker.
   * snapshotId: string = resume from that snapshot, false = clean cold start,
   * omitted = auto-resume from the sandbox's lastSnapshotId.
   */
  async startCloudWorkerRaw(id: string, body?: { snapshotId?: string | false }) {
    await this.checkJwt();
    return http.post<CloudWorkerRecord>(
      `${this.baseUrl}/api/cloud-workers/${id}/start`,
      body ?? {},
      { headers: this.headers, timeout: 120000 }
    );
  }

  /** Stop a (sandbox) cloud worker, optionally snapshotting first. */
  async stopCloudWorkerRaw(id: string, body?: { snapshot?: boolean }) {
    await this.checkJwt();
    return http.post<CloudWorkerRecord>(
      `${this.baseUrl}/api/cloud-workers/${id}/stop`,
      body ?? {},
      { headers: this.headers, timeout: 180000 }
    );
  }

  /** DELETE /api/cloud-workers/{id} (also destroys its sandbox if still alive). */
  async deleteCloudWorkerRaw(id: string) {
    await this.checkJwt();
    return http.delete<any>(`${this.baseUrl}/api/cloud-workers/${id}`, {
      headers: this.headers,
      timeout: 120000,
    });
  }

  /** GET /api/cloud-workers/{id} with the full record (sandboxId etc). */
  async getCloudWorkerRecord(id: string) {
    await this.checkJwt();
    return http.get<CloudWorkerRecord>(
      `${this.baseUrl}/api/cloud-workers/${id}`,
      { headers: this.headers }
    );
  }

  /** GET /api/sandboxes/{id} */
  async getSandbox(sandboxId: string) {
    await this.checkJwt();
    return http.get<SandboxRecord>(
      `${this.baseUrl}/api/sandboxes/${sandboxId}`,
      { headers: this.headers }
    );
  }

  /** GET /api/sandboxes (includes destroyed sandboxes) */
  async listSandboxes() {
    await this.checkJwt();
    return http.get<SandboxRecord[]>(`${this.baseUrl}/api/sandboxes`, {
      headers: this.headers,
    });
  }

  /** GET /api/sandboxes/{id}/snapshots */
  async listSandboxSnapshots(sandboxId: string) {
    await this.checkJwt();
    return http.get<SandboxSnapshotRecord[]>(
      `${this.baseUrl}/api/sandboxes/${sandboxId}/snapshots`,
      { headers: this.headers }
    );
  }

  /** GET /api/org-snapshots */
  async listOrgSnapshots() {
    await this.checkJwt();
    return http.get<SandboxSnapshotRecord[]>(
      `${this.baseUrl}/api/org-snapshots`,
      { headers: this.headers }
    );
  }

  /** POST /api/sandboxes/fork — new sandbox from a ready snapshot, started. */
  async forkSandboxFromSnapshot(body: ForkSandboxBody) {
    await this.checkJwt();
    // The response IS the sandbox record (top level, not `{ sandbox }`).
    return http.post<SandboxRecord>(`${this.baseUrl}/api/sandboxes/fork`, body, {
      headers: this.headers,
      timeout: 120000,
    });
  }

  /** POST /api/sandboxes/{id}/checkouts — start materializing a git tree inside a running sandbox. */
  async createSandboxCheckout(sandboxId: string, body: CreateSandboxCheckoutBody) {
    await this.checkJwt();
    return http.post<SandboxCheckoutCreated>(
      `${this.baseUrl}/api/sandboxes/${sandboxId}/checkouts`,
      body,
      { headers: this.headers, timeout: 120000 }
    );
  }

  /** GET /api/sandboxes/{id}/checkouts/{checkoutId} */
  async getSandboxCheckout(sandboxId: string, checkoutId: string) {
    await this.checkJwt();
    return http.get<SandboxCheckoutRecord>(
      `${this.baseUrl}/api/sandboxes/${sandboxId}/checkouts/${checkoutId}`,
      { headers: this.headers }
    );
  }

  /** DELETE /api/sandboxes/{id} — destroys the sandbox. */
  async destroySandbox(sandboxId: string) {
    await this.checkJwt();
    return http.delete<any>(`${this.baseUrl}/api/sandboxes/${sandboxId}`, {
      headers: this.headers,
      timeout: 120000,
    });
  }

  /**
   * Per-thread write: push messages onto thread `index`. `length` is the thread
   * length AFTER the append. 409 = server length differs (caller re-sends the thread).
   */
  async appendTaskThread(
    taskId: string,
    index: number,
    body: TaskStatusFields & { length: number; messages: Message[]; expectedLastHash?: string }
  ) {
    await this.checkJwt();
    return http.post<TaskThreadWriteResponse>(
      `${this.baseUrl}/api/chat/tasks/${taskId}/threads/${index}/append`,
      redactPayload(body),
      { headers: this.headers }
    );
  }

  /** Per-thread write: replace (or create, when index == thread count) thread `index`. */
  async replaceTaskThread(
    taskId: string,
    index: number,
    body: TaskStatusFields & { messages: Message[]; expectedLength?: number; expectedLastHash?: string }
  ) {
    await this.checkJwt();
    return http.put<TaskThreadWriteResponse>(
      `${this.baseUrl}/api/chat/tasks/${taskId}/threads/${index}`,
      redactPayload(body),
      { headers: this.headers }
    );
  }

  async createEmbedding(options: EmbeddingOptions) {
    await this.checkJwt();
    return http.post<EmbeddingResponse>(
      `${this.baseUrl}/api/proxy/v1/embeddings`,
      options,
      {
        headers: this.headers,
      }
    );
  }

  async getModels(type = "all") {
    await this.checkJwt();
    return http.get(`${this.baseUrl}/api/proxy/v1/models?type=${type}`, {
      headers: this.headers,
    });
  }

  async createAudioTranscription(options: AudioTranscriptionOptions) {
    await this.checkJwt();
    const formData = new FormData();
    // options.file can be a Buffer, ReadStream, Blob, or File
    if (Buffer.isBuffer(options.file)) {
      formData.append(
        "file",
        new Blob([new Uint8Array(options.file)]),
        options.fileName || "audio.mp3"
      );
    } else {
      formData.append("file", options.file);
    }
    if (options.model) formData.append("model", options.model);
    if (options.language) formData.append("language", options.language);
    if (options.prompt) formData.append("prompt", options.prompt);
    if (options.response_format)
      formData.append("response_format", options.response_format);
    if (options.temperature != null)
      formData.append("temperature", String(options.temperature));

    return http.post<AudioTranscriptionResponse>(
      `${this.baseUrl}/api/proxy/v1/audio/transcriptions`,
      formData,
      { headers: { ...this.headers } }
    );
  }

  async createAudioGeneration(options: AudioGenerationOptions) {
    await this.checkJwt();
    return http.post<AudioGenerationResponse>(
      `${this.baseUrl}/api/proxy/v1/audio/generations`,
      options,
      { headers: this.headers }
    );
  }

  async createImageGeneration(options: ImageGenerationOptions) {
    await this.checkJwt();
    return http.post<ImageGenerationResponse>(
      `${this.baseUrl}/api/proxy/v1/images/generations`,
      options,
      { headers: this.headers }
    );
  }

  async createVideoGeneration(options: VideoGenerationOptions) {
    await this.checkJwt();
    return http.post<VideoGenerationResponse>(
      `${this.baseUrl}/api/proxy/v1/videos/generations`,
      options,
      { headers: this.headers }
    );
  }

  async getVideoStatus(options: VideoStatusOptions) {
    await this.checkJwt();
    const { jobId, ...rest } = options;
    return http.get<VideoStatusResponse>(
      `${this.baseUrl}/api/proxy/v1/videos/${jobId}/status`,
      { headers: this.headers, params: rest }
    );
  }

  async downloadVideo(options: FileDownloadOptions) {
    await this.checkJwt();
    const { fileId } = options;
    return http.get<ArrayBuffer>(
      `${this.baseUrl}/api/proxy/v1/videos/${fileId}/content`,
      { headers: this.headers, responseType: "arraybuffer" }
    );
  }

  async uploadFile(options: FileUploadOptions) {
    await this.checkJwt();
    // Send as JSON with base64-encoded data
    const body = {
      data: options.data.toString("base64"),
      mimeType: options.mimeType,
      fileName: options.fileName,
      displayName: options.displayName,
    };
    return http.post<FileUploadResponse>(
      `${this.baseUrl}/api/proxy/v1/files`,
      body,
      { headers: this.headers }
    );
  }

  async downloadFile(options: FileDownloadOptions) {
    await this.checkJwt();
    const { fileId } = options;
    return http.get<ArrayBuffer>(
      `${this.baseUrl}/api/proxy/v1/files/${fileId}/content`,
      { headers: this.headers, responseType: "arraybuffer" }
    );
  }

  async createChatTask(request: CreateMessageTaskRequest) {
    await this.checkJwt();
    return http.post<CreateMessageTaskResponse>(
      `${this.baseUrl}/api/chat/tasks`,
      redactPayload(request),
      {
        headers: this.headers,
      }
    );
  }

  async updateChatTask(taskId: string, updates: UpdateOrgTaskRequest) {
    await this.checkJwt();
    return http.put<UpdateOrgTaskResponse>(
      `${this.baseUrl}/api/chat/tasks/${taskId}`,
      redactPayload(updates),
      {
        headers: this.headers,
      }
    );
  }

  // ============================================
  // Agent Task Synchronization Methods
  // ============================================

  /**
   * Get task details including status, threads, and pending message info
   */
  async getTaskDetails(taskId: string, includeThreads = true) {
    await this.checkJwt();
    return http.get<TaskDetailsResponse>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}${
        includeThreads === false ? "?includeThreads=false" : ""
      }`,
      {
        headers: this.headers,
      }
    );
  }

  /**
   * The caller's chat sessions, newest first. Older servers ignore limit/offset
   * and always return the newest 200.
   */
  async getChatSessions(params: { limit?: number; offset?: number } = {}) {
    await this.checkJwt();
    const q = new URLSearchParams();
    if (params.limit !== undefined) q.set("limit", String(params.limit));
    if (params.offset !== undefined) q.set("offset", String(params.offset));
    return http.get<any[]>(`${this.baseUrl}/api/chat/sessions${q.toString() ? `?${q}` : ""}`, {
      headers: this.headers,
    });
  }

  /** Messages of a chat session ([user, assistant{tasks}] pairs; task threads are bounded). */
  async getChatSessionMessages(
    sessionId: string,
    params: { limit?: number; before?: string; maxContentChars?: number } = {}
  ) {
    await this.checkJwt();
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    return http.get<any[]>(
      `${this.baseUrl}/api/chat/sessions/${sessionId}/messages${q.toString() ? `?${q}` : ""}`,
      { headers: this.headers }
    );
  }

  /** Org service messages (webhooks, email, …), newest first. */
  async getOrgMessages(params: { limit?: number; offset?: number } = {}) {
    await this.checkJwt();
    const q = new URLSearchParams();
    q.set("limit", String(params.limit ?? 50));
    q.set("offset", String(params.offset ?? 0));
    return http.get<any[]>(`${this.baseUrl}/api/org-messages?${q}`, { headers: this.headers });
  }

  /** One org message, including its agent task. */
  async getOrgMessage(id: string) {
    await this.checkJwt();
    return http.get<any>(`${this.baseUrl}/api/org-messages/${id}`, { headers: this.headers });
  }

  /** Rewrite an org message's stored content/response (org admin/owner or the sender; secret redaction). */
  async updateOrgMessage(id: string, body: { content?: string; response?: string }) {
    await this.checkJwt();
    return http.put<any>(`${this.baseUrl}/api/org-messages/${id}`, body, { headers: this.headers });
  }

  /** Rewrite a chat message's stored request/response text (owner only; secret redaction). */
  async updateChatMessage(sessionId: string, messageId: string, body: { request?: string; response?: string }) {
    await this.checkJwt();
    return http.put<any>(`${this.baseUrl}/api/chat/sessions/${sessionId}/messages/${messageId}`, body, {
      headers: this.headers,
    });
  }

  /** One page of a chat message's full (untruncated) request/response text. */
  async getChatMessageContent(
    sessionId: string,
    messageId: string,
    params: { field?: "request" | "response"; offset?: number; limit?: number } = {}
  ) {
    await this.checkJwt();
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    return http.get<{ field: string; length: number; offset: number; text: string; hasMore: boolean }>(
      `${this.baseUrl}/api/chat/sessions/${sessionId}/messages/${messageId}/content${q.toString() ? `?${q}` : ""}`,
      { headers: this.headers }
    );
  }

  /**
   * Rewrite a task's stored response / existing thread messages (owner only).
   * Unlike updateChatTask / replaceTaskThread with `result`, never changes the task's status.
   */
  async redactTask(
    taskId: string,
    body: { response?: string; threads?: Array<{ index: number; messages: any[]; expectedLength?: number }> }
  ) {
    await this.checkJwt();
    // Not passed through redactPayload: the caller sends already-redacted content.
    return http.post<any>(`${this.baseUrl}/api/chat/tasks/${taskId}/redact`, body, { headers: this.headers });
  }

  /** One page of one thread's stored messages (for reading huge tasks without timeouts). */
  async getTaskThreadPage(taskId: string, index: number, params: { offset?: number; limit?: number } = {}) {
    await this.checkJwt();
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    return http.get<{ threadIndex: number; offset: number; threadLengths: number[]; messages: any[]; hasMore: boolean }>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}/threads/${index}${q.toString() ? `?${q}` : ""}`,
      { headers: this.headers }
    );
  }

  /**
   * Get pending messages for an agent task
   */
  async getPendingMessages(taskId: string) {
    await this.checkJwt();
    return http.get<PendingMessage[]>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}/pending-messages`,
      {
        headers: this.headers,
      }
    );
  }

  /**
   * Mark pending messages as processed
   */
  async markMessagesAsProcessed(taskId: string, messageIds: string[]) {
    await this.checkJwt();
    return http.post<MarkProcessedResponse>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}/pending-messages/mark-processed`,
      { messageIds },
      {
        headers: this.headers,
      }
    );
  }

  /**
   * Send a message to a running agent task
   */
  async sendMessageToAgent(
    taskId: string,
    message: string,
    role: "user" | "system" = "user"
  ) {
    await this.checkJwt();
    return http.post<SendMessageResponse>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}/messages`,
      { message, role },
      {
        headers: this.headers,
      }
    );
  }

  /**
   * Pause a running agent task
   */
  async pauseAgent(taskId: string) {
    await this.checkJwt();
    return http.post<StatusResponse>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}/pause`,
      {},
      {
        headers: this.headers,
      }
    );
  }

  /**
   * Resume a paused agent task
   */
  async resumeAgent(taskId: string) {
    await this.checkJwt();
    return http.post<StatusResponse>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}/resume`,
      {},
      {
        headers: this.headers,
      }
    );
  }

  /**
   * Get threads from a task by task ID
   */
  async getTaskThreads(taskId: string): Promise<any[][]> {
    const response = await this.getTaskDetails(taskId);
    return response.data.threads || [];
  }

  /**
   * Kill/cancel a running or paused agent task
   */
  async killAgent(taskId: string) {
    await this.checkJwt();
    return http.post<StatusResponse>(
      `${this.baseUrl}/api/org-agent-tasks/${taskId}/kill`,
      {},
      {
        headers: this.headers,
      }
    );
  }

  // ============================================
  // File Sync Methods
  // Uses existing org-files endpoints: list, text GET/PUT, and create
  // ============================================

  /**
   * List all org files for the current user's org
   */
  async listOrgFiles() {
    await this.checkJwt();
    return http.get<
      { id: string; fileName: string; folderPath: string; name: string; updatedAt: string }[]
    >(`${this.baseUrl}/api/org-files`, { headers: this.headers });
  }

  /**
   * Create a new org file record
   */
  async createOrgFile(fileName: string, folderPath: string) {
    await this.checkJwt();
    return http.post<{
      id: string;
      fileName: string;
      folderPath: string;
      name: string;
    }>(
      `${this.baseUrl}/api/org-files`,
      { fileName, folderPath, name: fileName },
      { headers: this.headers }
    );
  }

  /**
   * Get text content of an org file by id (returns streaming JSON array of strings)
   */
  async getOrgFileText(fileId: string) {
    await this.checkJwt();
    return http.get<string>(`${this.baseUrl}/api/org-files/${fileId}/text`, {
      headers: this.headers,
      params: { reading: "true" },
    });
  }

  /**
   * Update text content of an org file by id
   */
  async updateOrgFileText(fileId: string, text: string) {
    await this.checkJwt();
    return http.put(
      `${this.baseUrl}/api/org-files/${fileId}/text`,
      { text },
      { headers: this.headers }
    );
  }

  /**
   * Find an org file by its full remote path (e.g. /test.md or /docs/readme.md)
   * Returns null if not found
   */
  async findOrgFileByPath(
    remotePath: string
  ): Promise<{ id: string; fileName: string; folderPath: string; updatedAt: string } | null> {
    const lastSlash = remotePath.lastIndexOf("/");
    const rawFolder =
      lastSlash >= 0 ? remotePath.substring(0, lastSlash + 1) : "/";
    // Normalize so "knowhow-web/vision/", "/knowhow-web/vision" and
    // "/knowhow-web/vision/" all compare equal ("" and "/" both mean root).
    const folderPath = normalizeOrgFolderPath(rawFolder);
    const fileName =
      lastSlash >= 0 ? remotePath.substring(lastSlash + 1) : remotePath;

    const response = await this.listOrgFiles();
    const files = response.data;
    return (
      files.find(
        (f) =>
          f.fileName === fileName &&
          normalizeOrgFolderPath(f.folderPath) === folderPath
      ) || null
    );
  }

  /**
   * Find or create an org file by path, returns the file record
   */
  async findOrCreateOrgFileByPath(
    remotePath: string,
    /** Pass a record already found (e.g. from one folder listing) to skip the lookup. */
    knownFile?: { id: string; fileName: string; folderPath: string } | null
  ): Promise<{ id: string; fileName: string; folderPath: string }> {
    const existing =
      knownFile !== undefined ? knownFile : await this.findOrgFileByPath(remotePath);
    if (existing) return existing;

    const lastSlash = remotePath.lastIndexOf("/");
    const folderPath =
      lastSlash >= 0 ? remotePath.substring(0, lastSlash + 1) || "/" : "/";
    const fileName =
      lastSlash >= 0 ? remotePath.substring(lastSlash + 1) : remotePath;

    const response = await this.createOrgFile(fileName, folderPath);
    return response.data;
  }

  /**
   * Get presigned S3 URL for downloading a file from Knowhow FS.
   * First finds or creates the file by path, then gets its download URL.
   */
  async getOrgFilePresignedDownloadUrl(
    filePath: string
  ): Promise<{ downloadUrl: string; checksumSHA256: string | null }> {
    await this.checkJwt();

    // Find the file by path
    const file = await this.findOrgFileByPath(filePath);
    if (!file) {
      throw new Error(`File not found: ${filePath}`);
    }

    // Get download URL using the file ID
    const response = await http.post<{ downloadUrl: string; checksumSHA256: string | null }>(
      `${this.baseUrl}/api/org-files/download/${file.id}`,
      {},
      { headers: this.headers }
    );
    return {
      downloadUrl: response.data.downloadUrl,
      checksumSHA256: response.data.checksumSHA256 ?? null,
    };
  }

  /** Presigned download URL for an org file by id. */
  async getOrgFileDownloadUrlById(fileId: string): Promise<string> {
    await this.checkJwt();
    const response = await http.post<{ downloadUrl: string }>(
      `${this.baseUrl}/api/org-files/download/${fileId}`,
      {},
      { headers: this.headers }
    );
    return response.data.downloadUrl;
  }

  /** Delete an org file by id. */
  async deleteOrgFile(fileId: string): Promise<void> {
    await this.checkJwt();
    await http.delete(`${this.baseUrl}/api/org-files/${fileId}`, {
      headers: this.headers,
    });
  }

  /**
   * Notify the backend that a file upload is complete, updating its updatedAt timestamp.
   */
  async markOrgFileUploadComplete(filePath: string, fileId?: string): Promise<void> {
    await this.checkJwt();

    // Callers that already know the id (see getOrgFileUploadTarget) skip the
    // full org-files listing this lookup costs.
    let id = fileId;
    if (!id) {
      const file = await this.findOrgFileByPath(filePath);
      if (!file) {
        throw new Error(`File not found: ${filePath}`);
      }
      id = file.id;
    }

    await http.post(
      `${this.baseUrl}/api/org-files/upload/${id}/complete`,
      {},
      { headers: this.headers }
    );
  }

  /**
   * Get presigned S3 URL for uploading a file to Knowhow FS.
   * First finds or creates the file by path, then gets its upload URL.
   * Computes SHA256 hash of the file content and stores it as S3 metadata
   * so any client can determine if they already have this version without downloading.
   */
  async getOrgFilePresignedUploadUrl(filePath: string, localFilePath?: string): Promise<string> {
    return (await this.getOrgFileUploadTarget(filePath, localFilePath)).uploadUrl;
  }

  /**
   * Like getOrgFilePresignedUploadUrl, but also returns the file id so the
   * caller can mark the upload complete without another listing. Pass
   * `knownFile` (the record, or null if it doesn't exist) when the caller
   * already listed the folder, to skip the lookup entirely.
   */
  async getOrgFileUploadTarget(
    filePath: string,
    localFilePath?: string,
    knownFile?: { id: string; fileName: string; folderPath: string } | null
  ): Promise<{ fileId: string; uploadUrl: string }> {
    await this.checkJwt();

    // Find or create the file by path
    const file = await this.findOrCreateOrgFileByPath(filePath, knownFile);

    // Extract just the filename from the path
    const lastSlash = filePath.lastIndexOf("/");
    const fileName =
      lastSlash >= 0 ? filePath.substring(lastSlash + 1) : filePath;

    // Compute SHA256 hash if we have the local file path, so S3 stores it as metadata
    let sha256Hash: string | undefined;
    if (localFilePath) {
      const fileContent = fs.readFileSync(localFilePath);
      sha256Hash = createHash("sha256").update(fileContent).digest("base64");
    }

    // Get upload URL using the file ID
    const response = await http.post<{ uploadUrl: string }>(
      `${this.baseUrl}/api/org-files/upload/${file.id}`,
      { fileName, sha256Hash },
      { headers: this.headers }
    );
    return { fileId: file.id, uploadUrl: response.data.uploadUrl };
  }

  /**
   * Get git credentials for a repository via the Knowhow API.
   * Returns credentials in the GitCredentialResponse format.
   */
  async getGitCredential(repo: string): Promise<GitCredentialResponse> {
    await this.checkJwt();
    const response = await http.post<GitCredentialResponse>(
      `${this.baseUrl}/api/github/git-credential`,
      { repo },
      { headers: this.headers }
    );
    return response.data;
  }

  // ============================================
  // Cloud Worker Methods
  // ============================================

  /**
   * List all cloud workers for the current user's org
   */
  async listCloudWorkers() {
    await this.checkJwt();
    return http.get<
      {
        id: string;
        name: string;
        status: string;
        repoUrl?: string | null;
        repoBranch?: string | null;
        isEphemeral?: boolean | null;
        workerConfigJson?: Record<string, unknown>;
      }[]
    >(`${this.baseUrl}/api/cloud-workers`, { headers: this.headers });
  }

  /**
   * List workers (machines running `knowhow worker`) connected to the org.
   */
  async listOrgWorkers(opts: { includeClients?: boolean } = {}) {
    await this.checkJwt();
    return http.get<OrgWorkerInfo[]>(
      `${this.baseUrl}/api/org-workers${
        opts.includeClients ? "?includeClients=true" : ""
      }`,
      { headers: this.headers }
    );
  }

  /** POST /api/ai/tools/call?workers=<id> — returns the backend envelope. */
  async callWorkerToolRaw(workerId: string, toolName: string, args: any) {
    await this.checkJwt();
    return http.post<any>(
      `${this.baseUrl}/api/ai/tools/call?workers=${encodeURIComponent(
        workerId
      )}`,
      { toolName, arguments: args ?? {} },
      { headers: this.headers, timeout: 60000 }
    );
  }

  /**
   * POST /api/ai/tools/call — run a tool on the Knowhow backend (its own
   * tools + the org/user MCP servers), optionally with workers attached as
   * worker_0.._N. Returns the backend envelope.
   */
  async callBackendToolRaw(toolName: string, args: any, workerIds: string[] = []) {
    await this.checkJwt();
    const qs = workerIds.length
      ? `?workers=${encodeURIComponent(workerIds.join(","))}`
      : "";
    return http.post<any>(
      `${this.baseUrl}/api/ai/tools/call${qs}`,
      { toolName, arguments: args ?? {} },
      { headers: this.headers, timeout: 120000 }
    );
  }

  /** GET /api/ai/tools?workers=<id> — tool definitions, names prefixed `worker_0_`. */
  async listWorkerTools(workerId: string) {
    await this.checkJwt();
    return http.get<
      Array<{
        type: "function";
        function: { name: string; description?: string };
      }>
    >(`${this.baseUrl}/api/ai/tools?workers=${encodeURIComponent(workerId)}`, {
      headers: this.headers,
    });
  }

  /**
   * Create a new cloud worker
   */
  async createCloudWorker(data: {
    name: string;
    workerConfigJson?: Record<string, unknown>;
  }) {
    await this.checkJwt();
    return http.post<{ id: string; name: string; status: string; workerConfigJson?: Record<string, unknown> }>(
      `${this.baseUrl}/api/cloud-workers`,
      data,
      { headers: this.headers }
    );
  }

  /**
   * Get a single cloud worker by ID
   */
  async getCloudWorker(id: string) {
    await this.checkJwt();
    return http.get<{ id: string; name: string; status: string; workerConfigJson?: Record<string, unknown> }>(
      `${this.baseUrl}/api/cloud-workers/${id}`,
      { headers: this.headers }
    );
  }

  /**
   * Update an existing cloud worker
   */
  async updateCloudWorker(
    id: string,
    data: { workerConfigJson?: Record<string, unknown> }
  ) {
    await this.checkJwt();
    return http.put<{ id: string; name: string; status: string; workerConfigJson?: Record<string, unknown> }>(
      `${this.baseUrl}/api/cloud-workers/${id}`,
      data,
      { headers: this.headers }
    );
  }

  // ============================================
  // Git repositories / task workspaces (task offload & transport)
  // ============================================

  async resolveGitRepository(req: {
    originUrl: string;
    name?: string;
    defaultBranch?: string;
  }) {
    await this.checkJwt();
    const res = await http.post<GitRepositoryResponse>(
      `${this.baseUrl}/api/git-repositories/resolve`,
      req,
      { headers: this.headers }
    );
    return res.data;
  }

  async createGitRepositoryBundle(
    repoId: string,
    req: {
      kind: "base" | "incremental" | "transport" | "history";
      tipSha: string;
      refs: { name: string; sha: string }[];
      prerequisiteShas: string[];
      sizeBytes: number;
      sha256: string;
      /** compare-and-swap: the sha the pusher based `refs[0]` on (null = branch does not exist yet); backend answers 409 on mismatch */
      expectedTip?: { ref: string; sha: string | null };
    }
  ) {
    await this.checkJwt();
    const res = await http.post<{ bundleId: string; uploadUrl: string; alreadyStored?: boolean }>(
      `${this.baseUrl}/api/git-repositories/${repoId}/bundles`,
      req,
      { headers: this.headers }
    );
    return res.data;
  }

  /** Create a Knowhow-hosted repository (originUrl `knowhow://<orgId>/<name>`; name: letters, digits, `.`, `_`, `-`). */
  async createHostedGitRepository(name: string) {
    await this.checkJwt();
    const res = await http.post<GitRepositoryResponse>(
      `${this.baseUrl}/api/git-repositories/hosted`,
      { name },
      { headers: this.headers }
    );
    return res.data;
  }

  async getGitRepository(repoId: string) {
    await this.checkJwt();
    const res = await http.get<GitRepositoryResponse>(
      `${this.baseUrl}/api/git-repositories/${repoId}`,
      { headers: this.headers }
    );
    return res.data;
  }

  /** Current branch tips `{ "refs/heads/main": sha, ... }` (GET /git-repositories/{id}/refs). */
  async getGitRepositoryRefs(repoId: string) {
    await this.checkJwt();
    const res = await http.get<Record<string, string>>(
      `${this.baseUrl}/api/git-repositories/${repoId}/refs`,
      { headers: this.headers }
    );
    return res.data;
  }

  async completeGitRepositoryBundle(repoId: string, bundleId: string) {
    await this.checkJwt();
    const res = await http.post<unknown>(
      `${this.baseUrl}/api/git-repositories/${repoId}/bundles/${bundleId}/complete`,
      {},
      { headers: this.headers }
    );
    return res.data;
  }

  async getGitBundleDownloadUrl(repoId: string, bundleId: string) {
    await this.checkJwt();
    const res = await http.post<{ url: string }>(
      `${this.baseUrl}/api/git-repositories/${repoId}/bundles/${bundleId}/download-url`,
      {},
      { headers: this.headers }
    );
    return res.data;
  }

  async upsertTaskWorkspace(
    taskId: string,
    req: {
      repositoryId?: string;
      baseSha: string;
      baseBranch?: string;
      projectSubdir?: string;
      sourcePlatform?: string;
      sourceRoot?: string;
      runSettings?: Record<string, unknown>;
    }
  ) {
    await this.checkJwt();
    const res = await http.put<unknown>(
      `${this.baseUrl}/api/task-workspaces/${taskId}`,
      req,
      { headers: this.headers }
    );
    return res.data;
  }

  async getTaskWorkspace(taskId: string) {
    await this.checkJwt();
    const res = await http.get<Record<string, any>>(
      `${this.baseUrl}/api/task-workspaces/${taskId}`,
      { headers: this.headers }
    );
    return res.data;
  }

  async createTaskWorkspaceSnapshot(
    taskId: string,
    req: {
      bundleId: string;
      commitSha: string;
      baseSha: string;
      manifest: object;
    }
  ) {
    await this.checkJwt();
    const res = await http.post<{ id?: string; seq?: number } & Record<string, unknown>>(
      `${this.baseUrl}/api/task-workspaces/${taskId}/snapshots`,
      req,
      { headers: this.headers }
    );
    return res.data;
  }

  /**
   * Delete a task's pushed working set (snapshots + stored bundles). Task owner or
   * org admin. Idempotent on the server side for tasks that have none.
   *
   * Default is `purge=immediate`: no grace period, every stored object version is deleted
   * synchronously and the response carries counts (`status`, `objectsDeleted`, ...).
   * Pass `{ purge: "none" }` for the plain delete (60 min grace). Servers that predate the
   * purge ignore the query param and answer in the old shape ({ taskId, deletedSnapshots }
   * without `status`): callers can use that to tell the grace window applied.
   */
  async deleteTaskWorkingSet(taskId: string, opts: { purge?: "immediate" | "none" } = {}) {
    await this.checkJwt();
    const purge = opts.purge ?? "immediate";
    const res = await http.delete<WorkingSetPurgeResult & { deletedSnapshots?: number }>(
      `${this.baseUrl}/api/task-workspaces/${encodeURIComponent(taskId)}/working-set`,
      { headers: this.headers, ...(purge === "immediate" ? { params: { purge: "immediate" } } : {}) }
    );
    return res.data;
  }

  /**
   * Bulk immediate purge: POST /api/task-workspaces/working-sets/purge. At most 100 task ids per
   * call (the server rejects more), `reason` is required and stored in the audit row. Members can
   * only purge their own tasks; a task the caller cannot see comes back as status "notFound".
   * A per-task failure is not an HTTP error: check `results[].status`.
   */
  async purgeTaskWorkingSets(req: {
    taskIds?: string[];
    from?: string;
    to?: string;
    all?: boolean;
    reason: string;
  }) {
    await this.checkJwt();
    const res = await http.post<{ results: WorkingSetPurgeResult[]; truncated: boolean }>(
      `${this.baseUrl}/api/task-workspaces/working-sets/purge`,
      req,
      { headers: this.headers }
    );
    return res.data;
  }

  async createTaskOffload(
    taskId: string,
    req: { cloudWorkerId: string; prompt?: string }
  ) {
    await this.checkJwt();
    const res = await http.post<TaskOffloadResponse>(
      `${this.baseUrl}/api/task-workspaces/${taskId}/offloads`,
      req,
      { headers: this.headers }
    );
    return res.data;
  }

  async getTaskOffload(taskId: string, offloadId: string) {
    await this.checkJwt();
    const res = await http.get<TaskOffloadResponse>(
      `${this.baseUrl}/api/task-workspaces/${taskId}/offloads/${offloadId}`,
      { headers: this.headers }
    );
    return res.data;
  }

  // ============================================
  // Remote Sync Placeholder Methods
  // ============================================

  /**
   * Create a bare session stub without triggering AI inference.
   * Used by the CLI remote sync feature to establish a remote session.
   */
  async createSessionPlaceholder(
    request: CreateSessionPlaceholderRequest = {}
  ): Promise<CreateSessionPlaceholderResponse> {
    await this.checkJwt();
    const response = await http.post<CreateSessionPlaceholderResponse>(
      `${this.baseUrl}/api/chat/sessions/placeholder`,
      request,
      { headers: this.headers }
    );
    return response.data;
  }

  /**
   * Create a message placeholder in a session without triggering AI inference.
   * Used by the CLI remote sync feature to register a message before syncing threads.
   */
  async createMessagePlaceholder(
    sessionId: string,
    request: CreateMessagePlaceholderRequest
  ): Promise<CreateMessagePlaceholderResponse> {
    await this.checkJwt();
    const response = await http.post<CreateMessagePlaceholderResponse>(
      `${this.baseUrl}/api/chat/sessions/${sessionId}/messages/placeholder`,
      request,
      { headers: this.headers }
    );
    return response.data;
  }

  // ============================================
  // Org Behaviors Methods
  // ============================================

  /**
   * List all behaviors for the current org
   */
  async getOrgBehaviors() {
    await this.checkJwt();
    return http.get<Record<string, unknown>[]>(
      `${this.baseUrl}/api/org-behaviors`,
      { headers: this.headers }
    );
  }

  /**
   * List all skills (isSkill=true) for the current org
   */
  async getOrgSkills(includeInternal = true) {
    await this.checkJwt();
    return http.get<Record<string, unknown>[]>(
      `${this.baseUrl}/api/org-behaviors/skills?includeInternal=${includeInternal}`,
      { headers: this.headers }
    );
  }

  /**
   * Create a new org behavior
   */
  async createOrgBehavior(data: Record<string, unknown>) {
    await this.checkJwt();
    return http.post<Record<string, unknown>>(
      `${this.baseUrl}/api/org-behaviors`,
      data,
      { headers: this.headers }
    );
  }

  /**
   * Update an existing org behavior by ID
   */
  async updateOrgBehavior(id: string, data: Record<string, unknown>) {
    await this.checkJwt();
    return http.put<Record<string, unknown>>(
      `${this.baseUrl}/api/org-behaviors/${id}`,
      data,
      { headers: this.headers }
    );
  }

  /**
   * Get triggered behaviors for a given user input string
   */
  async getTriggeredBehaviors(userInput: string) {
    await this.checkJwt();
    return http.get<{ triggered: Record<string, unknown>[]; trigger_type: string }>(
      `${this.baseUrl}/api/org-behaviors/triggered?userInput=${encodeURIComponent(userInput)}`,
      { headers: this.headers }
    );
  }

  // ============================================
  // Apps: builds, environments, publishes
  // ============================================

  /** Idempotent create-or-get of an app by slug (used by `knowhow app publish`). */
  async resolveApp(req: ResolveAppRequest) {
    await this.checkJwt();
    // Backend answers the app itself plus `created` (true when it was just registered; needs org admin).
    const res = await http.post<AppRecord>(`${this.baseUrl}/api/apps/resolve`, req, { headers: this.headers });
    return res.data;
  }

  async listApps() {
    await this.checkJwt();
    const res = await http.get<AppRecord[]>(`${this.baseUrl}/api/apps`, { headers: this.headers });
    return res.data;
  }

  /** `env` makes `appOrigin`/`envName` describe that environment (default prod). */
  async getApp(appId: string, env?: string) {
    await this.checkJwt();
    const res = await http.get<AppRecord>(`${this.baseUrl}/api/apps/${encodeURIComponent(appId)}`, {
      headers: this.headers,
      ...(env ? { params: { env } } : {}),
    });
    return res.data;
  }

  /** Link (or with `repositoryId: null` unlink) the Knowhow repository the app is developed in. */
  async setAppSource(appId: string, body: SetAppSourceRequest) {
    await this.checkJwt();
    const res = await http.put<AppRecord>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/source`,
      body,
      { headers: this.headers }
    );
    return res.data;
  }

  /** "Develop this app": find/create + start the caller's dev cloud worker for the app. */
  async startAppDevWorker(appId: string, body: StartAppDevWorkerRequest = {}) {
    await this.checkJwt();
    const res = await http.post<StartAppDevWorkerResponse>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/dev-worker`,
      body,
      { headers: this.headers }
    );
    return res.data;
  }

  async createAppBuild(appId: string, req: CreateAppBuildRequest) {
    await this.checkJwt();
    const res = await http.post<CreateAppBuildResponse>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/builds`,
      req,
      { headers: this.headers }
    );
    return res.data;
  }

  async completeAppBuild(appId: string, buildId: string) {
    await this.checkJwt();
    const res = await http.post<unknown>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/builds/${encodeURIComponent(buildId)}/complete`,
      {},
      { headers: this.headers }
    );
    return res.data;
  }

  async publishAppEnvironment(
    appId: string,
    env: string,
    body: { buildId: string; note?: string; sourceCommit?: string }
  ) {
    await this.checkJwt();
    const res = await http.post<AppMoveResponse>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/environments/${encodeURIComponent(env)}/publish`,
      body,
      { headers: this.headers }
    );
    return res.data;
  }

  async promoteAppEnvironment(appId: string, env: string, body: { fromEnv: string; note?: string }) {
    await this.checkJwt();
    const res = await http.post<AppMoveResponse>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/environments/${encodeURIComponent(env)}/promote`,
      body,
      { headers: this.headers }
    );
    return res.data;
  }

  async rollbackAppEnvironment(appId: string, env: string, body: { publishId?: string; note?: string } = {}) {
    await this.checkJwt();
    const res = await http.post<AppMoveResponse>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/environments/${encodeURIComponent(env)}/rollback`,
      body,
      { headers: this.headers }
    );
    return res.data;
  }

  async listAppEnvironments(appId: string) {
    await this.checkJwt();
    const res = await http.get<AppEnvironmentRecord[]>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/environments`,
      { headers: this.headers }
    );
    return res.data;
  }

  async updateAppEnvironment(appId: string, env: string, body: UpdateAppEnvironmentRequest) {
    await this.checkJwt();
    const res = await http.put<AppEnvironmentRecord>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/environments/${encodeURIComponent(env)}`,
      body,
      { headers: this.headers }
    );
    return res.data;
  }

  async deleteAppEnvironment(appId: string, env: string) {
    await this.checkJwt();
    const res = await http.delete<{ success: boolean }>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/environments/${encodeURIComponent(env)}`,
      { headers: this.headers }
    );
    return res.data;
  }

  async listAppPublishes(appId: string, env?: string) {
    await this.checkJwt();
    const res = await http.get<AppPublishRecord[]>(
      `${this.baseUrl}/api/apps/${encodeURIComponent(appId)}/publishes`,
      { headers: this.headers, ...(env ? { params: { env } } : {}) }
    );
    return res.data;
  }
}
