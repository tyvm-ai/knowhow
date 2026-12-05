import fs from "fs";
import { SecretRedactor } from "./Redactor";
import { writeFileAtomic } from "./providers/VaultProvider";
import { RemoteTaskApi, scrubRemoteTask } from "./audit";

/**
 * Remote (backend) secret audit: walks chat sessions → messages → tasks and
 * scans chat text, task responses and full task threads. Opt-in via
 * `knowhow secrets audit --remote`. Reports labels and counts only.
 */

export interface RemoteAuditApi extends RemoteTaskApi {
  getChatSessions(params?: { limit?: number; offset?: number }): Promise<any>;
  getChatSessionMessages(sessionId: string, params?: { limit?: number; before?: string; maxContentChars?: number }): Promise<any>;
  getTaskDetails(taskId: string, includeThreads?: boolean): Promise<any>;
}

/** Where a finding lives and whether the current client fix path can rewrite it. */
export type RemoteLocationKind = "threads" | "task.response" | "chat.request" | "chat.response";
export const REMOTE_FIXABLE: Record<RemoteLocationKind, boolean> = {
  threads: true,
  "task.response": true,
  "chat.response": true, // via replaceTaskThread `result` (overwrites the chat response)
  "chat.request": false, // no endpoint edits OrgUserChatMessage.request
};

export interface RemoteTaskFinding {
  taskId: string;
  sessionId: string;
  title?: string;
  parentTaskId?: string;
  threadStorage?: string;
  count: number;
  labels: Record<string, number>;
  kinds: Partial<Record<RemoteLocationKind, number>>;
  /** e.g. `threads[0][12] tool:execCommand` (capped) */
  locations: string[];
  fixable: boolean;
  fixed?: boolean;
  error?: string;
}

export interface RemoteChatFinding {
  sessionId: string;
  messageId: string;
  title?: string;
  kind: "chat.request" | "chat.response";
  count: number;
  labels: Record<string, number>;
  fixable: boolean;
}

export interface RemoteAuditState {
  version: 1;
  orgId?: string;
  startedAt: string;
  updatedAt: string;
  sessionsListed: number;
  capped: boolean;
  oldestSessionUpdatedAt?: string;
  /** sessionId → updatedAt at scan time (resume skips unchanged sessions) */
  doneSessions: Record<string, string>;
  tasksScanned: number;
  /** taskId → sessionId of every scanned task */
  taskSessions: Record<string, string>;
  tasks: RemoteTaskFinding[];
  chat: RemoteChatFinding[];
  errors: Array<{ sessionId?: string; taskId?: string; error: string }>;
}

export interface RemoteAuditOptions {
  redactor: SecretRedactor;
  orgId?: string;
  concurrency?: number;
  /** Only sessions updated at/after this date */
  since?: Date;
  /** Max sessions to scan this run */
  limit?: number;
  stateFile?: string;
  /** Start over, ignoring an existing state file */
  restart?: boolean;
  fix?: boolean;
  maxContentChars?: number;
  /** Base delay for retry backoff (ms, default 1000). */
  retryBaseMs?: number;
  onProgress?: (p: { done: number; total: number; sessionId: string; findings: number }) => void;
}

export interface RemoteAuditSummary extends RemoteAuditState {
  sessionsScannedThisRun: number;
  labels: Record<string, { occurrences: number; tasks: number; chatMessages: number }>;
  total: number;
}

const unwrap = (r: any) => (r && typeof r === "object" && "data" in r && !Array.isArray(r) ? r.data : r);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry transient failures (5xx / network / 429 not already retried) with backoff. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4, baseMs: number = 1000): Promise<T> {
  let last: any;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      const status = e?.status ?? e?.response?.status;
      const transient = status === undefined || status === 429 || status >= 500;
      if (!transient || i === attempts - 1) throw e;
      await sleep(baseMs * 2 ** i);
    }
  }
  throw last;
}

async function pool<T>(items: T[], n: number, fn: (item: T, i: number) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

function addCounts(into: Record<string, number>, from: Record<string, number>) {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] || 0) + n;
}

/** Describe a thread message without content: role and tool name(s). */
function describeMessage(msg: any): string {
  if (!msg || typeof msg !== "object") return "";
  const parts: string[] = [];
  if (msg.role) parts.push(String(msg.role));
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const names = calls.map((c: any) => c?.function?.name || c?.name).filter(Boolean);
  if (names.length) parts.push(`tool:${[...new Set(names)].join(",")}`);
  else if (msg.role === "tool" && msg.name) parts.push(`tool:${msg.name}`);
  return parts.join(" ");
}

function threadLocations(threads: any[][], redactor: SecretRedactor, max = 20): string[] {
  const out: string[] = [];
  threads.forEach((thread, i) => {
    if (!Array.isArray(thread)) return;
    thread.forEach((msg, j) => {
      if (out.length >= max) return;
      if (redactor.redactDeep(msg, { force: true }).count) {
        const d = describeMessage(msg);
        out.push(`threads[${i}][${j}]${d ? ` ${d}` : ""}`);
      }
    });
  });
  return out;
}

export function emptyRemoteState(orgId?: string): RemoteAuditState {
  const now = new Date().toISOString();
  return {
    version: 1, orgId, startedAt: now, updatedAt: now, sessionsListed: 0, capped: false,
    doneSessions: {}, tasksScanned: 0, taskSessions: {}, tasks: [], chat: [], errors: [],
  };
}

export function loadRemoteState(file?: string, orgId?: string): RemoteAuditState {
  if (file && fs.existsSync(file)) {
    try {
      const s = JSON.parse(fs.readFileSync(file, "utf8"));
      if (s?.version === 1 && (!orgId || !s.orgId || s.orgId === orgId)) {
        s.taskSessions ||= {};
        return s;
      }
    } catch {
      // corrupt state: start over
    }
  }
  return emptyRemoteState(orgId);
}

function saveState(file: string | undefined, state: RemoteAuditState) {
  if (!file) return;
  state.updatedAt = new Date().toISOString();
  writeFileAtomic(file, JSON.stringify(state, null, 2), 0o600);
}

/** Aggregate per-label occurrences / affected task and chat-message counts. */
export function summarizeRemote(state: RemoteAuditState, sessionsScannedThisRun = 0): RemoteAuditSummary {
  const labels: RemoteAuditSummary["labels"] = {};
  let total = 0;
  const bump = (label: string) => (labels[label] ||= { occurrences: 0, tasks: 0, chatMessages: 0 });
  for (const t of state.tasks) {
    for (const [l, n] of Object.entries(t.labels)) {
      bump(l).occurrences += n;
      bump(l).tasks++;
      total += n;
    }
  }
  for (const c of state.chat) {
    for (const [l, n] of Object.entries(c.labels)) {
      bump(l).occurrences += n;
      bump(l).chatMessages++;
      total += n;
    }
  }
  return { ...state, sessionsScannedThisRun, labels, total };
}

/**
 * Walk the caller's chat sessions and scan chat text, task responses and full
 * task threads. Resumable: sessions already scanned at the same `updatedAt`
 * are skipped when a state file is given.
 */
export async function auditRemote(client: RemoteAuditApi, opts: RemoteAuditOptions): Promise<RemoteAuditSummary> {
  const { redactor } = opts;
  const state = opts.restart ? emptyRemoteState(opts.orgId) : loadRemoteState(opts.stateFile, opts.orgId);
  state.orgId ||= opts.orgId;

  const { sessions, capped } = await listAllSessions(client, opts.retryBaseMs);
  state.sessionsListed = sessions.length;
  state.capped = capped;
  state.oldestSessionUpdatedAt = sessions.map((s) => s.updatedAt).filter(Boolean).sort()[0];

  // Sessions with transient failures (listing or task-detail errors) are retried on resume.
  const retry = new Set<string>([
    ...state.errors.map((e) => e.sessionId).filter((id): id is string => !!id),
    ...state.tasks.filter((t) => t.error && !t.fixed).map((t) => t.sessionId),
  ]);
  let todo = sessions.filter((s) => {
    if (opts.since && s.updatedAt && new Date(s.updatedAt) < opts.since) return false;
    return retry.has(s.id) || state.doneSessions[s.id] !== (s.updatedAt ?? "");
  });
  if (opts.limit) todo = todo.slice(0, opts.limit);

  const rescanning = new Set(todo.map((s) => s.id));
  const seenTasks = new Set(Object.keys(state.taskSessions).filter((id) => !rescanning.has(state.taskSessions[id])));
  let done = 0;
  await pool(todo, opts.concurrency ?? 3, async (session) => {
    const sessionId = session.id;
    const title = session.title ?? session.name;
    let findings = 0;
    try {
      const requested = opts.maxContentChars ?? 1_000_000;
      const { messages, size } = await fetchSessionMessages(client, sessionId, requested, opts.retryBaseMs);
      // A successful re-scan replaces the session's earlier findings (a failed one keeps them).
      state.tasks = state.tasks.filter((t) => t.sessionId !== sessionId);
      state.chat = state.chat.filter((c) => c.sessionId !== sessionId);
      state.errors = state.errors.filter((e) => e.sessionId !== sessionId);
      if (size < requested) {
        state.errors.push({ sessionId, error: `chat text scanned truncated to ${size} chars (gateway timeout at full size)` });
      }
      for (const m of messages) {
        const kind = m.role === "user" ? "chat.request" : "chat.response";
        const tasks: any[] = Array.isArray(m.tasks) ? m.tasks : [];
        const r = redactor.redactDeep(m.content, { force: true });
        if (r.count) {
          findings++;
          state.chat.push({
            sessionId, messageId: m.id, title, kind, count: r.count, labels: r.labels,
            fixable: kind === "chat.response" && tasks.some((t) => !t.parentTaskId),
          });
        }
        for (const task of tasks) {
          if (!task?.id || seenTasks.has(task.id)) continue;
          seenTasks.add(task.id);
          const f = await scanTask(client, task, sessionId, title, opts);
          state.taskSessions[task.id] = sessionId;
          state.tasksScanned = Object.keys(state.taskSessions).length;
          if (f) {
            findings++;
            state.tasks.push(f);
          }
        }
      }
      state.doneSessions[sessionId] = session.updatedAt ?? "";
    } catch (e: any) {
      state.errors = state.errors.filter((x) => x.sessionId !== sessionId);
      state.errors.push({ sessionId, error: e?.status ? `HTTP ${e.status}` : String(e?.message || e) });
    }
    done++;
    opts.onProgress?.({ done, total: todo.length, sessionId, findings });
    saveState(opts.stateFile, state);
  });
  saveState(opts.stateFile, state);
  return summarizeRemote(state, done);
}

/**
 * Page through `GET /chat/sessions` with limit/offset. Servers without pagination ignore both and always return
 * the newest 200: detected when a later page repeats ids, reported as `capped`.
 */
async function listAllSessions(client: RemoteAuditApi, retryBaseMs?: number): Promise<{ sessions: any[]; capped: boolean }> {
  const PAGE = 500;
  const seen = new Set<string>();
  const sessions: any[] = [];
  for (let offset = 0; offset < 1_000_000; ) {
    const page: any[] =
      unwrap(await withRetry(() => client.getChatSessions({ limit: PAGE, offset }), 4, retryBaseMs)) || [];
    const fresh = page.filter((s) => s?.id && !seen.has(s.id));
    fresh.forEach((s) => seen.add(s.id));
    sessions.push(...fresh);
    if (page.length && !fresh.length) return { sessions, capped: true }; // offset ignored
    if (page.length < PAGE) {
      // A non-paginating server returns exactly its 200 cap.
      return { sessions, capped: offset === 0 && page.length === 200 };
    }
    offset += page.length;
  }
  return { sessions, capped: true };
}

/** Large sessions can time out at the gateway: retry with smaller message bodies (task threads are fetched separately). */
async function fetchSessionMessages(
  client: RemoteAuditApi,
  sessionId: string,
  maxContentChars: number,
  retryBaseMs?: number
): Promise<{ messages: any[]; size: number }> {
  const sizes = [maxContentChars, 100_000, 20_000].filter((n, i, a) => n <= maxContentChars && a.indexOf(n) === i);
  let lastErr: any;
  for (const size of sizes) {
    try {
      const messages = unwrap(await withRetry(() => client.getChatSessionMessages(sessionId, { maxContentChars: size }), 4, retryBaseMs)) || [];
      return { messages, size };
    } catch (e: any) {
      lastErr = e;
      if (!(e?.status >= 500)) throw e;
    }
  }
  // Last resort: page through the session a couple of messages at a time (newest first, `before` cursor).
  try {
    const size = sizes[sizes.length - 1];
    const pages: any[][] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 10_000; guard++) {
      const page: any[] =
        unwrap(
          await withRetry(
            () => client.getChatSessionMessages(sessionId, { limit: 2, before, maxContentChars: size }),
            4,
            retryBaseMs
          )
        ) || [];
      if (!page.length) break;
      pages.unshift(page);
      const oldest = page[0]?.id;
      if (!oldest || oldest === before || page.length < 2) break;
      before = oldest;
    }
    return { messages: pages.flat(), size };
  } catch {
    throw lastErr;
  }
}

async function scanTask(
  client: RemoteAuditApi,
  task: any,
  sessionId: string,
  title: string | undefined,
  opts: RemoteAuditOptions
): Promise<RemoteTaskFinding | undefined> {
  const { redactor } = opts;
  const f: RemoteTaskFinding = {
    taskId: task.id, sessionId, title, parentTaskId: task.parentTaskId || undefined,
    threadStorage: task.threadStorage, count: 0, labels: {}, kinds: {}, locations: [], fixable: true,
  };
  const resp = redactor.redactDeep(task.response, { force: true });
  if (resp.count) {
    f.count += resp.count;
    f.kinds["task.response"] = resp.count;
    addCounts(f.labels, resp.labels);
    f.locations.push("response");
  }
  let threads: any[][] = [];
  try {
    const details = unwrap(await withRetry(() => client.getTaskDetails(task.id, true), 4, opts.retryBaseMs));
    threads = Array.isArray(details?.threads) ? details.threads : [];
  } catch (e: any) {
    // Fall back to the bounded threads from the listing.
    threads = Array.isArray(task.threads) ? task.threads : [];
    f.error = `full threads unavailable (${e?.status ? `HTTP ${e.status}` : e?.message}); scanned bounded copy`;
  }
  const r = redactor.redactDeep(threads, { force: true });
  if (r.count) {
    f.count += r.count;
    f.kinds.threads = r.count;
    addCounts(f.labels, r.labels);
    f.locations.push(...threadLocations(threads, redactor));
  }
  if (!f.count) return f.error ? { ...f, fixable: false } : undefined;

  if (opts.fix) {
    const res = await scrubRemoteTask(client, task.id, redactor, { apply: true, result: task.response ?? undefined });
    f.fixed = res.applied;
    if (res.error) f.error = res.error;
  }
  return f;
}
