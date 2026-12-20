/**
 * Session Manager Service - Handles agent session persistence and restoration
 */
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as path from "path";
import { TaskInfo, ChatSession } from "../chat/types";
import { TraceAll } from "../util/Trace";
import { getDefaultRedactor } from "./secrets/Redactor";

/** Scrub known secret values before a session touches disk (no-op when redaction is disabled). */
function redactSession<T>(session: T): T {
  return getDefaultRedactor().redactDeep(session).value;
}

const SUMMARY_CACHE_VERSION = 1;
type SummaryCache = Record<
  string,
  { mtimeMs: number; size: number; summary?: ChatSession }
>;

/**
 * Write via temp file + rename so a concurrent writer/reader never sees a
 * half-written or interleaved file (that produced "Unexpected non-whitespace
 * character after JSON" corruption in session files).
 */
function writeFileAtomic(filePath: string, data: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

/** Session without its (potentially huge) threads, for listings. */
function toSessionSummary(session: ChatSession): ChatSession {
  const { threads: _threads, ...rest } = session;
  const initialInput =
    typeof rest.initialInput === "string" && rest.initialInput.length > 2000
      ? rest.initialInput.slice(0, 2000)
      : rest.initialInput;
  return { ...rest, initialInput, threads: [] };
}

/**
 * SessionManager handles saving, loading, and managing agent sessions
 */
@TraceAll()
export class SessionManager {
  private sessionsDir: string;

  constructor(sessionsDir: string = "./.knowhow/chats/sessions") {
    this.sessionsDir = sessionsDir;
    this.ensureSessionsDirectoryExists();
  }

  /**
   * Ensure the sessions directory exists
   */
  private ensureSessionsDirectoryExists(): void {
    if (!fs.existsSync(this.sessionsDir)) {
      fs.mkdirSync(this.sessionsDir, { recursive: true });
    }
  }

  /**
   * Generate human-readable task ID from initial input
   */
  generateTaskId(initialInput: string): string {
    const words = initialInput
      .toLowerCase()
      .replace(/[^\w\s]/g, "")
      .split(/\s+/)
      .filter((word) => word.length > 2)
      .slice(0, 9);

    const wordPart = words.join("-") || "task";
    const epochSeconds = Math.floor(Date.now() / 1000);
    const fullId = `${epochSeconds}-${wordPart}`;
    // Truncate to 80 chars to avoid ENAMETOOLONG filesystem errors
    return fullId.slice(0, 80);
  }

  /**
   * Save session to file
   */
  saveSession(taskId: string, taskInfo: TaskInfo, threads: any[]): void {
    try {
      const sessionPath = path.join(this.sessionsDir, `${taskId}.json`);
      const session: ChatSession = {
        sessionId: taskId,
        knowhowMessageId: taskInfo.knowhowMessageId,
        knowhowTaskId: taskInfo.knowhowTaskId,
        chatSessionId: taskInfo.chatSessionId,
        taskId,
        parentTaskId: taskInfo.parentTaskId,
        agentName: taskInfo.agentName,
        initialInput: taskInfo.initialInput,
        status: taskInfo.status,
        startTime: taskInfo.startTime,
        endTime: taskInfo.endTime,
        totalCost: taskInfo.totalCost,
        threads,
        currentThread: 0,
        lastUpdated: Date.now(),
        model: taskInfo.model,
        provider: taskInfo.provider,
        reasoningEffort: taskInfo.reasoningEffort,
        summarizeReasoning: taskInfo.summarizeReasoning,
        enabledTools: taskInfo.enabledTools,
      };

      writeFileAtomic(sessionPath, JSON.stringify(redactSession(session), null, 2));
    } catch (error) {
      console.error(`Error saving session ${taskId}:`, error);
    }
  }

  /**
   * Update existing session with new thread state
   */
  updateSession(
    taskId: string,
    taskInfo: TaskInfo | undefined,
    threads: any[]
  ): void {
    try {
      const sessionPath = path.join(this.sessionsDir, `${taskId}.json`);
      if (fs.existsSync(sessionPath)) {
        const session: ChatSession = JSON.parse(
          fs.readFileSync(sessionPath, "utf8")
        );

        // Update session with current state
        session.threads = threads;
        session.lastUpdated = Date.now();

        if (taskInfo) {
          session.status = taskInfo.status;
          session.endTime = taskInfo.endTime;
          session.totalCost = taskInfo.totalCost;

          // Update Knowhow task fields if they exist in TaskInfo
          session.knowhowMessageId = taskInfo.knowhowMessageId;
          session.knowhowTaskId = taskInfo.knowhowTaskId;
          session.chatSessionId = taskInfo.chatSessionId;

          // Keep the persisted run configuration in sync (captures mid-run
          // model/provider fallbacks) so a resume restores the exact setup.
          if (taskInfo.model !== undefined) session.model = taskInfo.model;
          if (taskInfo.provider !== undefined)
            session.provider = taskInfo.provider;
          if (taskInfo.reasoningEffort !== undefined)
            session.reasoningEffort = taskInfo.reasoningEffort;
          if (taskInfo.summarizeReasoning !== undefined)
            session.summarizeReasoning = taskInfo.summarizeReasoning;
          if (taskInfo.enabledTools !== undefined)
            session.enabledTools = taskInfo.enabledTools;
        }

        writeFileAtomic(sessionPath, JSON.stringify(redactSession(session), null, 2));
      }
    } catch (error) {
      console.error(`Error updating session ${taskId}:`, error);
    }
  }

  /**
   * Load a session by ID
   */
  loadSession(sessionId: string): ChatSession | null {
    try {
      const sessionPath = path.join(this.sessionsDir, `${sessionId}.json`);
      if (fs.existsSync(sessionPath)) {
        const content = fs.readFileSync(sessionPath, "utf-8");
        return JSON.parse(content) as ChatSession;
      }
    } catch (error) {
      console.error(`Failed to load session ${sessionId}:`, error);
    }
    return null;
  }

  /**
   * List available sessions as lightweight summaries (no `threads`).
   *
   * Session files can be tens of MB each and a project can have thousands of
   * them (GBs total). Holding every parsed session in memory blew the default
   * ~4GB heap on /resume, so we only keep summary fields, and cache them in
   * `session-summaries.json` (next to the sessions dir) keyed by file
   * mtime+size so unchanged files are never re-parsed.
   * Use loadSession(id) to get the full session including threads.
   */
  listAvailableSessions(): ChatSession[] {
    try {
      const files = fs.readdirSync(this.sessionsDir);
      const sessionFiles = files.filter((f) => f.endsWith(".json"));

      const sessions: ChatSession[] = [];
      const thresholdTime = 15 * 60 * 1000; // 15 minutes

      const cache = this.readSummaryCache();
      const nextCache: SummaryCache = {};
      let cacheChanged = false;

      for (const file of sessionFiles) {
        const filePath = path.join(this.sessionsDir, file);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(filePath);
        } catch {
          cacheChanged = true;
          continue;
        }

        const cached = cache[file];
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size
        ) {
          nextCache[file] = cached;
          if (cached.summary) sessions.push(cached.summary);
          continue;
        }

        cacheChanged = true;
        try {
          const content = fs.readFileSync(filePath, "utf8");
          let session = JSON.parse(content) as ChatSession;

          // Cleanup check: mark stale running sessions as failed
          const isStale = Date.now() - session.lastUpdated > thresholdTime;
          const isRunning = session.status === "running";

          let finalStat = stat;
          if (isRunning && isStale) {
            console.log(
              `🧹 Marking stale session ${
                session.sessionId
              } as failed (last updated: ${new Date(
                session.lastUpdated
              ).toLocaleString()})`
            );
            session.status = "failed";
            // Preserve original lastUpdated so sessions don't all get the same timestamp
            writeFileAtomic(filePath, JSON.stringify(session, null, 2));
            finalStat = fs.statSync(filePath);
          }

          const summary = toSessionSummary(session);
          session = null as any; // let the full parse be collected
          nextCache[file] = {
            mtimeMs: finalStat.mtimeMs,
            size: finalStat.size,
            summary,
          };
          sessions.push(summary);
        } catch (error) {
          // Remember the failure for this mtime/size so we only warn once
          nextCache[file] = { mtimeMs: stat.mtimeMs, size: stat.size };
          console.warn(
            `Failed to read session file ${file}:`,
            (error as Error).message
          );
        }
      }

      if (
        cacheChanged ||
        Object.keys(cache).length !== Object.keys(nextCache).length
      ) {
        this.writeSummaryCache(nextCache);
      }

      return sessions.sort((a, b) => b.lastUpdated - a.lastUpdated);
    } catch (error) {
      console.warn("Failed to list sessions:", (error as Error).message);
      return [];
    }
  }

  private get summaryCachePath(): string {
    return path.join(path.dirname(this.sessionsDir), "session-summaries.json");
  }

  private readSummaryCache(): SummaryCache {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.summaryCachePath, "utf8"));
      if (parsed?.version === SUMMARY_CACHE_VERSION && parsed.files) {
        return parsed.files as SummaryCache;
      }
    } catch {
      // missing or corrupt cache: rebuild
    }
    return {};
  }

  private writeSummaryCache(files: SummaryCache): void {
    try {
      const tmp = `${this.summaryCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: SUMMARY_CACHE_VERSION, files })
      );
      fs.renameSync(tmp, this.summaryCachePath);
    } catch {
      // cache is best-effort
    }
  }

  /**
   * Check if a session exists
   */
  sessionExists(sessionId: string): boolean {
    const sessionPath = path.join(this.sessionsDir, `${sessionId}.json`);
    return fs.existsSync(sessionPath);
  }

  /**
   * Delete a session
   */
  deleteSession(sessionId: string): boolean {
    try {
      const sessionPath = path.join(this.sessionsDir, `${sessionId}.json`);
      if (fs.existsSync(sessionPath)) {
        fs.unlinkSync(sessionPath);
        return true;
      }
    } catch (error) {
      console.error(`Failed to delete session ${sessionId}:`, error);
    }
    return false;
  }

  async logSessionTable(
    runningTasks: TaskInfo[],
    savedSessions: ChatSession[]
  ) {
    // Display unified table
    console.log("\n📋 Sessions & Tasks:");

    const data = [];
    // Display saved sessions first (historical)
    savedSessions.forEach((session) => {
      const lastUpdated = new Date(session.lastUpdated).toLocaleString();
      const inputPreview =
        session.initialInput && session.initialInput.length > 30
          ? session.initialInput.substring(0, 27) + "..."
          : session.initialInput || "[No input]";
      const cost = session.totalCost
        ? `$${session.totalCost.toFixed(3)}`
        : "$0.000";

      data.push({
        ID: session.sessionId,
        Agent: session.agentName,
        Status: session.status,
        Type: "saved",
        Time: lastUpdated,
        Cost: cost,
        "Initial Input": inputPreview,
      });
    });

    // Display running tasks at the bottom
    runningTasks.forEach((task) => {
      const elapsed = task.endTime
        ? `${Math.round((task.endTime - task.startTime) / 1000)}s`
        : `${Math.round((Date.now() - task.startTime) / 1000)}s`;
      const cost = `$${task.totalCost.toFixed(3)}`;
      const inputPreview =
        task.initialInput.length > 30
          ? task.initialInput.substring(0, 27) + "..."
          : task.initialInput;
      data.push({
        ID: task.taskId,
        Agent: task.agentName,
        Status: task.status,
        Type: "running",
        Time: elapsed,
        Cost: cost,
        "Initial Input": inputPreview,
      });
    });

    console.table(data);
  }

  async logRunningTasks(
    runningTasks: TaskInfo[],
    savedSessions: ChatSession[]
  ) {
    // Show available options for selection
    console.log("\n📋 Available Sessions & Tasks:");
    console.log("─".repeat(80));
    console.log(
      "ID".padEnd(25) + "Agent".padEnd(15) + "Status".padEnd(12) + "Type"
    );
    console.log("─".repeat(80));

    // Show saved sessions
    savedSessions.forEach((session) => {
      console.log(
        session.sessionId.padEnd(25) +
          session.agentName.padEnd(15) +
          session.status.padEnd(12) +
          "saved"
      );
    });

    // Show running tasks
    runningTasks.forEach((task) => {
      console.log(
        task.taskId.padEnd(25) +
          task.agentName.padEnd(15) +
          task.status.padEnd(12) +
          "running"
      );
    });

    console.log("─".repeat(80));
  }

  private parentCache = new Map<string, string | null>();

  /**
   * The parent task of a task (undefined when it has none), read from the
   * agent's metadata.json. A task's parent never changes, so results are
   * cached for the life of the process.
   */
  getParentTaskId(taskId: string): string | undefined {
    if (this.parentCache.has(taskId)) {
      return this.parentCache.get(taskId) ?? undefined;
    }
    const metadataPath = path.join(
      ".knowhow",
      "processes",
      "agents",
      taskId,
      "metadata.json"
    );
    if (!fs.existsSync(metadataPath)) return undefined; // maybe not written yet
    let parent: string | null = null;
    try {
      // metadata.json can be many MB (it holds the threads). parentTaskId is
      // written before `threads`, so the head of the file is enough.
      const fd = fs.openSync(metadataPath, "r");
      let head = "";
      try {
        const buf = Buffer.alloc(256 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        head = buf.toString("utf8", 0, n);
      } finally {
        fs.closeSync(fd);
      }
      const found = head.match(/"parentTaskId":\s*"([^"]+)"/);
      if (found) {
        parent = found[1];
      } else if (!head.includes('"threads":')) {
        // key order unknown (old file / huge prompt): parse the whole file
        const meta = JSON.parse(fs.readFileSync(metadataPath, "utf-8"));
        parent =
          typeof meta.parentTaskId === "string" ? meta.parentTaskId : null;
      }
    } catch {
      return undefined;
    }
    this.parentCache.set(taskId, parent);
    return parent ?? undefined;
  }

  /**
   * Discover agents running in other processes via the filesystem.
   * By default only returns agents that are NOT completed/killed.
   */
  public async discoverFsAgents(
    registeredIds: Set<string>,
    includeCompleted: boolean = false
  ): Promise<Array<{ taskId: string; agentName: string; status: string; totalCostUsd?: number; model?: string; parentTaskId?: string }>> {
    const agentsDir = path.join(".knowhow", "processes", "agents");
    if (!fs.existsSync(agentsDir)) return [];

    const results: Array<{ taskId: string; agentName: string; status: string; totalCostUsd?: number; model?: string; parentTaskId?: string }> = [];

    try {
      const entries = await fsPromises.readdir(agentsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const taskId = entry.name;
        if (registeredIds.has(taskId)) continue; // Already in-process
        const metadataPath = path.join(agentsDir, taskId, "metadata.json");
        try {
          const raw = await fsPromises.readFile(metadataPath, "utf-8");
          const metadata = JSON.parse(raw);
          const status = metadata.status || "unknown";

          // Skip completed/killed tasks unless explicitly requested
          if (!includeCompleted && (status === "completed" || status === "killed")) {
            continue;
          }

          results.push({
            taskId,
            agentName: metadata.agentName || "unknown",
            status,
            totalCostUsd: metadata.totalCostUsd,
            model: metadata.model,
            parentTaskId:
              typeof metadata.parentTaskId === "string"
                ? metadata.parentTaskId
                : undefined,
          });
          this.parentCache.set(taskId, metadata.parentTaskId ?? null);
        } catch {
          // Skip dirs without metadata
        }
      }
    } catch {
      // agentsDir not readable
    }

    return results;
  }
}
