/**
 * Sessions Chat Module - Handles session/attachment related commands
 * Extracted from AgentModule to keep AgentModule focused on agent running logic.
 *
 * Command semantics:
 *   /attach <taskId>  - Attach to a RUNNING session (in-memory, filesystem, or web).
 *                       If the task is completed, the user is told to use /resume instead.
 *   /resume <taskId> [--rollback N] - Continue the same saved task.
 *   /fork [taskId] [--rollback N] [--model M] - Start a new task from saved history,
 *                       asking which model to continue on (current one preselected).
 *                       With no taskId it forks the current/just-failed task; /fork --all lists sessions.
 *   /sessions         - List sessions that can be attached to or resumed.
 *   /children [taskId] - Parent, siblings and children of the current task; pick one to attach.
 *   /parent [taskId]   - The parent chain (parent, grandparent, ...) of the current task; pick one to attach.
 *   /logs [N]         - Show the last N messages from the currently attached agent.
 */
import { BaseChatModule } from "./BaseChatModule";
import { TraceAll } from "../../util/Trace";
import { ChatCommand, ChatMode, ChatContext } from "../types";
import { AgentModule } from "./AgentModule";
import {
  FsSyncedAgentWatcher,
  WebSyncedAgentWatcher,
  WatcherBackedAgent,
} from "../../services/index";
import { TaskInfo, ChatSession } from "../types";
import { KnowhowSimpleClient } from "../../services/KnowhowClient";
import { messagesToRenderEvents } from "../renderer/messagesToRenderEvents";
import { Marked } from "../../utils/index";
import { services } from "../../services/index";
import {
  flattenModels,
  promptForModel,
  resolveModelInput,
  ModelChoice,
} from "../modelPicker";
import * as fs from "fs";
import * as path from "path";

type FsAgentInfo = {
  taskId: string;
  agentName: string;
  status: string;
  totalCostUsd?: number;
  model?: string;
  parentTaskId?: string;
};

/** One line of a task table (/attach, /resume, /fork, /sessions, /children, /parent). */
type TaskRow = {
  id: string;
  agent: string;
  model: string;
  status: string;
  isChild: boolean;
  cost: string;
  parentId?: string;
  type?: string;
  action?: string;
  relation?: string;
};

export function parseHistoryCommandArgs(args: string[]): {
  id?: string;
  rollback: number;
  showAll: boolean;
  model?: string;
} {
  let id: string | undefined;
  let rollback = 0;
  let showAll = false;
  let model: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--all") {
      showAll = true;
    } else if (args[i] === "--rollback") {
      const value = args[++i];
      rollback = Number(value);
      if (!Number.isInteger(rollback) || rollback < 0) {
        throw new Error("--rollback must be a non-negative integer");
      }
    } else if (args[i] === "--model") {
      model = args[++i];
      if (!model) throw new Error("--model requires a value");
    } else if (!id) {
      id = args[i];
    } else {
      throw new Error(`Unexpected argument: ${args[i]}`);
    }
  }
  return { id, rollback, showAll, ...(model ? { model } : {}) };
}

@TraceAll()
export class SessionsModule extends BaseChatModule {
  name = "sessions";
  description = "Session and attachment management";

  private agentModule: AgentModule;

  constructor(agentModule: AgentModule) {
    super();
    this.agentModule = agentModule;
    // After a task fails in chat, "y" forks it; ask which model to continue on.
    this.agentModule.setForkFailedTaskHandler((taskId) =>
      this.resumeById(taskId, 0, true)
    );
  }

  getCommands(): ChatCommand[] {
    return [
      {
        name: "attach",
        description:
          "Attach to a RUNNING session. Use --completed to also see completed sessions.",
        handler: this.handleAttachCommand.bind(this),
      },
      {
        name: "resume",
        description:
          "Resume a completed/saved session with optional additional context",
        handler: this.handleResumeCommand.bind(this),
      },
      {
        name: "fork",
        description:
          "Fork a saved session into a new task on a model you pick (current one preselected); --rollback N discards recent interactions, --model M skips the prompt",
        handler: this.handleForkCommand.bind(this),
      },
      {
        name: "sessions",
        description:
          "List running sessions. Use --completed to also show completed/saved sessions.",
        handler: this.handleSessionsCommand.bind(this),
      },
      {
        name: "children",
        description:
          "Show the parent, siblings and child tasks of the current task (or [taskId]) and attach to one",
        handler: this.handleChildrenCommand.bind(this),
      },
      {
        name: "parent",
        description:
          "Show the parent tasks (parent, grandparent, ...) of the current task (or [taskId]) and attach to one",
        handler: this.handleParentCommand.bind(this),
      },
      {
        name: "logs",
        description: "Show recent messages from attached agent [N=20]",
        handler: this.handleLogsCommand.bind(this),
        modes: ["agent:attached"],
      },
    ];
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // /logs [N]
  // ─────────────────────────────────────────────────────────────────────────────

  async handleLogsCommand(args: string[]): Promise<void> {
    const count = parseInt(args[0] || "20", 10) || 20;
    const activeSyncedWatcher = this.agentModule.getActiveSyncedWatcher();
    const renderer = this.agentModule.getRenderer();
    const taskRegistry = this.agentModule.getTaskRegistry();

    try {
      // Prefer the synced watcher (fs or web attach)
      if (activeSyncedWatcher) {
        const threads = await activeSyncedWatcher.getThreads();
        const lastThread = threads[threads.length - 1] || [];
        const events = messagesToRenderEvents(
          lastThread,
          activeSyncedWatcher.taskId,
          activeSyncedWatcher.agentName
        );
        renderer.logMessages(events, count);
        return;
      }

      // Fall back to in-process task
      const activeTaskId = renderer.getActiveTaskId();
      if (activeTaskId && taskRegistry.has(activeTaskId)) {
        const taskInfo = taskRegistry.get(activeTaskId);
        const agent = taskInfo?.agent;
        if (agent) {
          const threads = agent.getThreads();
          const lastThread = threads[threads.length - 1] || [];
          const events = messagesToRenderEvents(
            lastThread,
            activeTaskId,
            agent.name
          );
          renderer.logMessages(events, count);
          return;
        }
      }

      console.log(
        "No active agent to show logs for. Use /attach <taskId> to attach to an agent first."
      );
    } catch (error) {
      console.error("Error showing logs:", error);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Numbered selection helper
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Shows a prompt and accepts a number (1-based index) to select from a list of IDs.
   * Returns the resolved ID, or undefined if cancelled.
   */
  private async selectByNumber(
    prompt: string,
    allIds: string[]
  ): Promise<string | undefined> {
    const numbers = allIds.map((_, i) => String(i + 1));
    const input = await this.chatService?.getInput(prompt, numbers);
    if (!input || !input.trim()) return undefined;
    const idx = parseInt(input.trim(), 10);
    if (isNaN(idx) || idx < 1 || idx > allIds.length) return undefined;
    return allIds[idx - 1];
  }

  /**
   * Like selectByNumber, but the input line is prefilled with the row number
   * of `defaultId` (when it is in the list). The user can erase it and pick
   * another number, or type a task ID / part of one.
   */
  private async selectSession(
    prompt: string,
    allIds: string[],
    defaultId?: string
  ): Promise<string | undefined> {
    const numbers = allIds.map((_, i) => String(i + 1));
    const defaultIdx = defaultId ? allIds.indexOf(defaultId) + 1 : 0;
    const input = await this.chatService?.getInput(
      prompt,
      numbers,
      [],
      defaultIdx > 0 ? String(defaultIdx) : undefined
    );
    const trimmed = input?.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const idx = parseInt(trimmed, 10);
      return idx >= 1 && idx <= allIds.length ? allIds[idx - 1] : undefined;
    }
    if (allIds.includes(trimmed)) return trimmed;
    const partial = allIds.filter((id) => id.includes(trimmed));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      console.log(`"${trimmed}" matches several tasks; use a number or a longer id.`);
      return undefined;
    }
    return trimmed; // full id of a task that is not in the list
  }

  /**
   * Sessions to list for /resume and /fork: the 10 most recent (or all), plus
   * the `currentId` session when it is older than that so it can be preselected.
   */
  private sessionsToShow(
    all: ChatSession[],
    showAll: boolean,
    currentId?: string
  ): ChatSession[] {
    if (showAll) return all;
    const shown = all.slice(0, 10);
    if (currentId && !shown.some((s) => s.sessionId === currentId)) {
      const current = all.find((s) => s.sessionId === currentId);
      if (current) shown.push(current);
    }
    return shown;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // /attach [taskId]
  // Attaches to a RUNNING session only.  Completed sessions → suggest /resume.
  // ─────────────────────────────────────────────────────────────────────────────

  async handleAttachCommand(args: string[]): Promise<void> {
    const taskRegistry = this.agentModule.getTaskRegistry();
    const sessionManager = this.agentModule.getSessionManager();
    const showCompleted = args.includes("--completed");
    const filteredArgs = args.filter((a) => a !== "--completed");

    if (filteredArgs.length === 0) {
      // Build list of running-only sessions for interactive selection
      const runningTasks = taskRegistry.getAll();
      const fsAgents = await this.getFsAgents(runningTasks);
      // If --completed flag, also fetch saved/completed sessions
      const savedSessions = showCompleted
        ? sessionManager.listAvailableSessions()
        : [];

      if (
        runningTasks.length === 0 &&
        fsAgents.length === 0 &&
        savedSessions.length === 0
      ) {
        console.log(
          "No running sessions found to attach to.\n" +
            "Use /attach --completed to also see completed sessions.\n" +
            "Use /resume <taskId> to resume a completed session."
        );
        return;
      }

      if (showCompleted) {
        this.logSessionsCompact(runningTasks, savedSessions, fsAgents);
      } else {
        this.printRunningTable(runningTasks, fsAgents);
      }

      const allIds = [
        ...runningTasks.map((t) => t.taskId),
        ...fsAgents.map((a) => a.taskId),
        ...(showCompleted ? savedSessions.map((s) => s.sessionId) : []),
      ];

      const selectedId = await this.selectByNumber(
        showCompleted
          ? "Enter number to attach/resume (or press Enter to cancel): "
          : "Enter number to attach to (or press Enter to cancel): ",
        allIds
      );

      if (selectedId) {
        const trimmed = selectedId;
        const isCompleted =
          showCompleted && savedSessions.some((s) => s.sessionId === trimmed);
        if (isCompleted) {
          await this.resumeById(trimmed);
        } else {
          await this.attachById(trimmed);
        }
      }
      return;
    }

    const taskId = filteredArgs[0];
    await this.attachById(taskId);
  }

  /**
   * Core attach logic — only attaches to RUNNING sessions.
   * Completed/saved sessions get a helpful message pointing to /resume.
   */
  private async attachById(id: string): Promise<void> {
    const taskRegistry = this.agentModule.getTaskRegistry();
    const sessionManager = this.agentModule.getSessionManager();

    // ── Case 1: in-memory running task ──────────────────────────────────────
    if (taskRegistry.has(id)) {
      const taskInfo = taskRegistry.get(id)!;
      const context = this.chatService?.getContext();
      const selectedAgent = taskInfo.agent;

      if (context && selectedAgent) {
        context.selectedAgent = selectedAgent;
        context.agentMode = true;
        context.currentAgent = taskInfo.agentName;
        context.currentModel = selectedAgent.getModel();
        context.currentProvider = selectedAgent.getProvider();
      }

      console.log(`🔄 Attached to running task: ${id}`);
      console.log(`   Agent : ${taskInfo.agentName}`);
      console.log(`   Task  : ${taskInfo.initialInput}`);
      console.log(`   Status: ${taskInfo.status}`);
      console.log(
        `   Type /logs to see recent messages, or /detach to detach.`
      );

      // Route through attachedAgentChatLoop so that:
      // 1. wireAgentRendering is called (new output becomes visible)
      // 2. attachedAgent is set (so /poke, /kill, /compact work)
      // 3. a done listener is registered (mode resets when agent finishes)
      // Do NOT pass initialInput — agent is already running, no need to call it again.
      await this.agentModule.attachedAgentChatLoop(id, selectedAgent as any);
      return;
    }

    // ── Case 2: filesystem agent directory ──────────────────────────────────
    const fsAgentPath = path.join(".knowhow", "processes", "agents", id);
    if (fs.existsSync(fsAgentPath)) {
      // Read status — only attach if running
      const status = this.readFsAgentStatus(fsAgentPath);
      if (status === "completed") {
        console.log(
          `⚠️  Task ${id} is completed.\n` +
            `   Use /resume ${id} to resume it with additional context.`
        );
        return;
      }
      await this.attachToFsAgent(id);
      return;
    }

    // ── Case 3: saved session (completed) ───────────────────────────────────
    try {
      const session = sessionManager.loadSession(id);
      if (session) {
        if (session.status === "completed") {
          console.log(
            `⚠️  Session ${id} is completed.\n` +
              `   Use /resume ${id} to resume it with additional context.`
          );
        } else {
          // Session exists but is not yet completed — treat as attach via fs watcher
          // (the agent may be running in another process)
          const fsPath = path.join(".knowhow", "processes", "agents", id);
          if (fs.existsSync(fsPath)) {
            await this.attachToFsAgent(id);
          } else {
            // Try web as last resort
            await this.attachToWebAgent(id);
          }
        }
        return;
      }
    } catch {
      // session not on disk, continue
    }

    // ── Case 4: web task ────────────────────────────────────────────────────
    try {
      await this.attachToWebAgent(id);
      return;
    } catch {
      // not found on web
    }

    console.log(
      `Session/Task "${id}" not found among running tasks, filesystem agents, or web.\n` +
        `Use /sessions to see all known sessions.`
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // /resume [taskId]
  // Resumes a completed/saved session with optional additional context.
  // ─────────────────────────────────────────────────────────────────────────────

  async handleResumeCommand(args: string[]): Promise<void> {
    const sessionManager = this.agentModule.getSessionManager();
    let parsed;
    try {
      parsed = parseHistoryCommandArgs(args);
    } catch (error: any) {
      console.error(`Usage: /resume <taskId> [--rollback N] [--all]\n${error.message}`);
      return;
    }

    if (!parsed.id) {
      // Interactive: show saved sessions for selection
      const showAll = parsed.showAll;
      const allSessions = sessionManager.listAvailableSessions();
      const savedSessions = this.sessionsToShow(allSessions, showAll);
      if (savedSessions.length === 0) {
        console.log("No saved sessions found to resume.");
        return;
      }

      this.printSavedSessionsTable(savedSessions);
      if (!showAll && allSessions.length > 10) {
        console.log(`   ... and ${allSessions.length - 10} more. Use /resume --all to see all sessions.`);
      }

      const allIds = savedSessions.map((s) => s.sessionId);
      const selectedId = await this.selectByNumber(
        "Enter number to resume (or press Enter to cancel): ",
        allIds
      );

      if (selectedId) {
        await this.resumeById(selectedId, parsed.rollback);
      }
      return;
    }

    await this.resumeById(parsed.id, parsed.rollback);
  }

  async handleForkCommand(args: string[]): Promise<void> {
    let parsed;
    try {
      parsed = parseHistoryCommandArgs(args);
    } catch (error: any) {
      console.error(
        `Usage: /fork [taskId] [--rollback N] [--model <model>] [--all]\n${error.message}`
      );
      return;
    }
    let id = parsed.id;
    if (!id) {
      // Interactive: same session list as /resume, with the current task
      // (attached, or the one that just failed) prefilled as the selection.
      // Erase it to pick a different number.
      const currentId = this.agentModule.getCurrentTaskId();
      const sessions = this.agentModule
        .getSessionManager()
        .listAvailableSessions();
      const shown = this.sessionsToShow(sessions, parsed.showAll, currentId);
      if (shown.length === 0) {
        console.log("No saved sessions found to fork.");
        return;
      }
      this.printSavedSessionsTable(shown);
      if (!parsed.showAll && sessions.length > shown.length) {
        console.log(
          `   ... and ${sessions.length - shown.length} more. Use /fork --all to see all sessions.`
        );
      }
      id = await this.selectSession(
        "Enter number to fork (or press Enter to cancel): ",
        shown.map((s) => s.sessionId),
        currentId
      );
      if (!id) return;
    }
    await this.resumeById(id, parsed.rollback, true, parsed.model);
  }

  /** Prompt for the forked/resumed task's message; Enter keeps the current task. */
  private contextPrompt(fork: boolean, currentTask?: string): string {
    if (!fork) {
      return `Add any additional context for resuming this session (or press Enter to skip): `;
    }
    const oneLine = (currentTask || "").replace(/\s+/g, " ").trim();
    const shown = oneLine.length > 80 ? oneLine.slice(0, 77) + "..." : oneLine;
    return (
      `Task for the fork — type a new message, or press Enter to keep the current task` +
      (shown ? ` [${shown}]` : "") +
      `: `
    );
  }

  /**
   * Ask which model a forked task should continue on, with the original
   * task's model/provider preselected. `modelArg` (from --model) skips the prompt.
   */
  private async chooseForkModel(
    current: ModelChoice,
    modelArg?: string
  ): Promise<ModelChoice | undefined> {
    let byProvider: Record<string, string[]> = {};
    try {
      byProvider = services().Clients.listAllModels();
    } catch {
      // no registry available; user can still type provider/model
    }
    const all = flattenModels(byProvider);

    if (modelArg) {
      const res = resolveModelInput(modelArg, all);
      if (res.kind === "selected") {
        return { provider: res.provider, model: res.model };
      }
      if (res.kind === "keep") return { ...current };
      console.log(
        res.kind === "ambiguous"
          ? `"${modelArg}" matches several models; choose one:`
          : `No model matches "${modelArg}"; choose one:`
      );
    }
    return promptForModel({
      current,
      all,
      ask: (prompt) => this.chatService?.getInput(prompt) as Promise<string>,
    });
  }

  private async resumeById(
    id: string,
    rollback = 0,
    fork = false,
    modelArg?: string
  ): Promise<void> {
    const sessionManager = this.agentModule.getSessionManager();

    try {
      const session = sessionManager.loadSession(id);
      if (session) {
        const savedSettings = await this.agentModule
          .loadTaskSettings(session.taskId || id)
          .catch(() => ({} as { model?: string; provider?: string }));
        console.log(`\n📋 Session found: ${id}`);
        console.log(`   Agent  : ${session.agentName}`);
        console.log(
          `   Model  : ${savedSettings.model || session.model || "(agent default)"}`
        );
        console.log(
          `   Provider: ${
            savedSettings.provider || session.provider || "(agent default)"
          }`
        );
        console.log(`   Task   : ${session.initialInput}`);
        console.log(`   Status : ${session.status}`);

        let chosen: ModelChoice | undefined;
        if (fork) {
          chosen = await this.chooseForkModel(
            {
              provider: savedSettings.provider || session.provider,
              model: savedSettings.model || session.model,
            },
            modelArg
          );
          if (!chosen) {
            console.log("Fork cancelled.");
            return;
          }
        }
        const additionalContext = await this.chatService?.getInput(
          this.contextPrompt(fork, session.initialInput)
        );
        if (fork && chosen) {
          const result = await this.agentModule.resumeFromMessages({
            agentName: session.agentName,
            threads: session.threads,
            input: additionalContext?.trim() || session.initialInput,
            interactive: true,
            rollback,
            fork: true,
            model: chosen.model,
            provider: chosen.provider,
            reasoningEffort: session.reasoningEffort,
            summarizeReasoning: session.summarizeReasoning,
            enabledTools: session.enabledTools,
          });
          console.log(`🌿 Forked ${id} into new task ${result.taskId}`);
        } else {
          await this.agentModule.resumeSession(
            id,
            additionalContext?.trim() || undefined,
            rollback
          );
        }
        return;
      }
    } catch (e: any) {
      if (e?.message?.includes("rollback")) throw e;
      // not found as a saved session
    }

    const fsAgentPath = path.join(".knowhow", "processes", "agents", id);
    if (fs.existsSync(fsAgentPath)) {
      const metadataPath = path.join(fsAgentPath, "metadata.json");
      if (fs.existsSync(metadataPath)) {
        try {
          const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf-8"));
          const threads: any[] = metadata.threads || [];
          const agentName = metadata.agentName || "Developer";
          const initialInput = metadata.initialInput || metadata.prompt || "";

          console.log(`\n📋 Found task in filesystem: ${id}`);
          console.log(`   Agent  : ${agentName}`);
          console.log(`   Model  : ${metadata.model || "(agent default)"}`);
          console.log(`   Provider: ${metadata.provider || "(agent default)"}`);
          console.log(`   Task   : ${initialInput}`);
          console.log(`   Status : ${metadata.status || "unknown"}`);

          let chosen: ModelChoice | undefined = {
            provider: metadata.provider,
            model: metadata.model,
          };
          if (fork) {
            chosen = await this.chooseForkModel(chosen, modelArg);
            if (!chosen) {
              console.log("Fork cancelled.");
              return;
            }
          }
          const additionalContext = await this.chatService?.getInput(
            this.contextPrompt(fork, initialInput)
          );
          const normalizedThreads = threads.length > 0 && !Array.isArray(threads[0])
            ? [threads]
            : threads;
          const result = await this.agentModule.resumeFromMessages({
            agentName,
            remoteTaskId: fork
              ? undefined
              : metadata.remoteTaskId || metadata.knowhowTaskId,
            taskId: fork ? undefined : id,
            threads: normalizedThreads,
            input: additionalContext?.trim() || initialInput,
            interactive: true,
            rollback,
            fork,
            model: chosen.model,
            provider: chosen.provider,
            reasoningEffort: metadata.reasoningEffort,
            summarizeReasoning: metadata.summarizeReasoning,
            enabledTools: metadata.enabledTools,
          });
          if (fork) console.log(`🌿 Forked ${id} into new task ${result.taskId}`);
          return;
        } catch (e: any) {
          console.error(`⚠️  Failed to load metadata for task ${id}: ${e.message}`);
          return;
        }
      }
      console.log(
        `⚠️  Task ${id} exists in the filesystem but has no saved session or metadata.\n` +
          `   Use /attach ${id} if it is still running.`
      );
      return;
    }

    console.log(`Session "${id}" not found. Use /sessions to list available sessions.`);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // /children [taskId] and /parent [taskId]
  // Walk the task tree: pick a related task and attach to it.
  // ─────────────────────────────────────────────────────────────────────────────

  /** Every task we know about (running, other-process, saved), keyed by id. */
  private async buildTaskIndex(): Promise<Map<string, TaskRow>> {
    const taskRegistry = this.agentModule.getTaskRegistry();
    const sessionManager = this.agentModule.getSessionManager();
    const index = new Map<string, TaskRow>();
    // Lowest priority first; later sets overwrite with fresher information.
    for (const s of sessionManager.listAvailableSessions()) {
      index.set(s.sessionId, this.rowFromSession(s));
    }
    const running = taskRegistry.getAll();
    const fsAgents = await this.getFsAgentsIncludingCompleted(running);
    for (const a of fsAgents) {
      const row = this.rowFromFsAgent(a);
      const saved = index.get(a.taskId);
      if (saved && !row.model) row.model = saved.model;
      index.set(a.taskId, row);
    }
    for (const t of running) index.set(t.taskId, this.rowFromTask(t));
    return index;
  }

  /** Resolve the task the command is about: the [taskId] argument or the current task. */
  private resolveRelatedBase(
    args: string[],
    index: Map<string, TaskRow>
  ): string | undefined {
    const arg = args.find((a) => !a.startsWith("--"));
    if (!arg) return this.agentModule.getCurrentTaskId();
    if (index.has(arg)) return arg;
    const matches = [...index.keys()].filter((id) => id.includes(arg));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      console.log(`"${arg}" matches several tasks; use a longer id.`);
      return undefined;
    }
    return arg;
  }

  private placeholderRow(id: string, relation: string): TaskRow {
    return {
      id,
      agent: "?",
      model: "",
      status: "unknown",
      isChild: false,
      cost: "n/a",
      relation,
    };
  }

  /** Pick a row (default: first) and attach to it. */
  private async attachFromRows(title: string, rows: TaskRow[]): Promise<void> {
    this.printTaskTable(title, rows);
    const selected = await this.selectByNumber(
      "Enter number to attach to (or press Enter to cancel): ",
      rows.map((r) => r.id)
    );
    if (!selected) return;
    const row = rows.find((r) => r.id === selected);
    const taskRegistry = this.agentModule.getTaskRegistry();
    const live =
      taskRegistry.has(selected) ||
      (row && !["completed", "unknown", "stale"].includes(row.status));
    if (live || row?.status === "unknown") {
      await this.attachById(selected);
    } else {
      console.log(`ℹ️  ${selected} is ${row?.status}; resuming it instead.`);
      await this.resumeById(selected);
    }
  }

  async handleChildrenCommand(args: string[]): Promise<void> {
    try {
      const index = await this.buildTaskIndex();
      const baseId = this.resolveRelatedBase(args, index);
      if (!baseId) {
        console.log(
          "No current task. Attach to a task first, or use /children <taskId>."
        );
        return;
      }
      const parentOf = (id: string) => index.get(id)?.parentId;
      const parentId = parentOf(baseId);

      const rows: TaskRow[] = [];
      for (const [id, row] of index) {
        if (id !== baseId && row.parentId === baseId) {
          rows.push({ ...row, relation: "child" });
        }
      }
      const childCount = rows.length;
      if (parentId) {
        for (const [id, row] of index) {
          if (id !== baseId && row.parentId === parentId) {
            rows.push({ ...row, relation: "sibling" });
          }
        }
        rows.push({
          ...(index.get(parentId) ?? this.placeholderRow(parentId, "parent")),
          relation: "parent",
        });
      }

      if (rows.length === 0) {
        console.log(
          `Task ${baseId} has no child tasks, siblings or parent.`
        );
        return;
      }
      if (childCount === 0) console.log(`Task ${baseId} has no child tasks.`);
      await this.attachFromRows(
        `👪 Related tasks of ${baseId}:`,
        rows
      );
    } catch (error) {
      console.error("Error listing related tasks:", error);
    }
  }

  async handleParentCommand(args: string[]): Promise<void> {
    try {
      const index = await this.buildTaskIndex();
      const baseId = this.resolveRelatedBase(args, index);
      if (!baseId) {
        console.log(
          "No current task. Attach to a task first, or use /parent <taskId>."
        );
        return;
      }
      const rows: TaskRow[] = [];
      const seen = new Set<string>([baseId]);
      let id = index.get(baseId)?.parentId;
      while (id && !seen.has(id) && rows.length < 25) {
        seen.add(id);
        const depth = rows.length;
        const relation =
          depth === 0
            ? "parent"
            : depth === 1
            ? "grandparent"
            : `ancestor (${depth + 1})`;
        rows.push({
          ...(index.get(id) ?? this.placeholderRow(id, relation)),
          relation,
        });
        id = index.get(id)?.parentId;
      }
      if (rows.length === 0) {
        console.log(`Task ${baseId} has no parent task.`);
        return;
      }
      await this.attachFromRows(`⬆️  Parent tasks of ${baseId}:`, rows);
    } catch (error) {
      console.error("Error listing parent tasks:", error);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // /sessions [--all] [--csv]
  // Shows all sessions: running ones can be /attach'd, saved ones can be /resume'd
  // ─────────────────────────────────────────────────────────────────────────────

  async handleSessionsCommand(args: string[]): Promise<void> {
    try {
      const showCompleted =
        args.includes("--completed") || args.includes("--all");
      const showCsv = args.includes("--csv");

      const taskRegistry = this.agentModule.getTaskRegistry();
      const sessionManager = this.agentModule.getSessionManager();
      const runningTasks = taskRegistry.getAll();
      const fsAgents = await this.getFsAgents(runningTasks);
      // Only include saved/completed sessions when --completed (or --all) is passed
      const savedSessions = showCompleted
        ? sessionManager.listAvailableSessions()
        : [];

      if (showCompleted) {
        // Show running + completed together
        await this.logSessionTable(true, showCsv, true);
      } else {
        // Only show running tasks + fs agents
        if (runningTasks.length === 0 && fsAgents.length === 0) {
          console.log(
            "No running sessions. Use /sessions --completed to also see completed sessions."
          );
        } else if (showCsv) {
          this.logSessionsCsv(runningTasks, [], fsAgents);
        } else {
          this.logSessionsCompact(runningTasks, [], fsAgents);
        }
      }

      // Interactive selection — running → attach, completed → resume
      const allIds = [
        ...runningTasks.map((t) => t.taskId),
        ...fsAgents.map((a) => a.taskId),
        ...savedSessions.map((s) => s.sessionId),
      ];

      if (allIds.length > 0) {
        const selectedId = await this.selectByNumber(
          showCompleted
            ? "Enter number to attach/resume (or press Enter to skip): "
            : "Enter number to attach to (or press Enter to skip): ",
          allIds
        );

        if (selectedId) {
          const isRunning =
            taskRegistry.has(selectedId) ||
            fsAgents.some((a) => a.taskId === selectedId);

          if (isRunning) {
            await this.attachById(selectedId);
          } else {
            await this.resumeById(selectedId);
          }
        }
      }
    } catch (error) {
      console.error("Error listing sessions and tasks:", error);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Table rendering helpers
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Main session table — shows running, saved, and fs agents.
   */
  async logSessionTable(
    all: boolean = false,
    csv: boolean = false,
    includeFs: boolean = false
  ) {
    const taskRegistry = this.agentModule.getTaskRegistry();
    const sessionManager = this.agentModule.getSessionManager();
    const runningTasks = taskRegistry.getAll();
    let savedSessions = sessionManager.listAvailableSessions();

    if (!all) {
      savedSessions = savedSessions.filter(
        (s) => s.startTime >= this.agentModule.getProcessStartTime()
      );
      const filteredTasks = runningTasks.filter(
        (t) => t.startTime >= this.agentModule.getProcessStartTime()
      );

      const fsAgents = includeFs ? await this.getFsAgents(runningTasks) : [];
      if (
        filteredTasks.length === 0 &&
        savedSessions.length === 0 &&
        fsAgents.length === 0
      ) {
        console.log(
          "No sessions from this process run. Use --all to see all historical sessions."
        );
        return;
      }

      if (csv) {
        this.logSessionsCsv(filteredTasks, savedSessions, fsAgents);
      } else {
        this.logSessionsCompact(filteredTasks, savedSessions, fsAgents);
      }
      return;
    }

    const fsAgents = includeFs
      ? await this.getFsAgentsIncludingCompleted(runningTasks)
      : [];
    if (csv) {
      this.logSessionsCsv(runningTasks, savedSessions, fsAgents);
    } else {
      this.logSessionsCompact(runningTasks, savedSessions, fsAgents);
    }
  }

  // Row builders: every task table shows the model next to the agent and
  // whether the task is a child task next to the status.

  private rowFromTask(t: TaskInfo): TaskRow {
    const sm = this.agentModule.getSessionManager();
    const parentId = t.parentTaskId || sm.getParentTaskId(t.taskId);
    return {
      id: t.taskId,
      agent: t.agentName,
      model: t.model || t.agent?.getModel?.() || "",
      status: t.status,
      isChild: !!parentId,
      parentId,
      cost: `$${(t.totalCost || 0).toFixed(3)}`,
    };
  }

  private rowFromSession(s: ChatSession): TaskRow {
    const sm = this.agentModule.getSessionManager();
    const parentId = s.parentTaskId || sm.getParentTaskId(s.sessionId);
    return {
      id: s.sessionId,
      agent: s.agentName,
      model: s.model || "",
      status: s.status,
      isChild: !!parentId,
      parentId,
      cost: s.totalCost ? `$${s.totalCost.toFixed(3)}` : "$0.000",
    };
  }

  private rowFromFsAgent(a: FsAgentInfo): TaskRow {
    const sm = this.agentModule.getSessionManager();
    const parentId = a.parentTaskId || sm.getParentTaskId(a.taskId);
    return {
      id: a.taskId,
      agent: a.agentName,
      model: a.model || "",
      status: a.status,
      isChild: !!parentId,
      parentId,
      cost: a.totalCostUsd != null ? `$${a.totalCostUsd.toFixed(3)}` : "n/a",
    };
  }

  /**
   * The single table layout used by every task listing:
   * # | taskId | agent | model | status | child | cost [| type | relation | action]
   */
  private printTaskTable(title: string, rows: TaskRow[]): void {
    const showType = rows.some((r) => r.type);
    const showRelation = rows.some((r) => r.relation);
    const showAction = rows.some((r) => r.action);
    const clip = (v: string, n: number) =>
      v.length > n - 2 ? v.substring(0, n - 5) + "..." : v;
    const header = (r?: TaskRow, i?: number) => {
      const c = (v: string, w: number) => v.padEnd(w);
      return (
        c(r ? String(i! + 1) : "#", 5) +
        c(r ? clip(r.id, 40) : "taskId", 40) +
        c(r ? clip(r.agent, 14) : "agent", 14) +
        c(r ? clip(r.model || "-", 24) : "model", 24) +
        c(r ? r.status : "status", 12) +
        c(r ? (r.isChild ? "yes" : "no") : "child", 7) +
        c(r ? r.cost : "cost", showType || showRelation || showAction ? 12 : 0) +
        (showType ? c(r ? r.type || "" : "type", 10) : "") +
        (showRelation ? c(r ? r.relation || "" : "relation", 13) : "") +
        (showAction ? (r ? r.action || "" : "action") : "")
      ).trimEnd();
    };
    const width = Math.max(86, header().length + (showAction ? 8 : 4));
    console.log(`\n${title}`);
    console.log("─".repeat(width));
    console.log(header());
    console.log("─".repeat(width));
    rows.forEach((r, i) => console.log(header(r, i)));
    console.log("─".repeat(width));
  }

  /** Compact table of ONLY running tasks + fs agents (for /attach interactive) */
  private printRunningTable(
    runningTasks: TaskInfo[],
    fsAgents: FsAgentInfo[]
  ): void {
    this.printTaskTable("🏃 Running sessions (attach-able):", [
      ...runningTasks.map((t) => this.rowFromTask(t)),
      ...fsAgents.map((a) => this.rowFromFsAgent(a)),
    ]);
  }

  /** Compact table of ONLY saved sessions (for /resume and /fork interactive) */
  private printSavedSessionsTable(savedSessions: ChatSession[]): void {
    this.printTaskTable(
      "💾 Saved sessions (resumable):",
      savedSessions.map((s) => this.rowFromSession(s))
    );
  }

  /**
   * Full compact list: running + saved + fs agents, with type labels.
   */
  private logSessionsCompact(
    runningTasks: TaskInfo[],
    savedSessions: ChatSession[],
    fsAgents: FsAgentInfo[] = []
  ): void {
    const runningTaskIds = new Set(runningTasks.map((t) => t.taskId));
    const savedIds = new Set(savedSessions.map((s) => s.sessionId));
    const dedupedSaved = savedSessions.filter(
      (s) => !runningTaskIds.has(s.sessionId)
    );
    const allKnownIds = new Set([...runningTaskIds, ...savedIds]);
    const dedupedFs = fsAgents.filter((a) => !allKnownIds.has(a.taskId));

    const rows: TaskRow[] = [
      ...runningTasks.map((t) => ({
        ...this.rowFromTask(t),
        type: "running",
        action: "/attach",
      })),
      ...dedupedFs.map((a) => ({
        ...this.rowFromFsAgent(a),
        type: "fs",
        action: a.status === "completed" ? "/resume" : "/attach",
      })),
      ...dedupedSaved.map((s) => ({
        ...this.rowFromSession(s),
        type: "saved",
        action: "/resume",
      })),
    ];

    if (rows.length === 0) {
      console.log("No sessions found.");
      return;
    }

    this.printTaskTable("📋 Sessions:", rows);
  }

  /**
   * CSV output for sessions.
   */
  private logSessionsCsv(
    runningTasks: TaskInfo[],
    savedSessions: ChatSession[],
    fsAgents: FsAgentInfo[] = []
  ): void {
    const lines = ["taskId,agent,status,type,cost,startTime,initialInput"];
    const runningTaskIds = new Set(runningTasks.map((t) => t.taskId));
    const dedupedSaved = savedSessions.filter(
      (s) => !runningTaskIds.has(s.sessionId)
    );

    for (const t of runningTasks) {
      const input = (t.initialInput || "")
        .replace(/,/g, ";")
        .replace(/\n/g, " ");
      lines.push(
        `${t.taskId},${t.agentName},${t.status},running,${
          t.totalCost?.toFixed(3) || "0.000"
        },${t.startTime},"${input}"`
      );
    }
    for (const s of dedupedSaved) {
      const input = (s.initialInput || "")
        .replace(/,/g, ";")
        .replace(/\n/g, " ");
      lines.push(
        `${s.sessionId},${s.agentName},${s.status},saved,${
          s.totalCost?.toFixed(3) || "0.000"
        },${s.startTime},"${input}"`
      );
    }
    const allKnownIds = new Set([
      ...runningTaskIds,
      ...savedSessions.map((s) => s.sessionId),
    ]);
    for (const a of fsAgents) {
      if (!allKnownIds.has(a.taskId)) {
        lines.push(
          `${a.taskId},${a.agentName},${a.status},fs,${
            a.totalCostUsd != null ? a.totalCostUsd.toFixed(3) : "n/a"
          },n/a,""`
        );
      }
    }
    console.log(lines.join("\n"));
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Low-level attach helpers
  // ─────────────────────────────────────────────────────────────────────────────

  private async attachToFsAgent(taskId: string): Promise<void> {
    const existingWatcher = this.agentModule.getActiveSyncedWatcher();
    if (existingWatcher) {
      existingWatcher.stopWatching();
      this.agentModule.setActiveSyncedWatcher(undefined);
    }

    const watcher = new FsSyncedAgentWatcher();
    await watcher.startWatching(taskId);
    this.agentModule.setActiveSyncedWatcher(watcher);

    const context = this.chatService?.getContext();
    if (context) context.activeAgentTaskId = taskId;

    console.log(`📁 Attached to filesystem agent: ${taskId}`);

    // Enter interactive loop — this sets mode to "agent:attached" and blocks until detach/done/kill
    // attachedAgentChatLoop calls wireAgentRendering internally — do NOT call it here too,
    // otherwise two sets of listeners are registered and output is doubled (or, after detach,
    // the wrong agentEvents object holds the listeners).
    const fsWatcherAgent = new WatcherBackedAgent(watcher);
    await this.agentModule.attachedAgentChatLoop(taskId, fsWatcherAgent);
  }

  private async attachToWebAgent(taskId: string): Promise<void> {
    const client = new KnowhowSimpleClient();
    // Verify the task exists — throws if not found
    const details = await client.getTaskDetails(taskId);

    // Check if it's already completed on the web
    const webStatus = details?.data?.status;
    if (webStatus === "completed" || webStatus === "killed") {
      console.log(
        `⚠️  Web task ${taskId} has status: ${webStatus}.\n` +
          `   Use /resume ${taskId} to resume it with additional context.`
      );
      return;
    }

    const existingWatcher = this.agentModule.getActiveSyncedWatcher();
    if (existingWatcher) {
      existingWatcher.stopWatching();
      this.agentModule.setActiveSyncedWatcher(undefined);
    }

    const watcher = new WebSyncedAgentWatcher(client);
    await watcher.startWatching(taskId);
    this.agentModule.setActiveSyncedWatcher(watcher);

    const context = this.chatService?.getContext();
    if (context) context.activeAgentTaskId = taskId;

    console.log(`🌐 Attached to web agent: ${taskId}`);

    // Enter interactive loop — wireAgentRendering is called inside attachedAgentChatLoop.
    // Do NOT call it here too (would double-register listeners).
    const webWatcherAgent = new WatcherBackedAgent(watcher);
    await this.agentModule.attachedAgentChatLoop(taskId, webWatcherAgent);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Utility helpers
  // ─────────────────────────────────────────────────────────────────────────────

  private readFsAgentStatus(agentPath: string): string {
    try {
      const statusPath = path.join(agentPath, "status.txt");
      if (fs.existsSync(statusPath)) {
        return fs.readFileSync(statusPath, "utf8").trim();
      }
      // Fall back to metadata.json
      const metaPath = path.join(agentPath, "metadata.json");
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        return meta.status || "unknown";
      }
    } catch {
      // ignore
    }
    return "unknown";
  }

  private async getFsAgents(runningTasks: TaskInfo[]): Promise<FsAgentInfo[]> {
    const sessionManager = this.agentModule.getSessionManager();
    const registeredIds = new Set(runningTasks.map((t) => t.taskId));
    return sessionManager.discoverFsAgents(registeredIds);
  }

  private async getFsAgentsIncludingCompleted(
    runningTasks: TaskInfo[]
  ): Promise<FsAgentInfo[]> {
    const sessionManager = this.agentModule.getSessionManager();
    const registeredIds = new Set(runningTasks.map((t) => t.taskId));
    return sessionManager.discoverFsAgents(registeredIds, true);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Public helpers used by CLI (src/cli.ts)
  // ─────────────────────────────────────────────────────────────────────────────

  public async listAvailableSessions(): Promise<ChatSession[]> {
    return this.agentModule.getSessionManager().listAvailableSessions();
  }

  public async listSessionsAndTasks(): Promise<{
    runningTasks: TaskInfo[];
    savedSessions: ChatSession[];
  }> {
    const taskRegistry = this.agentModule.getTaskRegistry();
    const sessionManager = this.agentModule.getSessionManager();
    return {
      runningTasks: taskRegistry.getAll(),
      savedSessions: sessionManager.listAvailableSessions(),
    };
  }
}
