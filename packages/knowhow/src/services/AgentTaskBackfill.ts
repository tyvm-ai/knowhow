import * as fs from "fs";
import * as path from "path";
import { KnowhowSimpleClient } from "./KnowhowClient";
import { createRemoteTaskForAgent } from "./RemoteTaskLink";
import { persistRemoteIdentity } from "./stateful/agent/AgentFsChannel";

/**
 * Backfill local agent tasks (.knowhow/processes/agents/<taskId>) to the
 * knowhow backend. Used by `knowhow agents sync`.
 *
 * Each task gets its OWN remote session + message placeholder (same helper the
 * live `/sync:remote` path uses), then its stored threads + cost are pushed as
 * a finished task (same `updateChatTask` call RemoteSyncModule.syncTask makes
 * for a finished task), and the remote id is written back to metadata.json.
 */

const UNIT_MS: Record<string, number> = {
  s: 1000,
  sec: 1000,
  second: 1000,
  m: 60_000,
  min: 60_000,
  minute: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hour: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  w: 7 * 86_400_000,
  wk: 7 * 86_400_000,
  week: 7 * 86_400_000,
};

/**
 * Parse a human "since" expression into a Date. Supports:
 *   "10 days ago", "2 weeks ago", "3 hours ago", "1 month ago", "1 year ago",
 *   "10d", "12h", "2w", "today", "yesterday", "now",
 *   and anything Date can parse ("2026-12-01", ISO timestamps).
 * Returns undefined when the input can't be parsed.
 */
export function parseSinceDate(
  input: string,
  now: Date = new Date()
): Date | undefined {
  const s = (input || "").trim().toLowerCase();
  if (!s) return undefined;

  if (s === "now") return new Date(now.getTime());
  if (s === "today") {
    const d = new Date(now.getTime());
    d.setHours(0, 0, 0, 0);
    return d;
  }
  if (s === "yesterday") {
    const d = new Date(now.getTime());
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 1);
    return d;
  }

  // "<n> <unit>[s] [ago]" or compact "<n><unit>" (e.g. 10d, 12h)
  const rel = s.match(
    /^(\d+(?:\.\d+)?|an?|one)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|mos|months?|y|yrs?|years?)(\s+ago)?$/
  );
  if (rel) {
    const n = /^(a|an|one)$/.test(rel[1]) ? 1 : parseFloat(rel[1]);
    let unit = rel[2];
    if (/^(mo|mos|months?)$/.test(unit)) {
      const d = new Date(now.getTime());
      d.setMonth(d.getMonth() - n);
      return d;
    }
    if (/^(y|yrs?|years?)$/.test(unit)) {
      const d = new Date(now.getTime());
      d.setFullYear(d.getFullYear() - n);
      return d;
    }
    unit = unit.replace(/s$/, "") || unit;
    const ms = UNIT_MS[unit] ?? UNIT_MS[rel[2]];
    if (ms === undefined) return undefined;
    return new Date(now.getTime() - n * ms);
  }

  // Absolute dates. A bare YYYY-MM-DD is treated as local midnight.
  const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymd) {
    const d = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
    return isNaN(d.getTime()) ? undefined : d;
  }
  const t = Date.parse(input.trim());
  return isNaN(t) ? undefined : new Date(t);
}

export type BackfillCategory =
  | "candidate"
  | "linked"
  | "empty"
  | "running"
  | "old"
  | "invalid";

export interface BackfillTask {
  taskId: string;
  category: BackfillCategory;
  /** Reason text for skipped tasks */
  reason?: string;
  prompt?: string;
  startTime?: Date;
  modifiedTime?: Date;
  messageCount: number;
  remoteTaskId?: string;
  meta?: any;
}

function messageText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c: any) => c && c.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text)
      .join("\n");
  }
  return "";
}

/** The raw prompt for a task: metadata.prompt, else the first user message. */
export function taskPrompt(meta: any): string | undefined {
  if (typeof meta?.prompt === "string" && meta.prompt.trim()) {
    return meta.prompt;
  }
  const threads = Array.isArray(meta?.threads) ? meta.threads : [];
  for (const thread of threads) {
    if (!Array.isArray(thread)) continue;
    for (const msg of thread) {
      if (msg?.role === "user") {
        const text = messageText(msg.content).trim();
        if (text) return text;
      }
    }
  }
  return undefined;
}

function countMessages(meta: any): number {
  const threads = Array.isArray(meta?.threads) ? meta.threads : [];
  return threads.reduce(
    (n: number, t: any) => n + (Array.isArray(t) ? t.length : 0),
    0
  );
}

function validDate(v: any): Date | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  return isNaN(d.getTime()) ? undefined : d;
}

export interface ClassifyOptions {
  since?: Date;
  force?: boolean;
  /** Returns true when the task's process is still running (live tasks should use sync-remote). */
  isRunning?: (taskId: string, meta: any) => boolean;
}

/** Classify a single local task directory for backfill. */
export function classifyTask(
  baseDir: string,
  taskId: string,
  opts: ClassifyOptions = {}
): BackfillTask {
  const metaPath = path.join(baseDir, taskId, "metadata.json");
  let meta: any;
  let mtime: Date | undefined;
  try {
    mtime = fs.statSync(metaPath).mtime;
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch (e: any) {
    return {
      taskId,
      category: "invalid",
      reason: fs.existsSync(metaPath)
        ? `unreadable metadata.json: ${e?.message ?? e}`
        : "no metadata.json",
      messageCount: 0,
    };
  }

  const startTime = validDate(meta?.startTime);
  const modifiedTime = validDate(meta?.lastUpdate) ?? mtime;
  const base = {
    taskId,
    startTime,
    modifiedTime,
    messageCount: countMessages(meta),
    prompt: taskPrompt(meta),
  };

  if (opts.since) {
    const sinceMs = opts.since.getTime();
    const recent =
      (startTime && startTime.getTime() >= sinceMs) ||
      (modifiedTime && modifiedTime.getTime() >= sinceMs);
    if (!recent) return { ...base, category: "old", reason: "before --since" };
  }

  const remoteTaskId = meta?.remoteTaskId || meta?.knowhowTaskId;
  if (remoteTaskId && !opts.force) {
    return { ...base, category: "linked", remoteTaskId, reason: "already linked" };
  }

  if (base.messageCount === 0 || !base.prompt) {
    return {
      ...base,
      category: "empty",
      reason: base.messageCount === 0 ? "no thread messages" : "no prompt",
    };
  }

  if (opts.isRunning?.(taskId, meta)) {
    return {
      ...base,
      category: "running",
      reason: "still running (use `knowhow agents sync-remote` for live tasks)",
    };
  }

  return { ...base, category: "candidate", remoteTaskId, meta };
}

/** Scan every task dir under baseDir and classify it. */
export function scanTasks(
  baseDir: string,
  opts: ClassifyOptions = {}
): BackfillTask[] {
  if (!fs.existsSync(baseDir)) return [];
  return fs
    .readdirSync(baseDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => classifyTask(baseDir, e.name, opts))
    .sort(
      (a, b) =>
        (a.startTime?.getTime() ?? a.modifiedTime?.getTime() ?? 0) -
        (b.startTime?.getTime() ?? b.modifiedTime?.getTime() ?? 0)
    );
}

export interface SyncOneResult {
  taskId: string;
  ok: boolean;
  remoteTaskId?: string;
  sessionId?: string;
  error?: string;
}

/**
 * Push one finished local task to the backend: new remote session + message
 * placeholder, then threads + cost, then persist the link in metadata.json.
 */
export async function backfillTask(
  task: BackfillTask,
  opts: { client: KnowhowSimpleClient; baseDir: string; workerId?: string }
): Promise<SyncOneResult> {
  const meta = task.meta ?? {};
  try {
    const prompt = task.prompt || "";
    const link = await createRemoteTaskForAgent({
      prompt,
      agentName: meta.agentName,
      model: meta.model,
      workerId: opts.workerId,
      source: "cli-backfill",
      client: opts.client,
    });
    const status = String(meta.status ?? "");
    const result =
      typeof meta.result === "string" && meta.result.trim()
        ? meta.result
        : status === "failed" || status === "error"
        ? `Task ${status} (synced from CLI)`
        : "Synced from CLI";
    await opts.client.updateChatTask(link.taskId, {
      threads: Array.isArray(meta.threads) ? meta.threads : [],
      totalUsdCost: Number(meta.totalCostUsd ?? meta.totalUsdCost ?? 0) || 0,
      inProgress: false,
      result,
    });
    await persistRemoteIdentity(
      task.taskId,
      link.taskId,
      link.messageId,
      opts.baseDir
    );
    return {
      taskId: task.taskId,
      ok: true,
      remoteTaskId: link.taskId,
      sessionId: link.sessionId,
    };
  } catch (e: any) {
    const status = e?.response?.status;
    const body = e?.response?.data;
    const detail =
      body && typeof body === "object"
        ? JSON.stringify(body).slice(0, 300)
        : typeof body === "string"
        ? body.slice(0, 300)
        : "";
    return {
      taskId: task.taskId,
      ok: false,
      error: `${status ? `HTTP ${status}: ` : ""}${e?.message ?? String(e)}${
        detail ? ` ${detail}` : ""
      }`,
    };
  }
}

/** Run `fn` over `items` with at most `concurrency` in flight; never rejects. */
export async function runPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    }
  );
  await Promise.all(workers);
  return results;
}
