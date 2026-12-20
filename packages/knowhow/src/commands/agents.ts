/**
 * `knowhow agents` — CLI commands for inspecting running / recent agent tasks.
 *
 * Subcommands:
 *   knowhow agents list            — list all known agent task dirs + status + last-modified
 *   knowhow agents status <taskId> — one-line summary (status, last tool, cost, elapsed)
 *   knowhow agents tail <taskId>   — print last N messages; without -f behaves like read-only attach
 *   knowhow agents attach <taskId> — open the full knowhow chat interface attached to the agent
 *   knowhow agents resume <taskId> — resume a task, optionally rolling back interactions
 *   knowhow agents fork <taskId>   — branch a task's history into a new task
 *
 * Both `status` and `tail` accept:
 *   - A full task ID
 *   - A partial task ID (substring match)
 *   - `-i <number>` / `--index <number>` to select by row number from `agents list`
 *
 * Data source: .knowhow/processes/agents/<taskId>/metadata.json (written by AgentFsChannel)
 * and .knowhow/chats/sessions/<taskId>.json (written by SessionManager).
 */

import {
  RuntimeDispatchError,
  isExternalRuntime,
  resolvePinnedRuntime,
  validateRuntimeArg,
} from "../agents/external/runtimeDispatch";
import { Command } from "commander";
import * as fs from "fs";
import * as path from "path";
import { AgentModule } from "../chat/modules/AgentModule";
import { startChat } from "../chat";
import { PlainRenderer } from "../chat/renderer/PlainRenderer";
import { loadRenderer } from "../chat/renderer/loadRenderer";
import {
  CompletionOptions,
  isReasoningEffort,
  REASONING_EFFORTS,
} from "../clients/types";
import { getConfig } from "../config";
import type { BackfillTask } from "../services/AgentTaskBackfill";
import {
  isFinalAnswerReuse,
  findReusableAssistantContent,
} from "../agents/base/continuation";
import {
  agentsTableLayout,
  clipLine,
  formatAgentsHeader,
  formatAgentsRow,
  ruleLine,
} from "./agentsTable";
import {
  findReportPath,
  getAgentStatus,
  lastAssistantOfMeta,
  oneLine,
} from "../services/agentTaskIndex";

const AGENTS_DIR = path.join(".knowhow", "processes", "agents");
const SESSIONS_DIR = path.join(".knowhow", "chats", "sessions");

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "error",
  "done",
]);
const ACTIVE_STATUSES = new Set(["running", "paused"]);
// Older task records did not persist a pid. After this grace period, report
// them as unverifiable rather than continuing to claim they are running.
const UNVERIFIED_TASK_GRACE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readJson(filePath: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
}

function agentTaskIds(): string[] {
  if (!fs.existsSync(AGENTS_DIR)) return [];
  return fs
    .readdirSync(AGENTS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
}

function loadMeta(taskId: string): any | null {
  return readJson(path.join(AGENTS_DIR, taskId, "metadata.json"));
}

function loadStatus(taskId: string): string {
  const f = path.join(AGENTS_DIR, taskId, "status.txt");
  try {
    return fs.readFileSync(f, "utf-8").trim();
  } catch {
    return "unknown";
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means the process exists but cannot be signalled by this user.
    return error?.code === "EPERM";
  }
}

/**
 * Get the effective status, reconciling persisted state with process liveness.
 * (Implementation shared with the `listAgents` tool: services/agentTaskIndex.)
 */
export function getStatus(taskId: string, meta: any | null): string {
  return getAgentStatus(taskId, meta, AGENTS_DIR);
}

function elapsedStr(startIso: string | undefined, endIso?: string): string {
  if (!startIso) return "?";
  const start = new Date(startIso).getTime();
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  const ms = end - start;
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 3_600_000)
    return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor(
    (ms % 3_600_000) / 60_000
  )}m`;
}

function shortId(taskId: string, maxLen = 52): string {
  return taskId.length > maxLen ? taskId.slice(0, maxLen) + "…" : taskId;
}

/** Extract the last assistant message text from a thread */
function lastAssistantMessage(thread: any[]): string | undefined {
  for (let i = thread.length - 1; i >= 0; i--) {
    const msg = thread[i];
    if (msg.role === "assistant") {
      if (typeof msg.content === "string" && msg.content.trim()) {
        return msg.content.trim();
      }
      if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((c: any) => c.type === "text")
          .map((c: any) => c.text)
          .join("\n")
          .trim();
        if (text) return text;
      }
    }
  }
  return undefined;
}

/** Extract last tool call name from a thread */
function lastToolCall(thread: any[]): string | undefined {
  for (let i = thread.length - 1; i >= 0; i--) {
    const msg = thread[i];
    if (
      msg.role === "assistant" &&
      Array.isArray(msg.tool_calls) &&
      msg.tool_calls.length > 0
    ) {
      const last = msg.tool_calls[msg.tool_calls.length - 1];
      return last?.function?.name;
    }
  }
  return undefined;
}

/** Pretty-print a single message from a thread */
function formatMessage(msg: any, index: number): string {
  const role = (msg.role as string).padEnd(9);
  let content = "";

  if (typeof msg.content === "string") {
    content = msg.content.trim().slice(0, 300);
    if (msg.content.length > 300) content += "…";
  } else if (Array.isArray(msg.content)) {
    content = msg.content
      .filter((c: any) => c.type === "text")
      .map((c: any) => (c.text as string).slice(0, 200))
      .join(" | ");
  }

  if (
    msg.role === "assistant" &&
    Array.isArray(msg.tool_calls) &&
    msg.tool_calls.length > 0
  ) {
    const tools = msg.tool_calls.map((tc: any) => {
      const name = tc?.function?.name ?? "?";
      let args = "";
      try {
        const parsed = JSON.parse(tc?.function?.arguments ?? "{}");
        const entries = Object.entries(parsed).slice(0, 2);
        args = entries
          .map(([k, v]) => `${k}=${String(v).slice(0, 40)}`)
          .join(", ");
      } catch {
        args = (tc?.function?.arguments ?? "").slice(0, 80);
      }
      return `[TOOL] ${name}(${args})`;
    });
    content = content
      ? content + "\n         " + tools.join("\n         ")
      : tools.join("\n         ");
  }

  if (msg.role === "tool") {
    const result =
      typeof msg.content === "string"
        ? msg.content.slice(0, 200)
        : JSON.stringify(msg.content).slice(0, 200);
    content = `[RESULT] ${result}${
      (typeof msg.content === "string" ? msg.content : "").length > 200
        ? "…"
        : ""
    }`;
  }

  return `  #${String(index).padStart(3)} [${role}] ${content}`;
}

// ---------------------------------------------------------------------------
// Row building (shared between list display and index resolution)
// ---------------------------------------------------------------------------

type Row = {
  taskId: string; // full task ID (not truncated)
  displayId: string; // truncated for display
  agentName: string;
  status: string;
  cost: string;
  elapsed: string;
  lastUpdate: string;
  parentTaskId?: string;
  /** One-line, truncated last assistant message. */
  lastMessage: string;
  /** Best-effort report/output path (metadata, artifacts, or a path in the result). */
  reportPath?: string;
};

function buildRows(includeAll: boolean): Row[] {
  const taskIds = agentTaskIds();
  const rows: Row[] = [];

  for (const taskId of taskIds) {
    const meta = loadMeta(taskId);
    const status = getStatus(taskId, meta);

    if (!includeAll && (TERMINAL_STATUSES.has(status) || status === "stale")) {
      const lastUpdate = meta?.lastUpdate ?? "";
      if (lastUpdate) {
        const age = Date.now() - new Date(lastUpdate).getTime();
        if (age > 3_600_000) continue;
      } else {
        continue;
      }
    }

    const cost =
      meta?.totalCostUsd != null
        ? `$${(meta.totalCostUsd as number).toFixed(3)}`
        : "";
    const elapsed = elapsedStr(
      meta?.startTime,
      TERMINAL_STATUSES.has(status) || status === "stale"
        ? meta?.lastUpdate
        : undefined
    );
    const lastUpdate = meta?.lastUpdate
      ? new Date(meta.lastUpdate).toLocaleString()
      : "?";

    const lastText = lastAssistantOfMeta(meta);
    rows.push({
      taskId,
      displayId: shortId(taskId),
      agentName: meta?.agentName ?? "?",
      status: status ?? "unknown",
      cost,
      elapsed,
      lastUpdate,
      parentTaskId: meta?.parentTaskId,
      lastMessage: oneLine(lastText, 140),
      reportPath: findReportPath(meta, lastText),
    });
  }

  return rows;
}

/**
 * Resolve a task identifier to a real task ID.
 * Accepts:
 *   - A numeric index string ("1", "2", …) — 1-based row from `agents list`
 *   - An exact task ID
 *   - A partial task ID (substring match)
 *
 * NOTE: numeric index always uses the same row set as `agents list` (includeAll=false)
 * so that index numbers are consistent across all subcommands.
 */
function resolveTaskId(value: string, includeAll = false): string | null {
  const n = parseInt(value, 10);
  // Only treat as a numeric index if it's a small number (≤ 9999) — large numbers are timestamp-based task IDs
  if (!isNaN(n) && String(n) === value.trim() && n <= 9999) {
    const rows = buildRows(false);
    const row = rows[n - 1];
    return row ? row.taskId : null;
  }

  const all = agentTaskIds();
  if (all.includes(value)) return value;
  const partial = all.find((id) => id.includes(value));
  if (partial) return partial;
  // A full backend task id (UUID) with no local dir: e.g. a task offloaded to this
  // machine. runFromHistory loads its threads from the backend.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim())) {
    return value.trim();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

async function cmdList(opts: {
  all: boolean;
  json: boolean;
  wide?: boolean;
}): Promise<void> {
  const rows = buildRows(opts.all);

  if (rows.length === 0) {
    if (agentTaskIds().length === 0) {
      console.log("No agent task directories found under", AGENTS_DIR);
    } else {
      console.log(
        "No active agent tasks. Use --all to include completed tasks."
      );
    }
    return;
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        rows.map(
          ({
            taskId,
            agentName,
            status,
            cost,
            elapsed,
            lastUpdate,
            parentTaskId,
            lastMessage,
            reportPath,
          }) => ({
            taskId,
            agentName,
            status,
            cost,
            elapsed,
            lastUpdate,
            parentTaskId,
            lastMessage,
            reportPath,
          })
        ),
        null,
        2
      )
    );
    return;
  }

  // Table output (cells are truncated/clipped to the terminal: see agentsTable.ts)
  const layout = agentsTableLayout(
    process.stdout.isTTY ? process.stdout.columns : undefined
  );

  console.log("\n" + formatAgentsHeader(layout));
  console.log(ruleLine(layout));

  rows.forEach((row, idx) => {
    process.stdout.write(
      formatAgentsRow(layout, {
        n: idx + 1,
        id: row.displayId,
        agent: row.agentName,
        status: row.status,
        cost: row.cost,
        elapsed: row.elapsed,
        lastUpdate: row.lastUpdate,
      }) + "\n"
    );
    if (opts.wide) {
      // Orchestrator view: who spawned it, what it last said, where its report is.
      if (row.parentTaskId) {
        process.stdout.write(
          clipLine(`    parent: ${shortId(row.parentTaskId, 80)}`, layout.maxWidth) + "\n"
        );
      }
      if (row.lastMessage) {
        process.stdout.write(
          clipLine(`    last:   ${row.lastMessage}`, layout.maxWidth) + "\n"
        );
      }
      if (row.reportPath) {
        process.stdout.write(
          clipLine(`    report: ${row.reportPath}`, layout.maxWidth) + "\n"
        );
      }
    }
  });
  console.log(
    "\nTip: use -i <#> with tail/status/attach to select by row number, e.g. knowhow agents attach -i 1\n"
  );
}

async function cmdStatus(
  taskIdOrIndex: string | undefined,
  opts: { index?: string }
): Promise<void> {
  const value = opts.index ?? taskIdOrIndex;
  if (!value) {
    console.error("Provide a task ID or use -i <number> to select by index.");
    process.exit(1);
  }

  const resolvedId = resolveTaskId(value);
  if (!resolvedId) {
    console.error(`Task not found: ${value}`);
    const rows = buildRows(true);
    if (rows.length > 0) {
      console.error("\nAvailable tasks:");
      rows.forEach((r, i) => console.error(`  ${i + 1}. ${r.displayId}`));
    }
    process.exit(1);
  }

  if (resolvedId !== value) {
    console.log(`Resolved: ${resolvedId}`);
  }

  const meta = loadMeta(resolvedId!);
  const status = getStatus(resolvedId!, meta);

  console.log("\n📋 Agent Status");
  console.log("─".repeat(60));
  console.log(`Task ID:    ${resolvedId}`);
  console.log(`Agent:      ${meta?.agentName ?? "?"}`);
  console.log(`Status:     ${status}`);
  console.log(
    `Cost:       ${
      meta?.totalCostUsd != null
        ? "$" + (meta.totalCostUsd as number).toFixed(4)
        : "?"
    }`
  );
  console.log(
    `Started:    ${
      meta?.startTime ? new Date(meta.startTime).toLocaleString() : "?"
    }`
  );
  console.log(
    `Last update:${
      meta?.lastUpdate ? " " + new Date(meta.lastUpdate).toLocaleString() : " ?"
    }`
  );
  console.log(`Elapsed:    ${elapsedStr(meta?.startTime)}`);

  const threads: any[][] = meta?.threads ?? [];
  if (threads.length > 0) {
    const lastThread = threads[threads.length - 1];
    const msgCount = lastThread.length;
    const lastTool = lastToolCall(lastThread);
    const lastMsg = lastAssistantMessage(lastThread);

    console.log(`Messages:   ${msgCount} in last thread`);
    if (lastTool) {
      console.log(`Last tool:  ${lastTool}`);
    }
    if (lastMsg) {
      const preview = lastMsg.slice(0, 200);
      console.log(`Last msg:   ${preview}${lastMsg.length > 200 ? "…" : ""}`);
    }
  }

  if (meta?.result) {
    const result = String(meta.result).slice(0, 300);
    console.log(`\nResult:\n  ${result}`);
  }

  console.log("─".repeat(60));
}

async function cmdTail(
  taskIdOrIndex: string | undefined,
  opts: { count: number; raw: boolean; follow: boolean; index?: string }
): Promise<void> {
  const value = opts.index ?? taskIdOrIndex;
  if (!value) {
    console.error("Provide a task ID or use -i <number> to select by index.");
    process.exit(1);
  }

  const resolvedId = resolveTaskId(value);
  if (!resolvedId) {
    console.error(`Task not found: ${value}`);
    const rows = buildRows(true);
    if (rows.length > 0) {
      console.error("\nAvailable tasks:");
      rows.forEach((r, i) => console.error(`  ${i + 1}. ${r.displayId}`));
    }
    process.exit(1);
    return;
  }

  if (resolvedId !== value) {
    console.log(`Resolved: ${resolvedId}`);
  }

  const meta = loadMeta(resolvedId);
  if (!meta) {
    console.error(`No metadata found for task: ${resolvedId}`);
    process.exit(1);
  }

  const threads: any[][] = meta.threads ?? [];
  if (threads.length === 0) {
    console.log(
      "No thread data found in metadata.json (agent may not have started yet)."
    );
    return;
  }

  const lastThread = threads[threads.length - 1];

  if (opts.raw) {
    const slice = lastThread.slice(-opts.count);
    console.log(JSON.stringify(slice, null, 2));
    if (!opts.follow) return;
  }

  const slice = lastThread.slice(-opts.count);
  const startIndex = lastThread.length - slice.length;

  console.log(`\n📜 Last ${slice.length} messages for task: ${resolvedId}`);
  console.log(
    `   Agent: ${meta.agentName}  |  Status: ${
      meta.status ?? loadStatus(resolvedId)
    }  |  Total messages: ${lastThread.length}`
  );
  console.log("─".repeat(80));

  for (let i = 0; i < slice.length; i++) {
    console.log(formatMessage(slice[i], startIndex + i));
  }

  console.log("─".repeat(80));

  const cost =
    meta.totalCostUsd != null
      ? `$${(meta.totalCostUsd as number).toFixed(4)}`
      : "?";
  const elapsed = elapsedStr(meta.startTime);
  const status = getStatus(resolvedId, meta);
  console.log(
    `Cost: ${cost}  |  Elapsed: ${elapsed}  |  Last update: ${
      meta.lastUpdate ? new Date(meta.lastUpdate).toLocaleString() : "?"
    }`
  );

  const isDone =
    status === "completed" || status === "failed" || status === "killed";

  if (opts.follow) {
    if (isDone) {
      console.log(`\n✅ Agent already ${status}. Nothing to follow.\n`);
    } else {
      await followTask(resolvedId, lastThread.length);
    }
  } else if (!isDone) {
    // Without -f, if agent is still running, hint that they can follow
    console.log(`\n⏳ Agent is ${status}. Use -f to follow live output.\n`);
  } else {
    console.log("");
  }
}

/**
 * Poll metadata.json every second, printing any new messages as they arrive.
 * Exits when the agent status becomes completed/failed/killed.
 */
async function followTask(
  resolvedId: string,
  seenCount: number
): Promise<void> {
  console.log(`\n👁  Following agent output… (Ctrl+C to stop)\n`);

  // Check upfront — if already done, exit immediately
  const initialMeta = loadMeta(resolvedId);
  const initialStatus = getStatus(resolvedId, initialMeta);
  if (
    initialStatus === "completed" ||
    initialStatus === "failed" ||
    initialStatus === "killed"
  ) {
    console.log(`✅ Agent already ${initialStatus}. Nothing to follow.\n`);
    return;
  }

  let seen = seenCount;

  const interval = setInterval(() => {
    const meta = loadMeta(resolvedId);
    if (!meta) return;

    const threads: any[][] = meta.threads ?? [];
    if (threads.length === 0) return;
    const thread = threads[threads.length - 1];

    if (thread.length > seen) {
      for (let i = seen; i < thread.length; i++) {
        console.log(formatMessage(thread[i], i));
      }
      seen = thread.length;
    }
    const status = getStatus(resolvedId, meta);
    if (status === "completed" || status === "failed" || status === "killed") {
      const cost =
        meta.totalCostUsd != null
          ? `$${(meta.totalCostUsd as number).toFixed(4)}`
          : "?";
      console.log(
        `\n─────────────────────────────────────────────────────────────────────────────────`
      );
      console.log(
        `✅ Agent ${status}. Cost: ${cost}  |  Elapsed: ${elapsedStr(
          meta.startTime,
          meta.lastUpdate
        )}`
      );
      clearInterval(interval);
      process.exit(0);
    }
  }, 1000);

  // Keep process alive
  await new Promise<void>(() => {});
}

async function cmdSyncRemote(
  taskIdOrIndex: string | undefined,
  opts: { index?: string; worker?: string; remoteTaskId?: string }
): Promise<void> {
  const value = opts.index ?? taskIdOrIndex;
  if (!value) {
    console.error("Provide a task ID or use -i <number> to select by index.");
    process.exit(1);
  }
  // On a worker the task id is the worker's local id, so don't resolve locally.
  const resolvedId = opts.worker ? value : resolveTaskId(value);
  if (!resolvedId) {
    console.error(`Task not found: ${value}`);
    process.exit(1);
    return;
  }
  const { syncAgentRemote } = await import("../agents/tools/syncAgentRemote");
  const res = await syncAgentRemote({
    taskId: resolvedId,
    remoteTaskId: opts.remoteTaskId,
    worker: opts.worker,
  });
  if (!res.success) {
    console.error(`Remote sync failed: ${res.error ?? "unknown error"}`);
    process.exit(1);
    return;
  }
  console.log(
    `${res.alreadyLinked ? "Already synced" : "Synced"}: ${res.taskId} -> remote task ${res.remoteTaskId}`
  );
}

export interface AgentsSyncOptions {
  index?: string;
  since?: string;
  dryRun?: boolean;
  force?: boolean;
  concurrency?: string | number;
}

/**
 * `knowhow agents sync [taskId] [--since <when>]`: backfill finished local
 * tasks to the knowhow backend, one remote session per task.
 * Returns the process exit code (0 ok, 1 arg error or every sync failed).
 */
export async function cmdSync(
  taskIdOrIndex: string | undefined,
  opts: AgentsSyncOptions
): Promise<number> {
  const backfill = await import("../services/AgentTaskBackfill");
  const value = opts.index ?? taskIdOrIndex;
  if (!value && !opts.since) {
    console.error("Provide a task ID, -i <number>, or --since <when> (e.g. --since \"10 days ago\").");
    return 1;
  }
  const concurrency = Number(opts.concurrency ?? 3);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error(`Invalid --concurrency: ${opts.concurrency}`);
    return 1;
  }
  let since: Date | undefined;
  if (opts.since) {
    since = backfill.parseSinceDate(opts.since);
    if (!since) {
      console.error(
        `Could not parse --since "${opts.since}". Try "10 days ago", "2 weeks ago", "12h" or "2026-12-01".`
      );
      return 1;
    }
  }

  const isRunning = (taskId: string, meta: any) =>
    ACTIVE_STATUSES.has(getStatus(taskId, meta));
  const classifyOpts = { since, force: opts.force, isRunning };

  let tasks: BackfillTask[];
  if (value) {
    const resolvedId = resolveTaskId(value, true);
    if (!resolvedId || !fs.existsSync(path.join(AGENTS_DIR, resolvedId))) {
      console.error(`Task not found: ${value}`);
      return 1;
    }
    tasks = [backfill.classifyTask(AGENTS_DIR, resolvedId, classifyOpts)];
  } else {
    tasks = backfill.scanTasks(AGENTS_DIR, classifyOpts);
  }

  const by = (c: string) => tasks.filter((t) => t.category === c);
  const candidates = by("candidate");
  const linked = by("linked");
  const empty = by("empty");
  const running = by("running");
  const invalid = by("invalid");
  const old = by("old");

  console.log(
    `Scanned ${tasks.length} task folder(s)` +
      (since ? ` (since ${since.toISOString()})` : "") +
      `:\n` +
      (since ? `  before --since:          ${old.length}\n` : "") +
      `  to sync:                 ${candidates.length}\n` +
      `  skipped already linked:  ${linked.length}${opts.force ? "" : " (use --force to re-sync)"}\n` +
      `  skipped empty/no prompt: ${empty.length}\n` +
      `  skipped still running:   ${running.length}\n` +
      `  skipped invalid:         ${invalid.length}`
  );

  if (opts.dryRun) {
    for (const t of candidates) {
      const when = (t.startTime ?? t.modifiedTime)?.toISOString() ?? "?";
      const prompt = (t.prompt ?? "").replace(/\s+/g, " ").slice(0, 70);
      console.log(`  ${when}  ${shortId(t.taskId, 60).padEnd(61)} ${t.messageCount} msgs  ${prompt}`);
    }
    if (value) {
      for (const t of tasks.filter((t) => t.category !== "candidate")) {
        console.log(`  skip ${t.taskId}: ${t.reason}`);
      }
    }
    console.log("\nDry run: nothing was sent.");
    return 0;
  }

  if (candidates.length === 0) {
    if (value && tasks[0]) {
      console.log(`Nothing to sync: ${tasks[0].taskId} ${tasks[0].reason ?? ""}`.trim());
      if (tasks[0].remoteTaskId) console.log(`Remote task: ${tasks[0].remoteTaskId}`);
    } else {
      console.log("Nothing to sync.");
    }
    return 0;
  }

  const { KnowhowSimpleClient } = await import("../services/KnowhowClient");
  const { resolveConfiguredWorkerId } = await import("../services/RemoteTaskLink");
  const client = new KnowhowSimpleClient();
  client.refreshJwt();
  try {
    const me = await client.me();
    console.log(`\nAuthenticated as ${(me.data as any)?.user?.email || (me.data as any)?.email || "unknown"}`);
  } catch (e: any) {
    console.error(`Remote auth failed: ${e?.message ?? e}`);
    return 1;
  }
  const workerId = await resolveConfiguredWorkerId();

  let done = 0;
  const results = await backfill.runPool(candidates, concurrency, async (t) => {
    const r = await backfill.backfillTask(t, { client, baseDir: AGENTS_DIR, workerId });
    done++;
    const tag = `[${done}/${candidates.length}]`;
    if (r.ok) console.log(`${tag} ✅ ${t.taskId} -> ${r.remoteTaskId}`);
    else console.log(`${tag} ❌ ${t.taskId}: ${r.error}`);
    return r;
  });

  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  console.log(
    `\nSummary: synced ${ok.length}, skipped already linked ${linked.length}, ` +
      `skipped empty ${empty.length}, skipped running ${running.length}, ` +
      `skipped invalid ${invalid.length}, failed ${failed.length}`
  );
  if (failed.length) {
    console.log("Failures:");
    for (const f of failed) console.log(`  ${f.taskId}: ${f.error}`);
  }
  return ok.length === 0 && failed.length > 0 ? 1 : 0;
}

async function cmdAttach(
  taskIdOrIndex: string | undefined,
  opts: { index?: string }
): Promise<void> {
  const value = opts.index ?? taskIdOrIndex;
  if (!value) {
    console.error("Provide a task ID or use -i <number> to select by index.");
    process.exit(1);
  }

  let resolvedId = resolveTaskId(value);
  if (!resolvedId) {
    // Remote (backend-synced) task: a UUID with no local dir is passed
    // straight through to /attach, which attaches via the web.
    const { isRemoteTaskId, stripRemotePrefix } = await import(
      "../services/RemoteWorkers"
    );
    if (isRemoteTaskId(value.trim())) {
      resolvedId = stripRemotePrefix(value.trim());
    }
  }
  if (!resolvedId) {
    console.error(`Task not found: ${value}`);
    const rows = buildRows(true);
    if (rows.length > 0) {
      console.error("\nAvailable tasks:");
      rows.forEach((r, i) => console.error(`  ${i + 1}. ${r.displayId}`));
    }
    process.exit(1);
    return;
  }

  // Delegate to the full knowhow chat interface.
  // This gives the complete interactive experience: /logs, /poke, /kill,
  // /detach — exactly the same as `knowhow chat` then typing the command.
  const { setupServices } = await import("./services");
  await setupServices();

  // Always use /attach — if the user wants to resume they can do so from chat
  await startChat(`/attach ${resolvedId}`);
}

/**
 * Print the final answer (the result of the agent's finalAnswer tool call) for
 * a completed task. Reads `metadata.result`, falling back to the last assistant
 * message in the thread if `result` isn't present. This lets a human read what
 * a finished agent concluded with, even if they never attached before it ended.
 */
async function cmdAnswer(
  taskIdOrIndex: string | undefined,
  opts: { index?: string; raw: boolean }
): Promise<void> {
  const value = opts.index ?? taskIdOrIndex;
  if (!value) {
    console.error("Provide a task ID or use -i <number> to select by index.");
    process.exit(1);
  }

  const resolvedId = resolveTaskId(value, true);
  if (!resolvedId) {
    console.error(`Task not found: ${value}`);
    const rows = buildRows(true);
    if (rows.length > 0) {
      console.error("\nAvailable tasks:");
      rows.forEach((r, i) => console.error(`  ${i + 1}. ${r.displayId}`));
    }
    process.exit(1);
    return;
  }

  const meta = loadMeta(resolvedId);
  if (!meta) {
    console.error(`No metadata found for task: ${resolvedId}`);
    process.exit(1);
    return;
  }

  // Prefer the stored finalAnswer result; fall back to the last assistant message.
  let answer: string | undefined =
    typeof meta.result === "string" && meta.result.trim()
      ? meta.result
      : undefined;

  // Tasks finished with finalAnswer("final_answer") before the reuse swap
  // worked stored the bare sentinel; recover the real text from the thread.
  if (answer && isFinalAnswerReuse(answer)) {
    const threads: any[][] = meta.threads ?? [];
    answer =
      (threads.length > 0 &&
        findReusableAssistantContent(threads[threads.length - 1])) ||
      undefined;
  }

  if (!answer) {
    const threads: any[][] = meta.threads ?? [];
    if (threads.length > 0) {
      answer = lastAssistantMessage(threads[threads.length - 1]);
    }
  }

  if (opts.raw) {
    console.log(answer ?? "");
    return;
  }

  const status = getStatus(resolvedId, meta);
  if (!answer) {
    console.log(`\n📭 No final answer available for task: ${resolvedId}`);
    console.log(`   Status: ${status}`);
    if (status !== "completed") {
      console.log(
        `   The agent hasn't finished yet — attach with 'knowhow agents attach' to follow it.`
      );
    }
    return;
  }

  console.log(`\n💬 Final answer for task: ${resolvedId}`);
  console.log(
    `   Agent: ${meta.agentName ?? "?"}  |  Status: ${status}  |  Cost: ${
      meta.totalCostUsd != null
        ? "$" + (meta.totalCostUsd as number).toFixed(4)
        : "?"
    }`
  );
  console.log("─".repeat(80));
  console.log(answer);
  console.log("─".repeat(80) + "\n");
}

interface HistoryRunOptions {
  rollback: string;
  input?: string;
  taskId?: string;
  messageId?: string;
  syncFs?: boolean;
  provider?: string;
  model?: string;
  agentName?: string;
  /** Only accepted if it equals the saved (pinned) runtime; never changes it. */
  runtime?: string;
  reasoningEffort?: string;
  renderer?: string;
  index?: string;
  headless?: boolean;
}

async function runFromHistory(
  sourceTaskId: string,
  options: HistoryRunOptions,
  fork: boolean,
  getChatService: () => any
): Promise<void> {
  const rollback = Number(options.rollback);
  if (!Number.isInteger(rollback) || rollback < 0) {
    throw new Error("--rollback must be a non-negative integer");
  }
  // Syntax-check a requested runtime up front (fail closed); it is compared
  // with the saved pin once the task settings are loaded.
  validateRuntimeArg(options.runtime);
  // On a fork, --model alone is handled by the interactive picker (it resolves
  // partial names like "opus" and sets the matching provider).
  const modelIsOverride = !!options.model && !(fork && !options.provider);
  const hasHeadlessOverrides = !!(
    options.input || options.messageId || options.syncFs || options.provider ||
    modelIsOverride || options.agentName || options.runtime || options.reasoningEffort ||
    options.renderer || options.taskId
  );
  if (process.stdin.isTTY && !options.headless && !hasHeadlessOverrides) {
    const command = fork ? "/fork" : "/resume";
    const { setupServices } = await import("./services");
    await setupServices();
    const modelArg =
      fork && options.model ? ` --model ${JSON.stringify(options.model)}` : "";
    await startChat(
      `${command} ${sourceTaskId} --rollback ${rollback}${modelArg}`
    );
    return;
  }
  const requestedReasoningEffortValue = options.reasoningEffort;
  if (
    requestedReasoningEffortValue !== undefined &&
    !isReasoningEffort(requestedReasoningEffortValue)
  ) {
    throw new Error(
      `Invalid reasoning effort "${requestedReasoningEffortValue}". Expected one of: ${REASONING_EFFORTS.join(
        ", "
      )}.`
    );
  }
  const requestedReasoningEffort =
    requestedReasoningEffortValue as CompletionOptions["reasoning_effort"];

  const { setupServices } = await import("./services");
  await setupServices();
  const chatService = getChatService();
  let config: any = {};
  try {
    config = await getConfig();
  } catch (_) {}
  const rendererSpecifier =
    options.renderer ?? config.chat?.renderer ?? "basic";
  const resolvedRenderer =
    rendererSpecifier === "basic" && !process.stdout.isTTY
      ? "plain"
      : rendererSpecifier;
  try {
    chatService.setContext({ renderer: await loadRenderer(resolvedRenderer) });
  } catch (err: any) {
    console.warn(
      `⚠ Could not load renderer "${resolvedRenderer}": ${err.message}`
    );
    chatService.setContext({
      renderer: !process.stdout.isTTY
        ? new PlainRenderer()
        : await loadRenderer("basic"),
    });
  }

  const agentModule = new AgentModule();
  const threads = await agentModule.loadThreadsForTask(
    sourceTaskId,
    options.messageId
  );
  const savedSettings = await agentModule.loadTaskSettings(
    sourceTaskId,
    options.messageId
  );
  await agentModule.initialize(chatService);

  // A saved explicit/external runtime is pinned: a resume or fork never moves a
  // task to another runtime, and a conflicting --runtime is rejected.
  const pinnedRuntime = resolvePinnedRuntime(savedSettings, options.runtime);
  if (isExternalRuntime(pinnedRuntime)) {
    if (options.provider) {
      throw new RuntimeDispatchError(
        "runtime_pinned",
        `--provider cannot be changed on a task pinned to runtime "${pinnedRuntime}".`,
        "Start a new linked task to use another provider."
      );
    }
    if (options.agentName) {
      throw new RuntimeDispatchError(
        "runtime_pinned",
        `--agent-name cannot be changed on a task pinned to runtime "${pinnedRuntime}".`,
        "Start a new linked task to use another agent."
      );
    }
  }

  // Resolve a (possibly partial) --model to a concrete provider/model so a
  // fork onto another vendor doesn't keep the saved provider.
  let resolvedModel = options.model;
  let resolvedProvider = options.provider;
  // external runtimes use runtime-native model names; skip the Knowhow picker
  if (options.model && !options.provider && !isExternalRuntime(pinnedRuntime)) {
    const { services } = await import("../services");
    const { flattenModels, resolveModelInput } = await import(
      "../chat/modelPicker"
    );
    const res = resolveModelInput(
      options.model,
      flattenModels(services().Clients.listAllModels())
    );
    if (res.kind === "selected") {
      resolvedModel = res.model;
      resolvedProvider = res.provider;
    } else if (res.kind === "ambiguous") {
      throw new Error(
        `--model "${options.model}" is ambiguous. Matches: ` +
          res.matches.slice(0, 10).map((m) => `${m.provider}/${m.model}`).join(", ")
      );
    }
  }
  const { taskCompleted } = await agentModule.resumeFromMessages({
    agentName: options.agentName || savedSettings.agentName || "Patcher",
    ...(pinnedRuntime
      ? { runtime: pinnedRuntime, requestedRuntime: pinnedRuntime }
      : {}),
    input: options.input || "Please continue from where you left off.",
    threads,
    messageId: fork ? undefined : options.messageId,
    taskId: fork ? options.taskId : sourceTaskId,
    // sourceTaskId may itself be a remote UUID when there is no local metadata;
    // AgentModule validates it and rejects filesystem slugs.
    remoteTaskId: fork ? undefined : savedSettings.remoteTaskId || sourceTaskId,
    syncFs: options.syncFs,
    rollback,
    fork,
    model: resolvedModel || savedSettings.model,
    provider: resolvedProvider || savedSettings.provider,
    reasoningEffort: requestedReasoningEffort || savedSettings.reasoningEffort,
    summarizeReasoning: savedSettings.summarizeReasoning,
    enabledTools: savedSettings.enabledTools,
  });
  await taskCompleted;
}

function addHistoryRunOptions(
  command: Command,
  includeDestinationTaskId: boolean
): Command {
  command
    .option(
      "-i, --index <number>",
      "Select task by row number from 'agents list'"
    )
    .option(
      "--rollback <count>",
      "Discard the newest N agent interactions before continuing",
      "0"
    )
    .option("--input <text>", "Message to send after restoring history")
    .option(
      "--message-id <messageId>",
      "Knowhow message ID for remote task lookup"
    )
    .option("--sync-fs", "Enable filesystem-based synchronization")
    .option("--provider <provider>", "Override the saved AI provider")
    .option(
      "--model <model>",
      "Override the saved model (fork: partial names like \"opus\" are resolved; omit to be asked interactively)"
    )
    .option("--agent-name <name>", "Override the saved agent")
    .option(
      "--runtime <runtime>",
      "Must match the task's saved runtime (the runtime is pinned and cannot be changed on resume/fork)"
    )
    .option(
      "--reasoning-effort <effort>",
      `Reasoning effort: ${REASONING_EFFORTS.join(", ")}`
    )
    .option(
      "--renderer <name>",
      "Renderer to use (default: from config or basic)"
    )
    .option(
      "--headless",
      "Run to completion without opening the attached chat interface"
    );
  if (includeDestinationTaskId) {
    command.option(
      "--task-id <taskId>",
      "Explicit task ID for the newly forked task"
    );
  }
  return command;
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

export function addAgentsCommand(
  program: Command,
  getChatService: () => any
): void {
  const agents = program
    .command("agents")
    .description("Manage running, recent, and historical agent tasks");

  agents
    .command("list")
    .description(
      "List known agent task directories with their status and cost. " +
        "Shows only active/recent tasks by default; use --all to include completed."
    )
    .option("--all", "Include completed and killed tasks", false)
    .option("--json", "Output as JSON", false)
    .option(
      "--wide",
      "Also show parent task, last assistant message (one line) and report path",
      false
    )
    .action(async (opts) => {
      await cmdList(opts);
    });

  agents
    .command("status [taskId]")
    .description(
      "Show a summary for a specific agent task: status, last tool, cost, elapsed. " +
        "Accepts a full task ID, partial substring, or -i <number> for row index from 'agents list'."
    )
    .option(
      "-i, --index <number>",
      "Select task by row number from 'agents list'"
    )
    .action(async (taskId: string | undefined, opts: { index?: string }) => {
      await cmdStatus(taskId, opts);
    });

  agents
    .command("tail [taskId]")
    .description(
      "Print the last N messages from an agent's persisted thread. " +
        "Accepts a full task ID, partial substring, or -i <number> for row index from 'agents list'. " +
        "Use -f to follow live output."
    )
    .option(
      "-i, --index <number>",
      "Select task by row number from 'agents list'"
    )
    .option(
      "-n, --count <number>",
      "Number of messages to show",
      (v) => parseInt(v, 10),
      20
    )
    .option("--raw", "Output raw JSON of messages", false)
    .option("-f, --follow", "Follow live output (poll for new messages)", false)
    .action(
      async (
        taskId: string | undefined,
        opts: { count: number; raw: boolean; follow: boolean; index?: string }
      ) => {
        await cmdTail(taskId, opts);
      }
    );

  agents
    .command("attach [taskId]")
    .description(
      "Attach to a running agent and follow its live output. " +
        "Shows recent history then streams new messages as they arrive. " +
        "Accepts a full task ID, partial substring, or -i <number> for row index from 'agents list'."
    )
    .option(
      "-i, --index <number>",
      "Select task by row number from 'agents list'"
    )
    .action(async (taskId: string | undefined, opts: { index?: string }) => {
      await cmdAttach(taskId, opts);
    });

  agents
    .command("sync-remote [taskId]")
    .description(
      "Sync a running agent to the knowhow backend at any point (creates a remote task, pushes the full history and keeps syncing). " +
        "Accepts a full task ID, partial substring, or -i <number> for row index from 'agents list'."
    )
    .option(
      "-i, --index <number>",
      "Select task by row number from 'agents list'"
    )
    .option("--worker <idOrName>", "Run the sync on a remote worker (taskId is the worker's local task id)")
    .option("--remote-task-id <uuid>", "Attach to this existing remote task instead of creating one")
    .action(
      async (
        taskId: string | undefined,
        opts: { index?: string; worker?: string; remoteTaskId?: string }
      ) => {
        await cmdSyncRemote(taskId, opts);
      }
    );

  agents
    .command("sync [taskId]")
    .description(
      "Backfill finished local agent tasks to the knowhow backend (web UI). " +
        "Syncs one task (full/partial ID or -i <number>), or with --since every task in .knowhow/processes/agents/ " +
        "started or modified after that time. Each task gets its own remote session; its stored threads and cost are " +
        "pushed and the remote task id is written back to metadata.json. Tasks already linked, empty tasks (no prompt/threads) " +
        "and still-running tasks are skipped (use `agents sync-remote` for live tasks)."
    )
    .option("-i, --index <number>", "Select task by row number from 'agents list'")
    .option(
      "--since <when>",
      'Sync all tasks since this time, e.g. "10 days ago", "2 weeks ago", "12h", "2026-12-01"'
    )
    .option("--dry-run", "List what would be synced and print counts; no network calls", false)
    .option("--force", "Re-sync tasks that are already linked to a remote task", false)
    .option("--concurrency <n>", "Number of tasks to sync in parallel", "3")
    .addHelpText(
      "after",
      "\nExamples:\n" +
        "  knowhow agents sync 1797715023-my-task\n" +
        '  knowhow agents sync --since "10 days ago" --dry-run\n' +
        '  knowhow agents sync --since "2 weeks ago" --concurrency 5\n'
    )
    .action(async (taskId: string | undefined, opts: AgentsSyncOptions) => {
      try {
        const code = await cmdSync(taskId, opts);
        process.exitCode = code;
      } catch (e: any) {
        console.error(`agents sync failed: ${e?.message ?? e}`);
        process.exitCode = 1;
      }
    });

  agents
    .command("answer [taskId]")
    .description(
      "Print the final answer (finalAnswer result) of a completed agent task, formatted for reading. " +
        "Reads metadata.result, falling back to the last assistant message. " +
        "Accepts a full task ID, partial substring, or -i <number> for row index from 'agents list'."
    )
    .option(
      "-i, --index <number>",
      "Select task by row number from 'agents list'"
    )
    .option(
      "--raw",
      "Print only the raw answer text (no header/formatting)",
      false
    )
    .action(
      async (
        taskId: string | undefined,
        opts: { index?: string; raw: boolean }
      ) => {
        await cmdAnswer(taskId, opts);
      }
    );
  addHistoryRunOptions(
    agents
      .command("resume [taskId]")
      .description(
        "Resume an existing agent task. Accepts a task ID, partial substring, or -i <number> for row index from 'agents list'."
      ),
    false
  ).action(async (taskId: string | undefined, opts: HistoryRunOptions) => {
    try {
      const value = opts.index ?? taskId;
      if (!value) {
        throw new Error("Provide a task ID or use -i <number> to select by index.");
      }
      const resolvedId = resolveTaskId(value);
      if (!resolvedId) {
        throw new Error(`Task not found: ${value}`);
      }
      await runFromHistory(resolvedId, opts, false, getChatService);
    } catch (error) {
      console.error("Error resuming agent:", error);
      process.exitCode = 1;
    }
  });

  addHistoryRunOptions(
    agents
      .command("fork [sourceTaskId]")
      .description(
        "Fork an existing agent task into a new task. Accepts a task ID, partial substring, or -i <number> for row index from 'agents list'."
      ),
    true
  ).action(async (sourceTaskId: string | undefined, opts: HistoryRunOptions) => {
    try {
      const value = opts.index ?? sourceTaskId;
      if (!value) {
        throw new Error(
          "Provide a task ID or use -i <number> to select by index."
        );
      }
      const resolvedId = resolveTaskId(value);
      if (!resolvedId) {
        throw new Error(`Task not found: ${value}`);
      }
      await runFromHistory(resolvedId, opts, true, getChatService);
    } catch (error) {
      console.error("Error forking agent:", error);
      process.exitCode = 1;
    }
  });
}
