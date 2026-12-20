import * as fs from "fs";
import * as path from "path";
import { KnowhowSimpleClient, isTaskRuntime, TaskRuntimeFields } from "./KnowhowClient";
import { withRetry } from "../clients/withRetry";

export interface CreateRemoteTaskParams {
  /** Raw user prompt (used as the remote message content / session title). */
  prompt: string;
  agentName?: string;
  model?: string;
  /** Worker this task runs on (shown in the web UI). */
  workerId?: string;
  /** Existing remote session to add the message to (otherwise a new one is created). */
  sessionId?: string;
  /** Session title (default: first 80 chars of the prompt). */
  title?: string;
  source?: string;
  /** Runtime the user/parent requested. Never implies the effective runtime. */
  requestedRuntime?: string;
  /** EFFECTIVE runtime; pass only when the worker/adapter confirmed it. */
  runtime?: string;
  provider?: string;
  /**
   * Remote task UUID of the parent agent that spawned this task. When set (and no
   * explicit `sessionId`), the task is created as a CHILD TASK of the parent's
   * message/chat session instead of a new session. Falls back to a new session
   * when the backend can't link it (older backend, parent not a chat task).
   */
  parentRemoteTaskId?: string;
  client?: KnowhowSimpleClient;
}

const REMOTE_UUID_RE =
  /^(remote:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The remote task UUID a parent agent is synced to, if any. Handles
 * `remote:<uuid>` / bare UUID parents (remote parents) and local task ids
 * whose metadata.json carries a remote link.
 */
export function resolveParentRemoteTaskId(
  parentTaskId: string | undefined,
  baseDir: string = localAgentsDir()
): string | undefined {
  if (!parentTaskId) return undefined;
  const linked = readLocalRemoteTaskId(parentTaskId, baseDir);
  if (linked) return linked;
  if (REMOTE_UUID_RE.test(parentTaskId)) {
    return parentTaskId.replace(/^remote:/i, "");
  }
  return undefined;
}

/**
 * Whether a spawned agent should sync itself to the backend automatically:
 * the config has `syncRemote: true` (/sync:remote:on), the caller didn't opt
 * out (`syncRemote: false`), and the parent that spawned it is itself synced
 * to a remote task. Once remote sync is on, every subagent of a synced agent
 * is synced too (transitively, since each child persists its own link).
 */
export function shouldInheritRemoteSync(opts: {
  syncRemote?: boolean;
  parentTaskId?: string;
  configSyncRemote?: boolean;
  baseDir?: string;
}): boolean {
  if (opts.syncRemote !== undefined) return opts.syncRemote;
  if (opts.configSyncRemote !== true) return false;
  return !!resolveParentRemoteTaskId(opts.parentTaskId, opts.baseDir);
}

/** Read `syncRemote` from .knowhow/knowhow.json without throwing. */
export function readConfigSyncRemote(cwd: string = process.cwd()): boolean {
  try {
    const cfg = JSON.parse(
      fs.readFileSync(path.join(cwd, ".knowhow", "knowhow.json"), "utf8")
    );
    return cfg?.syncRemote === true;
  } catch {
    return false;
  }
}

export interface RemoteTaskLink {
  sessionId: string;
  messageId: string;
  taskId: string;
}

/**
 * The worker id registered for this machine (config `worker.workerId`), if any.
 * Never throws: a missing/unreadable config simply means no worker tagging.
 */
export async function resolveConfiguredWorkerId(): Promise<string | undefined> {
  try {
    const { getConfig } = await import("../config");
    const config = await getConfig();
    const id = config?.worker?.workerId;
    return typeof id === "string" && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Valid runtime metadata from loose params (invalid enum values are dropped). */
function runtimeFields(p: {
  requestedRuntime?: string;
  runtime?: string;
  provider?: string;
  model?: string;
}): TaskRuntimeFields {
  const provider = p.provider?.trim().slice(0, 200);
  return {
    ...(isTaskRuntime(p.requestedRuntime) ? { requestedRuntime: p.requestedRuntime } : {}),
    ...(isTaskRuntime(p.runtime) ? { runtime: p.runtime } : {}),
    ...(provider ? { provider } : {}),
  };
}

/**
 * Best-effort: mark a pre-created remote task failed (e.g. the worker start call
 * failed after the backend row was created) so it doesn't stay "running" forever.
 * Never throws.
 */
export async function markRemoteTaskFailed(
  taskId: string,
  error: string,
  client: KnowhowSimpleClient = new KnowhowSimpleClient()
): Promise<void> {
  try {
    const message = (error || "Task failed to start").slice(0, 2000);
    await withRetry(
      () =>
        client.replaceTaskThread(taskId.replace(/^remote:/i, ""), 0, {
          inProgress: false,
          messages: [],
          error: { message, code: "start_failed" },
        }),
      { maxRetries: 2, backoffMs: 500 }
    );
  } catch (e: any) {
    console.error(`⚠️  Could not mark remote task ${taskId} failed (${e?.message ?? e})`);
  }
}

/**
 * Create the remote half of an agent task: a session placeholder + a message
 * placeholder (which carries the remote task stub). Shared by
 * RemoteWorkers.startRemoteAgentTask, RemoteSyncModule and the runtime
 * `/sync:remote` attach so every path creates remote tasks the same way.
 */
export async function createRemoteTaskForAgent(
  params: CreateRemoteTaskParams
): Promise<RemoteTaskLink> {
  const client = params.client ?? new KnowhowSimpleClient();
  const source = params.source ?? "cli";
  const prompt = params.prompt || "";
  const meta = runtimeFields(params);

  if (params.parentRemoteTaskId && !params.sessionId) {
    const child = await createChildRemoteTask(client, params.parentRemoteTaskId, prompt, meta);
    if (child) return child;
  }

  // Tag the remote session/message as a worker thread. Prefer the explicit
  // workerId; otherwise fall back to this machine's registered worker id from
  // config. No worker id available -> skip tagging (graceful fallback).
  const workerId = params.workerId ?? (await resolveConfiguredWorkerId());

  let sessionId = params.sessionId;
  if (!sessionId) {
    const session = await withRetry(
      () =>
        client.createSessionPlaceholder({
          title: (params.title ?? prompt).slice(0, 80) || "CLI Session",
          workerId,
          metadata: { source, createdAt: new Date().toISOString() },
        } as any),
      { maxRetries: 3, backoffMs: 500 }
    );
    sessionId = session.sessionId;
  }

  const msg = await withRetry(
    () =>
      client.createMessagePlaceholder(sessionId!, {
        content: prompt,
        agentName: params.agentName,
        modelName: params.model,
        ...(meta.requestedRuntime ? { requestedRuntime: meta.requestedRuntime } : {}),
        ...(meta.runtime ? { runtime: meta.runtime } : {}),
        ...(meta.provider ? { provider: meta.provider } : {}),
        metadata: {
          ...(meta.requestedRuntime ? { requestedRuntime: meta.requestedRuntime } : {}),
          ...(meta.runtime ? { runtime: meta.runtime } : {}),
          source,
          ...(workerId ? { worker: workerId } : {}),
          createdAt: new Date().toISOString(),
        },
      } as any),
    { maxRetries: 3, backoffMs: 500 }
  );
  if (!msg.taskId) {
    throw new Error(
      "Backend did not return a taskId for the remote message placeholder"
    );
  }
  return { sessionId: sessionId!, messageId: msg.messageId, taskId: msg.taskId };
}

/**
 * Create a child task under the parent's remote task: the backend attaches it to
 * the parent's message (same chat session) and links it via parentTaskId.
 * Returns undefined (caller falls back to its own session) when the backend
 * doesn't support it or the parent isn't a linkable chat task.
 */
async function createChildRemoteTask(
  client: KnowhowSimpleClient,
  parentRemoteTaskId: string,
  prompt: string,
  meta: TaskRuntimeFields = {}
): Promise<RemoteTaskLink | undefined> {
  try {
    const res = await withRetry(
      () =>
        client.createChatTask({
          parentTaskId: parentRemoteTaskId.replace(/^remote:/i, ""),
          prompt,
          ...meta,
        }),
      { maxRetries: 2, backoffMs: 500 }
    );
    const d = res.data;
    // an older backend ignores parentTaskId (and rejects a missing messageId),
    // so a usable response always carries the parent-linked message/session
    if (d?.id && d.messageId && d.sessionId && d.parentTaskId) {
      return { sessionId: d.sessionId, messageId: d.messageId, taskId: d.id };
    }
  } catch (e: any) {
    console.error(
      `⚠️  Could not attach child task to parent ${parentRemoteTaskId} (${e?.message ?? e}); creating its own session`
    );
  }
  return undefined;
}

/** Local agents directory (resolved lazily so tests/cwd changes are respected). */
export function localAgentsDir(): string {
  return path.join(process.cwd(), ".knowhow", "processes", "agents");
}

/** Read the remote task UUID a local task is linked to (metadata.json), if any. */
export function readLocalRemoteTaskId(
  taskId: string | undefined,
  baseDir: string = localAgentsDir()
): string | undefined {
  if (!taskId) return undefined;
  try {
    const metaPath = path.join(baseDir, taskId, "metadata.json");
    if (!fs.existsSync(metaPath)) return undefined;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return meta.remoteTaskId || meta.knowhowTaskId || undefined;
  } catch {
    return undefined;
  }
}

/** Poll metadata.json until the task is linked to a remote task (or timeout). */
export async function waitForLocalRemoteTaskId(
  taskId: string,
  opts: { timeoutMs?: number; pollMs?: number; baseDir?: string } = {}
): Promise<string | undefined> {
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  const pollMs = opts.pollMs ?? 250;
  for (;;) {
    const id = readLocalRemoteTaskId(taskId, opts.baseDir);
    if (id) return id;
    if (Date.now() >= deadline) return undefined;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
