import * as fs from "fs";
import { readLocalRemoteTaskId } from "../../services/RemoteTaskLink";
import { workingSetStatePath, readWorkingSetState } from "../../services/WorkingSetSync";
import { TimelineFinding } from "./Audit";

/**
 * Follow-up for a timeline scan (CLI-6): working sets are pushed to the backend
 * automatically, so a secret found in the timeline may also be stored remotely.
 * This plans and applies deletion of those pushed working sets.
 */

/** The only backend call used (KnowhowSimpleClient.deleteTaskWorkingSet). */
export interface WorkingSetApi {
  deleteTaskWorkingSet(taskId: string): Promise<{ taskId?: string; deletedSnapshots?: number } | unknown>;
}

export interface WorkingSetTarget {
  /** local agent/task id from the commit trailer */
  localTaskId: string;
  /** remote task uuid, when the task was synced */
  remoteTaskId?: string;
  /** a working-set push was recorded locally (working-set-sync.json) */
  pushedLocally: boolean;
  /** some finding for this agent is still in the files on disk, so a new push would re-expose it */
  stillInFiles: boolean;
  paths: string[];
}

export interface WorkingSetCleanupOutcome extends WorkingSetTarget {
  status: "deleted" | "dry-run" | "skipped-not-synced" | "error";
  deletedSnapshots?: number;
  error?: string;
}

const NOT_A_TASK = new Set(["user", "system", "unknown"]);

/** Safe path segment: a trailer is attacker-influenced text and becomes a directory name. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function planWorkingSetCleanup(findings: TimelineFinding[], baseDir: string): WorkingSetTarget[] {
  const by = new Map<string, TimelineFinding[]>();
  for (const f of findings) {
    if (NOT_A_TASK.has(f.agent) || !SAFE_ID.test(f.agent)) continue;
    by.set(f.agent, [...(by.get(f.agent) || []), f]);
  }
  return [...by].map(([localTaskId, fs_]) => {
    const state = readWorkingSetState(localTaskId, baseDir);
    return {
      localTaskId,
      remoteTaskId: readLocalRemoteTaskId(localTaskId, baseDir),
      pushedLocally: !!(state.snapshotId || state.bundleId || state.pushedAt),
      stillInFiles: fs_.some((f) => f.inTip),
      paths: [...new Set(fs_.map((f) => f.path))].sort(),
    };
  });
}

export async function applyWorkingSetCleanup(
  targets: WorkingSetTarget[],
  api: WorkingSetApi | undefined,
  baseDir: string,
  opts: { apply: boolean }
): Promise<WorkingSetCleanupOutcome[]> {
  const out: WorkingSetCleanupOutcome[] = [];
  for (const t of targets) {
    if (!t.remoteTaskId) {
      out.push({ ...t, status: "skipped-not-synced" });
      continue;
    }
    if (!opts.apply || !api) {
      out.push({ ...t, status: "dry-run" });
      continue;
    }
    try {
      const r = (await api.deleteTaskWorkingSet(t.remoteTaskId)) as { deletedSnapshots?: number } | undefined;
      // forget the local push state: the next sync is a fresh push, not a delta on deleted objects
      try {
        fs.rmSync(workingSetStatePath(t.localTaskId, baseDir), { force: true });
      } catch {
        /* ignore */
      }
      out.push({ ...t, status: "deleted", deletedSnapshots: r?.deletedSnapshots });
    } catch (e: any) {
      const status = e?.response?.status ?? e?.status;
      // 404: nothing stored for this task: that is the end state we want
      if (status === 404) {
        out.push({ ...t, status: "deleted", deletedSnapshots: 0 });
      } else {
        out.push({ ...t, status: "error", error: String(e?.response?.data?.message || e?.message || e).slice(0, 200) });
      }
    }
  }
  return out;
}
