import { assertSafeId } from "../../workers/argSafety";
import { Tool } from "../../clients/types";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { getKnowhowSpawn } from "../../utils/knowhowCommand";
import {
  RUNTIME_IDS,
  isExternalRuntime,
  validateRuntimeRequest,
  type CliRuntime,
} from "../external/runtimeDispatch";

export interface StartAgentTaskParams {
  messageId?: string;
  syncFs?: boolean;
  taskId?: string;
  resume?: boolean;
  forkTaskId?: string;
  rollback?: number;
  prompt: string;
  /**
   * Push this agent's work to a remote Knowhow task identified by taskId.
   * When set (and no messageId), the spawned agent attaches to that remote task.
   */
  syncRemote?: boolean;
  provider?: string;
  model?: string;
  agentName?: string;
  /**
   * Explicit runtime: knowhow | claude-code | codex. Omit for the default
   * behaviour. External runtimes are the agent (no agentName/provider/
   * maxSpendLimit); not allowed on resume/fork (the saved runtime is pinned).
   * Fails closed when the runtime/module/worker is unavailable.
   */
  runtime?: CliRuntime;
  /** Reserved: runtime accounts are not supported yet (rejected if set). */
  runtimeAccountId?: string;
  maxTimeLimit?: number;
  maxSpendLimit?: number;
  /** When true, wait for the agent subprocess to exit before resolving (for generate pipelines). */
  waitForCompletion?: boolean;
  /**
   * The taskId of the parent agent that is spawning this task. Passed to the
   * child via --parent-task-id so the child knows who to report back to. When
   * omitted, it is auto-populated from the per-call context (`_ctx.taskId`) of
   * the spawning agent.
   */
  parentTaskId?: string;
  /**
   * Run this agent on a remote connected worker (id, id-prefix, hostname or
   * `host:folder`) instead of locally. See listWorkers.
   */
  worker?: string;
  /**
   * Optional list of context plugin names to run on the sub-agent's initial prompt.
   * Omitted by default so sub-agents start with a clean prompt without plugin bloat.
   */
  plugins?: string[];
  /** Per-call context injected by ToolsService.callTool (contains caller + taskId). */
  _ctx?: { caller?: any; taskId?: string; [key: string]: any };
}

export interface StartAgentTaskResult {
  success: boolean;
  status: "started" | "completed" | "failed";
  taskId: string;
  pid?: number;
  syncFs: boolean;
  syncReady: boolean;
  agentDir?: string;
  logPath: string;
  parentTaskId?: string;
  exitCode?: number | null;
  error?: string;
  remote?: boolean;
  workerId?: string;
  workerName?: string;
  remoteTaskId?: string;
  sessionId?: string;
  finalAnswer?: string;
  /** Echo of the validated runtime this start accepted (workers must acknowledge it). */
  runtime?: CliRuntime;
}

const PROCESSES_DIR = path.join(process.cwd(), ".knowhow", "processes");
const AGENTS_DIR = path.join(process.cwd(), ".knowhow", "processes", "agents");

/**
 * Generate a task ID matching the format used by SessionManager.generateTaskId()
 * Format: {epochSeconds}-{words-from-prompt}
 */
function generateTaskId(prompt: string): string {
  const words = prompt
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
 * Resolve the remote task id (`remote:<uuid>`) of a parent so a child running
 * on another machine can reply to it. Uses an existing link when there is one,
 * otherwise asks the parent to sync itself to the backend (/sync:remote).
 * Returns undefined when the parent can't be linked (the child then runs
 * without a parent).
 */
export async function resolveRemoteParent(
  parentTaskId?: string
): Promise<string | undefined> {
  if (!parentTaskId) return undefined;
  const remote = await import("../../services/RemoteWorkers");
  if (remote.isRemoteTaskId(parentTaskId)) {
    return `remote:${remote.stripRemotePrefix(parentTaskId)}`;
  }
  const { readLocalRemoteTaskId } = await import("../../services/RemoteTaskLink");
  const linked = readLocalRemoteTaskId(parentTaskId);
  if (linked) return `remote:${linked}`;
  try {
    const { syncLocalAgentRemote } = await import("./syncAgentRemote");
    const res = await syncLocalAgentRemote(parentTaskId);
    return res.success && res.remoteTaskId ? `remote:${res.remoteTaskId}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A short capabilities note appended to a spawned subagent's prompt so it knows
 * it can use the `knowhow agents` and related CLI commands (via its execCommand
 * tool) to coordinate, inspect, and orchestrate other agents — things it may
 * not have dedicated tools for.
 */
function subagentCapabilitiesNote(): string {
  const lines = [
    "",
    "---",
    "SUBAGENT ORCHESTRATION CAPABILITIES:",
    "You are running as a knowhow agent with a synchronized task directory. In addition to your tools,",
    "you can shell out (via execCommand) to the `knowhow agents` CLI to coordinate and inspect other agents:",
    "  • knowhow agents list                 — list running/recent agent tasks (with row indexes)",
    "  • knowhow agents status <id|-i N>      — status, cost, last tool/message for a task",
    "  • knowhow agents tail <id|-i N> [-f]   — read recent messages (read-only; -f to follow live)",
    "  • knowhow agents answer <id|-i N>      — print the final answer of a COMPLETED task",
    "  • knowhow agents attach <id|-i N>      — open the interactive chat attached to a running task",
    "You can spawn more subagents with the startAgentTask tool, or run whole pipelines with the runGenerate tool",
    "(supports dependsOn ordering, per-source agents, and concurrency for map/reduce fan-out).",
    "To coordinate spawned subagents from your tools: use waitForAgentCompleted (join a subagent and",
    "get a structured { status, costUsd, finalAnswer } result) and observe (stream a tool's results",
    "back to yourself on an interval, e.g. observe waitForAgentCompleted or `agents status`).",
    "To communicate with running agents: use sendAgentMessage (send a message or /poke to a child/peer/parent),",
    "replyToParent (report back to whoever spawned you), and connectAgent (wire agents together with an ARRAY",
    "of { listener, speaker } connections — enables bidirectional, pipeline, star, and mesh topologies in one call).",
    "To use other machines: listWorkers, then startAgentTask with worker:<id|name> (runs a full agent on that worker), waitForAgentCompleted/sendAgentMessage work with the returned remote taskId;",
    "remote children can replyToParent too (your task is auto-synced to the backend). syncAgentRemote syncs any agent (default: yourself) to the web UI at any point.",
  ];
  lines.push("---", "");
  return lines.join("\n");
}

/**
 * Creates a chat task in Knowhow based on a message ID and prompt.
 * Spawns the knowhow CLI with the prompt piped via stdin to avoid
 * shell escaping issues with special characters (quotes, backticks,
 * newlines, template expressions, etc.).
 *
 * When syncFs is true, the agent creates a directory at:
 *   .knowhow/processes/agents/{taskId}/
 * with files: status.txt, input.txt, metadata.json
 *
 * To send follow-up messages to the agent, write content to:
 *   .knowhow/processes/agents/{taskId}/input.txt
 * The agent will pick up the new content and process it as a new message.
 */
export async function startAgentTask(params: StartAgentTaskParams): Promise<StartAgentTaskResult> {
  const {
    messageId,
    prompt,
    taskId: providedTaskId,
    resume,
    forkTaskId,
    rollback = 0,
    syncFs,
    syncRemote,
    provider,
    model,
    agentName,
    maxTimeLimit,
    maxSpendLimit,
    waitForCompletion,
    parentTaskId: explicitParentTaskId,
    _ctx,
  } = params;
  if (!prompt) {
    throw new Error("prompt is required to create a chat task");
  }
  // These values become argv entries and filesystem paths (.knowhow/processes/agents/<taskId>): reject
  // option injection ("--x") and path traversal ("../x") up front.
  assertSafeId("taskId", providedTaskId);
  assertSafeId("forkTaskId", forkTaskId);
  assertSafeId("messageId", messageId);
  assertSafeId("parentTaskId", explicitParentTaskId);
  assertSafeId("agentName", agentName, { max: 100 });
  assertSafeId("provider", provider, { max: 50 });
  assertSafeId("model", model, { slash: true, max: 150 });
  // Syntax checks above are NOT authorization: the runtime must be exactly one
  // of the known ids and consistent with the other options (fail closed, before
  // any spawn / remote row is created).
  const runtime = validateRuntimeRequest({
    runtime: params.runtime,
    runtimeAccountId: params.runtimeAccountId,
    agentName,
    provider,
    model,
    maxSpendLimit,
    history: !!resume || !!forkTaskId,
  });
  if (params.worker) {
    if (forkTaskId) {
      throw new Error("forkTaskId is not supported together with worker");
    }
    const { startRemoteAgentTask, waitForRemoteTask } = await import(
      "../../services/RemoteWorkers"
    );
    // Forward the parent as `remote:<uuid>` so the remote child can
    // replyToParent across machines. The parent needs a remote task (its
    // KnowhowWebChannel polls pending messages), so auto-link it if needed.
    const remoteParent = await resolveRemoteParent(
      explicitParentTaskId ?? _ctx?.taskId ?? (_ctx?.caller as any)?.currentTaskId
    );
    const r = await startRemoteAgentTask({
      worker: params.worker,
      prompt,
      agentName,
      provider,
      model,
      ...(runtime ? { runtime } : {}),
      maxTimeLimit,
      maxSpendLimit,
      parentTaskId: remoteParent,
      resumeTaskId: resume ? providedTaskId : undefined,
    });
    const base: StartAgentTaskResult = {
      success: true,
      status: "started",
      taskId: r.taskId,
      parentTaskId: remoteParent,
      remote: true,
      workerId: r.workerId,
      workerName: r.workerName,
      remoteTaskId: r.taskId,
      sessionId: r.sessionId,
      syncFs: false,
      syncReady: false,
      logPath: "",
    };
    if (waitForCompletion) {
      const w = await waitForRemoteTask(r.taskId, {
        timeoutMs: maxTimeLimit ? maxTimeLimit * 60_000 : undefined,
        // A freshly booted sandbox (1 CPU) can take well over the default 90s to boot the
        // agent process and report its first message.
        startupTimeoutMs: 5 * 60_000,
      });
      return {
        ...base,
        status: w.status === "completed" ? "completed" : "failed",
        success: w.status === "completed",
        error: w.error,
        finalAnswer: w.finalAnswer,
      };
    }
    return base;
  }
  if (resume && forkTaskId) {
    throw new Error("resume and forkTaskId are mutually exclusive");
  }
  if (resume && !providedTaskId) {
    throw new Error("taskId is required when resuming");
  }
  if (!Number.isInteger(rollback) || rollback < 0) {
    throw new Error("rollback must be a non-negative integer");
  }
  if (rollback > 0 && !resume && !forkTaskId) {
    throw new Error("rollback requires resume or forkTaskId");
  }

  // Default filesystem synchronization ON unless the caller explicitly opts out
  // (syncFs: false). This ensures spawned subagents always appear in
  // `knowhow agents list` and can be attached/tailed. A messageId always syncs remotely too (the task is created on that message);
  // fs sync stays on so the agent is listed/attachable locally.
  const useSyncFs = syncFs !== false;

  // Use provided taskId if given, otherwise generate one from the prompt
  const taskId = providedTaskId ?? generateTaskId(prompt);
  const agentTaskDir = path.join(AGENTS_DIR, taskId);

  // Determine the parent taskId: explicit param wins, otherwise fall back to
  // the spawning agent's taskId carried in the per-call context (`_ctx`).
  const parentTaskId =
    explicitParentTaskId ?? _ctx?.taskId ?? (_ctx?.caller as any)?.currentTaskId;

  // Build args array (no shell escaping needed - args are passed directly)
  const isHistoryRun = !!resume || !!forkTaskId;
  const args: string[] = resume
    ? ["agents", "resume", providedTaskId!]
    : forkTaskId
      ? ["agents", "fork", forkTaskId]
      : ["agent"];

  if (forkTaskId) args.push("--task-id", taskId);

  // `agents resume` does not read the prompt from stdin; it only honors
  // --input (otherwise it sends "Please continue from where you left off.").
  if (resume) args.push("--input", prompt);

  if (messageId) {
    args.push("--message-id", messageId);
  }
  if (useSyncFs) {
    args.push("--sync-fs");
  }
  // When syncRemote is requested, pass it through so the spawned agent pushes
  // its work to the remote task identified by --task-id rather than staying
  // local-only. With syncRemote: true in the config, children of a parent that
  // is synced to a remote task are synced automatically (unless syncRemote:false).
  let effectiveSyncRemote = syncRemote;
  if (effectiveSyncRemote === undefined && !messageId && !isHistoryRun) {
    const { shouldInheritRemoteSync, readConfigSyncRemote } = await import(
      "../../services/RemoteTaskLink"
    );
    if (
      shouldInheritRemoteSync({
        parentTaskId,
        configSyncRemote: readConfigSyncRemote(),
      })
    ) {
      effectiveSyncRemote = true;
    }
  }
  if (effectiveSyncRemote && !isHistoryRun) {
    args.push("--sync-remote");
  } else if (effectiveSyncRemote === false && !isHistoryRun) {
    args.push("--no-sync-remote");
  }

  if (!isHistoryRun && (useSyncFs || providedTaskId)) {
    // Pass --task-id whenever we have a known taskId (syncFs or explicit taskId)
    args.push("--task-id", taskId);
  }

  if (provider) {
    args.push("--provider", provider);
  }

  if (model) {
    args.push("--model", model);
  }

  if (runtime) {
    args.push("--runtime", runtime);
  }

  // An external runtime is the agent: never pass a (default) agent name with it.
  if (agentName && !isExternalRuntime(runtime)) {
    args.push("--agent-name", agentName);
  }

  if (maxTimeLimit !== undefined && !isHistoryRun) {
    args.push("--max-time-limit", String(maxTimeLimit));
  }

  if (maxSpendLimit !== undefined && !isHistoryRun) {
    args.push("--max-spend-limit", String(maxSpendLimit));
  }
  if (parentTaskId && !isHistoryRun) {
    // Tell the child who spawned it so it can report back to the parent.
    args.push("--parent-task-id", parentTaskId);
  }
  if (params.plugins && params.plugins.length > 0 && !isHistoryRun) {
    args.push("--plugins", params.plugins.join(","));
  }
  if (rollback > 0) {
    args.push("--rollback", String(rollback));
  }

  const timeoutMs = maxTimeLimit ? maxTimeLimit * 60 * 1000 : 60 * 60 * 1000;

  // Set up log file for background process output
  fs.mkdirSync(PROCESSES_DIR, { recursive: true });
  const logBaseName = `knowhow_${Math.floor(Date.now() / 1000)}`;
  const logPath = path.join(PROCESSES_DIR, `${logBaseName}.txt`);
  const fd = fs.openSync(logPath, "w");

  const header =
    `CMD: knowhow ${args.join(" ")}\n` +
    `START: ${new Date().toISOString()}\n` +
    `---\n`;
  fs.writeSync(fd, header);

  // Spawn with prompt piped via stdin - no shell escaping issues
  const knowhowCmd = getKnowhowSpawn(args);
  const child = spawn(knowhowCmd.command, knowhowCmd.args, {
    ...knowhowCmd.options,
    stdio: ["pipe", fd, fd],
    detached: true,
    windowsHide: true,
  });

  const pid = child.pid!;
  fs.writeSync(fd, `PID: ${pid}\n`);

  // Write prompt to stdin and close it so the process reads it
  // Append the subagent orchestration capabilities note (unless resuming — a
  // resumed task already has its full context and we don't want to re-inject).
  const promptWithCaps = resume
    ? prompt
    : prompt + subagentCapabilitiesNote();
  child.stdin!.write(promptWithCaps, "utf8");
  child.stdin!.end();

  return new Promise<StartAgentTaskResult>((resolve) => {
    let settled = false;
    let exited = false;
    const done = (result: StartAgentTaskResult) => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch {}
      resolve(result);
    };

    child.once("error", (e) => {
      done({
        success: false, status: "failed", taskId, pid, syncFs: useSyncFs,
        syncReady: false, agentDir: useSyncFs ? agentTaskDir : undefined,
        logPath, parentTaskId, error: String(e),
        ...(runtime ? { runtime } : {}),
      });
    });

    child.once("exit", (code) => {
      exited = true;
      done({
        success: code === 0, status: code === 0 ? "completed" : "failed",
        taskId, pid, syncFs: useSyncFs,
        syncReady: useSyncFs && fs.existsSync(path.join(agentTaskDir, "metadata.json")),
        agentDir: useSyncFs ? agentTaskDir : undefined, logPath, parentTaskId,
        exitCode: code, ...(code === 0 ? {} : { error: `Agent exited with code ${code}` }),
        ...(runtime ? { runtime } : {}),
      });
    });

    if (!waitForCompletion) {
      // A spawn is not the same as an initialized fs-sync agent. Poll briefly
      // so callers can distinguish those states without parsing log prose.
      const deadline = Date.now() + (useSyncFs ? 5000 : 100);
      const acknowledge = () => {
        if (settled || exited) return;
        const syncReady = useSyncFs && fs.existsSync(path.join(agentTaskDir, "metadata.json"));
        if (!useSyncFs || syncReady || Date.now() >= deadline) {
          try { child.unref(); } catch {}
          done({
            success: true, status: "started", taskId, pid, syncFs: useSyncFs,
            syncReady, agentDir: useSyncFs ? agentTaskDir : undefined,
            logPath, parentTaskId,
            ...(runtime ? { runtime } : {}),
          });
          return;
        }
        setTimeout(acknowledge, 100);
      };
      setTimeout(acknowledge, 50);
    }
  });
}

export const startAgentTaskDefinition: Tool = {
  type: "function",
  function: {
    name: "startAgentTask",
    description:
      "Create a new chat task in Knowhow based on a message ID and prompt. This allows worker agents to start tasks and update knowhow's backend with all CLI agent options. " +
      "When syncFs is true, the agent creates a directory at .knowhow/processes/agents/{taskId}/ with status.txt, input.txt, and metadata.json. " +
      "You can send follow-up messages to the running agent by writing content to .knowhow/processes/agents/{taskId}/input.txt. " +
      "The return value includes the taskId and agent directory path when syncFs is used. " +
      "Pass `worker` to run the agent on another connected machine (see listWorkers); the result then has remote:true and a remote taskId (UUID) — use waitForAgentCompleted / sendAgentMessage with it. Your parentTaskId is forwarded (your task is auto-synced to the backend first), so the remote child can replyToParent and the message arrives in your input.",
    parameters: {
      type: "object",
      usesContext: true,
      properties: {
        messageId: {
          type: "string",
          description:
            "The ID of the message in Knowhow to associate with this task (optional). The agent's task is created on that message " +
            "(remote sync + working set) and fs sync stays on. Pass parentTaskId (your own remote task UUID) with it so the task is linked as your child.",
        },
        syncFs: {
          type: "boolean",
          description:
            "Filesystem-based synchronization for the task. Defaults to true (also with messageId), " +
            "so the spawned agent always appears in `knowhow agents list` and can be attached/tailed. Pass false to opt out.",
        },
        syncRemote: {
          type: "boolean",
          description:
            "Push this agent's work to a remote Knowhow task identified by taskId (in addition to fs sync). " +
            "Use this to sync a spawned subagent's progress to an already-created remote task. " +
            "If messageId is given instead, a fresh remote task is created from that message. " +
            "When omitted and the config has syncRemote: true, the child is synced automatically if its parent is synced " +
            "to a remote task. Pass false to opt out.",
        },
        worker: {
          type: "string",
          description:
            "Run this agent on a remote connected worker (id, id-prefix, hostname, or `host:folder`) instead of locally. The agent runs on that machine with its own tools/cwd and syncs to the backend; returns a remote taskId (UUID). Use waitForAgentCompleted / sendAgentMessage with that taskId. See listWorkers.",
        },
        prompt: {
          type: "string",
          description: "The prompt or description for the task to be created",
        },
        provider: {
          type: "string",
          description:
            "AI provider (openai, anthropic, google, xai). Default: openai",
        },
        model: {
          type: "string",
          description: "Specific model for the provider",
        },
        agentName: {
          type: "string",
          description: "Which agent to use. Default: Patcher",
        },
        runtime: {
          type: "string",
          enum: [...RUNTIME_IDS],
          description:
            "Explicit CLI runtime for this task: 'knowhow' (built-in agent loop), 'claude-code' (Claude Code CLI) or 'codex' (needs the @tyvm/knowhow-module-acp module). " +
            "An external runtime IS the agent: do not combine it with agentName, provider or maxSpendLimit (use maxTimeLimit). Not allowed with resume/forkTaskId " +
            "(the saved task's runtime is reused). With `worker`, the worker must support runtime selection. Fails closed (never falls back to another agent) " +
            "if the runtime is unavailable, not logged in, or unsupported. Omit for the default behaviour.",
        },
        maxTimeLimit: {
          type: "number",
          description: "Time limit for agent execution in minutes. Default: 30",
        },
        maxSpendLimit: {
          type: "number",
          description: "Cost limit for agent execution in dollars. Default: 10",
        },
        taskId: {
          type: "string",
          description:
            "Pre-generated task ID to use for this agent run. When provided with syncFs, the agent directory will use this ID for a predictable path. Required when using resume.",
        },
        resume: {
          type: "boolean",
          description:
            "Resume a previously started task from where it left off. Must be used together with taskId which identifies the task to resume.",
        },
        forkTaskId: {
          type: "string",
          description:
            "Fork this existing task into a new task. The source remains unchanged; taskId optionally selects the new task ID.",
        },
        rollback: {
          type: "number",
          description:
            "Discard this many newest agent interactions before resuming or forking. Must be a non-negative integer.",
        },
        parentTaskId: {
          type: "string",
          description:
            "The taskId of the parent that should be notified by this child (e.g. via replyToParent). " +
            "If omitted, it is auto-populated from the spawning agent's own taskId. A remote task UUID works too: with messageId " +
            "the new remote task is recorded as its child, and replyToParent / sendAgentMessage reach it through the backend.",
        },
        plugins: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of context plugin names to run on the sub-agent's initial prompt (e.g. ['embeddings', 'git']). " +
            "Omitted by default so sub-agents start with a clean prompt without plugin bloat.",
        },
      },
      required: ["prompt"],
    },
  },
};
