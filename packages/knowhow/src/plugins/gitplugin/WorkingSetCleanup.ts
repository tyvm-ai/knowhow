import * as fs from "fs";
import { readLocalRemoteTaskId } from "../../services/RemoteTaskLink";
import { workingSetStatePath, readWorkingSetState } from "../../services/WorkingSetSync";
import { TimelineFinding } from "./Audit";

/**
 * Follow-up for a timeline scan (CLI-6): working sets are pushed to the backend
 * automatically, so a secret found in the timeline may also be stored remotely.
 * This plans and applies deletion of those pushed working sets.
 */

/** Per-task answer of the purge endpoints (single and bulk). Old servers only send taskId/deletedSnapshots. */
export interface WorkingSetPurgeCounts {
  taskId?: string;
  status?: "purged" | "notFound" | "error";
  deletedSnapshots?: number;
  objectsDeleted?: number;
  versionsDeleted?: number;
  retainedTombstones?: number;
  failures?: number;
  error?: string;
}

/**
 * Backend calls used: KnowhowSimpleClient.purgeTaskWorkingSets (bulk, preferred) and
 * deleteTaskWorkingSet (single; sends purge=immediate, the fallback on older servers).
 */
export interface WorkingSetApi {
  deleteTaskWorkingSet(taskId: string): Promise<WorkingSetPurgeCounts | unknown>;
  purgeTaskWorkingSets?(req: {
    taskIds: string[];
    reason: string;
  }): Promise<{ results: WorkingSetPurgeCounts[]; truncated?: boolean }>;
}

export const PURGE_REASON = "secret-exposure";
/** Server limit for taskIds per bulk call. */
export const PURGE_CHUNK = 100;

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
  /** Stored object versions removed (immediate purge only). */
  versionsDeleted?: number;
  /** The server could not purge immediately: the 60 minute grace window applies. */
  graceWindow?: boolean;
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

const httpStatus = (e: any): number | undefined => e?.response?.status ?? e?.status;
const errMsg = (e: any) => String(e?.response?.data?.message || e?.message || e).slice(0, 200);

function forgetLocalState(t: WorkingSetTarget, baseDir: string) {
  // forget the local push state: the next sync is a fresh push, not a delta on deleted objects
  try {
    fs.rmSync(workingSetStatePath(t.localTaskId, baseDir), { force: true });
  } catch {
    /* ignore */
  }
}

/** Map one purge answer to an outcome. An answer without `status` came from a server that has no purge. */
function outcomeFor(t: WorkingSetTarget, r: WorkingSetPurgeCounts | undefined, baseDir: string): WorkingSetCleanupOutcome {
  if (r?.status === "error") {
    return { ...t, status: "error", error: r.error || "some stored objects could not be deleted; re-run to retry" };
  }
  forgetLocalState(t, baseDir);
  return {
    ...t,
    status: "deleted",
    deletedSnapshots: r?.status === "notFound" ? 0 : r?.deletedSnapshots,
    versionsDeleted: r?.versionsDeleted,
    graceWindow: r !== undefined && r !== null && r.status === undefined ? true : undefined,
  };
}

async function deleteOne(t: WorkingSetTarget, api: WorkingSetApi, baseDir: string): Promise<WorkingSetCleanupOutcome> {
  try {
    const r = (await api.deleteTaskWorkingSet(t.remoteTaskId!)) as WorkingSetPurgeCounts | undefined;
    return outcomeFor(t, r, baseDir);
  } catch (e: any) {
    // 404: nothing stored for this task: that is the end state we want
    if (httpStatus(e) === 404) return outcomeFor(t, { status: "notFound" }, baseDir);
    return { ...t, status: "error", error: errMsg(e) };
  }
}

export async function applyWorkingSetCleanup(
  targets: WorkingSetTarget[],
  api: WorkingSetApi | undefined,
  baseDir: string,
  opts: { apply: boolean }
): Promise<WorkingSetCleanupOutcome[]> {
  const out = new Map<WorkingSetTarget, WorkingSetCleanupOutcome>();
  const pending: WorkingSetTarget[] = [];
  for (const t of targets) {
    if (!t.remoteTaskId) out.set(t, { ...t, status: "skipped-not-synced" });
    else if (!opts.apply || !api) out.set(t, { ...t, status: "dry-run" });
    else pending.push(t);
  }

  let useBulk = !!api?.purgeTaskWorkingSets;
  for (let i = 0; i < pending.length; i += PURGE_CHUNK) {
    const chunk = pending.slice(i, i + PURGE_CHUNK);
    if (useBulk) {
      try {
        const res = await api!.purgeTaskWorkingSets!({
          taskIds: chunk.map((t) => t.remoteTaskId!),
          reason: PURGE_REASON,
        });
        const byId = new Map((res?.results ?? []).map((r) => [r.taskId, r]));
        for (const t of chunk) {
          const r = byId.get(t.remoteTaskId!);
          // not in the answer: do not claim success
          out.set(t, r ? outcomeFor(t, r, baseDir) : { ...t, status: "error", error: "missing from the purge response" });
        }
        continue;
      } catch (e: any) {
        const code = httpStatus(e);
        if (code === 400 || code === 404 || code === 405) {
          // older server without the bulk route: use the single delete from here on (never fail the audit)
          useBulk = false;
        } else {
          for (const t of chunk) out.set(t, { ...t, status: "error", error: errMsg(e) });
          continue;
        }
      }
    }
    for (const t of chunk) out.set(t, await deleteOne(t, api!, baseDir));
  }
  return targets.map((t) => out.get(t)!);
}
