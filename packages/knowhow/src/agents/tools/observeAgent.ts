import { Tool } from "../../clients/types";
import { ToolCallContext } from "../../services/Tools";
import { ObservationSource } from "../base/base";
import { agentTasks } from "../../services/AgentTaskService";

/** Compact, comparable view of an observed agent. */
export interface ObservedAgentState {
  taskId: string;
  status: string;
  terminal: boolean;
  attention: boolean;
  location?: string;
  costUsd?: number;
  finalAnswer?: string;
  error?: string;
  /** True when the task directory/record could not be found (after the startup grace). */
  notFound?: boolean;
}

export interface ObserveAgentParams {
  /** The agent task to watch (local live/disk task id, or remote UUID / `remote:<uuid>`). */
  taskId: string;
  /** Poll interval in ms (min 250). Default 2000. */
  intervalMs?: number;
  /** Max updates delivered before auto-stopping. Default 20. */
  maxUpdates?: number;
  /** Max observation duration in ms. Default 30 min. */
  maxDurationMs?: number;
  /** Also deliver intermediate status changes (running -> waiting ...). Default true; false = completion only. */
  includeStatusUpdates?: boolean;
  /** Optional: also send each delivered update to this agent task (as a `[from:..]` message). */
  notifyTaskId?: string;
  /** Send one subscription notice, not a copy of every update. */
  notifyTarget?: boolean;
  /** Wait this long for a just-spawned task to appear before reporting not found. Default 20000. */
  startupGraceMs?: number;
  /** Optional label. */
  label?: string;
  _ctx?: ToolCallContext;
}

/** Active observers keyed by `${callerKey}|${taskId}` so repeat calls are deduped. */
const active = new Map<string, { id: string; caller: any }>();

/** Test helper. */
export function _activeObserverCount(): number {
  return active.size;
}

function trimId(id: string): string {
  return String(id).replace(/^remote:/i, "");
}

/**
 * Read one status snapshot without blocking via the AgentTaskService
 * (live memory first, then disk, then remote).
 */
export async function readAgentState(
  taskId: string
): Promise<ObservedAgentState> {
  const s = await agentTasks.getStatusAsync(taskId);
  return {
    taskId,
    status: s.status,
    terminal: s.terminal,
    attention: s.attention,
    location: s.location,
    costUsd: s.costUsd,
    finalAnswer: s.finalAnswer,
    error: s.error,
    notFound: s.status === "unknown" && s.location === "unknown",
  };
}

/** Stable key: changes only when something worth telling the caller changed. */
export function stateKey(s: ObservedAgentState, includeStatus: boolean): string {
  if (s.terminal) {
    return JSON.stringify([
      "terminal",
      s.status,
      s.finalAnswer ?? null,
      s.error ?? null,
    ]);
  }
  return includeStatus ? JSON.stringify(["status", s.status]) : "";
}

function describe(s: ObservedAgentState): string {
  const out: Record<string, any> = {
    taskId: s.taskId,
    status: s.status,
    terminal: s.terminal,
  };
  if (s.attention) out.attention = true;
  if (s.location) out.location = s.location;
  if (s.terminal) {
    out.costUsd = s.costUsd;
    if (s.finalAnswer !== undefined) out.finalAnswer = s.finalAnswer;
    if (s.error) out.error = s.error;
  }
  if (s.notFound) out.notFound = true;
  return JSON.stringify(out);
}

function callerKey(caller: any): string {
  return String(caller?.currentTaskId ?? caller?.name ?? "caller");
}

/**
 * Start a NON-BLOCKING observation of another agent. Status changes and the
 * completion are delivered to the caller as `[observe:<id>]` messages (deduped:
 * only a changed status / the terminal result, never repeats). The observer
 * cleans itself up on completion, maxUpdates, maxDurationMs, stopObserving or
 * when the calling agent finishes. Calling it again for the same target returns
 * the existing observation id instead of stacking duplicates.
 */
export async function observeAgent(params: ObserveAgentParams): Promise<string> {
  const {
    taskId,
    intervalMs = 2000,
    maxUpdates = 20,
    maxDurationMs = 30 * 60 * 1000,
    includeStatusUpdates = true,
    notifyTaskId,
    startupGraceMs = 20000,
    label,
    _ctx,
  } = params;

  if (!taskId) return "observeAgent: taskId is required.";
  const caller = _ctx?.caller;
  if (!caller || typeof caller.observe !== "function") {
    return "observeAgent: no calling agent available on _ctx to receive updates.";
  }

  const key = `${callerKey(caller)}|${trimId(taskId)}`;
  const existing = active.get(key);
  if (existing && existing.caller === caller) {
    return `Already observing ${taskId} (id: ${existing.id}); no duplicate observer started.`;
  }

  const interval = Math.max(250, intervalMs);
  const fromId = _ctx?.taskId ?? caller?.currentTaskId ?? "unknown";
  const holder: { id?: string } = {};
  const entry: { id: string; caller: any } = { id: "", caller };

  const source: ObservationSource = {
    label: label || `agent ${taskId}`,
    start(emit) {
      let stopped = false;
      let busy = false;
      let lastKey: string | undefined;
      const startedAt = Date.now();
      let unsubscribe: (() => void) | undefined;
      let timer: ReturnType<typeof setInterval> | undefined;

      const cleanup = () => {
        stopped = true;
        if (timer) clearInterval(timer);
        try {
          unsubscribe?.();
        } catch {
          /* ignore */
        }
        if (active.get(key) === entry) active.delete(key);
      };

      const check = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
          const s = await readAgentState(taskId);
          if (stopped) return;
          if (s.notFound && Date.now() - startedAt < startupGraceMs) return;
          if (s.notFound) {
            s.status = "not_found";
            s.terminal = true;
            s.error = `No agent task found for taskId: ${taskId}`;
          }
          const k = stateKey(s, includeStatusUpdates);
          if (!k || k === lastKey) return;
          lastKey = k;
          const text = describe(s);
          emit(text);
          if (notifyTaskId) {
            try {
              const { sendAgentMessage } = await import("./sendAgentMessage");
              await sendAgentMessage({
                taskId: notifyTaskId,
                message: `[observeAgent] ${text}`,
                from: fromId,
                _ctx,
              });
            } catch {
              /* best-effort notice */
            }
          }
          if (s.terminal) {
            cleanup();
            if (holder.id) caller.stopObserving?.(holder.id, "target finished");
          }
        } finally {
          busy = false;
        }
      };

      timer = setInterval(() => void check().catch(() => {}), interval);
      if (typeof (timer as any).unref === "function") (timer as any).unref();
      // Push path: live in-memory status changes arrive instantly.
      try {
        unsubscribe = agentTasks.subscribe(taskId, () => {
          void check().catch(() => {});
        });
      } catch {
        /* polling covers it */
      }
      void check().catch(() => {});
      return cleanup;
    },
  };

  const id = caller.observe(source, {
    onlyOnChange: true,
    maxUpdates,
    maxDurationMs,
  });
  holder.id = id;
  entry.id = id;
  active.set(key, entry);
  if (params.notifyTarget) {
    void agentTasks.sendMessage({
      taskId, from: fromId, _ctx,
      message: "I'm observing your task. No duplicate completion report needed; send blockers or new findings directly.",
    }).catch(() => undefined);
  }

  return (
    `Observing agent ${taskId} (id: ${id}). Non-blocking: status changes and completion are ` +
    `delivered to you as [observe:${id}] messages (deduped; stops itself when the agent finishes` +
    `, after ${maxUpdates} updates or ${Math.round(maxDurationMs / 1000)}s). ` +
    `Call stopObserving with this id to cancel early.` +
    (notifyTaskId ? ` Updates are also sent to ${notifyTaskId}.` : "")
  );
}

export const observeAgentDefinition: Tool = {
  type: "function",
  function: {
    name: "observeAgent",
    description:
      "Non-blocking watch on another agent task (live in-process, on disk, or remote by UUID). Unlike " +
      "waitForAgentCompleted this returns immediately; status changes (e.g. running -> waiting) and the " +
      "completion result are delivered to you later as [observe:<id>] messages, deduped so unchanged " +
      "status never repeats. It auto-cleans on completion, maxUpdates, maxDurationMs or stopObserving, and " +
      "re-observing the same agent returns the existing observer. Optionally notifyTaskId also forwards " +
      "each update to another agent.",
    parameters: {
      type: "object",
      positional: false,
      usesContext: true,
      properties: {
        taskId: {
          type: "string",
          description: "Task id of the agent to observe (local task id, remote UUID or remote:<uuid>).",
        },
        intervalMs: {
          type: "number",
          description: "Poll interval in ms (min 250). Default 2000.",
        },
        maxUpdates: {
          type: "number",
          description: "Maximum updates before auto-stop. Default 20.",
        },
        maxDurationMs: {
          type: "number",
          description: "Maximum observation duration in ms. Default 1800000 (30 min).",
        },
        includeStatusUpdates: {
          type: "boolean",
          description: "Deliver intermediate status changes too (default true). false = completion only.",
        },
        notifyTarget: {
          type: "boolean",
          description: "Tell the target once that you are observing it. Default false.",
        },
        notifyTaskId: {
          type: "string",
          description: "Optional agent task id that should also be notified of each update.",
        },
        startupGraceMs: {
          type: "number",
          description: "How long to tolerate a just-spawned task not existing yet. Default 20000.",
        },
        label: { type: "string", description: "Optional label." },
      },
      required: ["taskId"],
    },
  },
};
