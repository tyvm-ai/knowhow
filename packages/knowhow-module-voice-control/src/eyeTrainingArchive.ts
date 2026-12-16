import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import type { EyeCameraInfo, EyeMonitorRect, EyeSample } from "./eyeTracking";

/**
 * Permanent, append-only training archive.
 *
 * calibration.json is the *working set* (what the current model is fitted from) and can be reset, forgotten per
 * monitor, or replaced when the camera setup changes. The archive is never pruned by any of those operations:
 * every saved training dot is mirrored here, one file per (monitor, training run), with metadata about the
 * camera setup, display geometry, timestamps and quality. Saving is idempotent (a dot is keyed by its group id
 * `g`), so periodic autosaves of a growing run just extend the same file.
 *
 *   <cacheDir>/training-archive/<id>.json       { meta, samples }
 *   <cacheDir>/training-archive/<id>.meta.json  meta only (cheap to list)
 *   <cacheDir>/training-archive/removed/        sessions removed from the UI (kept, not deleted)
 */
export interface ArchiveMeta {
  id: string;
  run: string;
  monitorKey: string;
  monitor: EyeMonitorRect;
  label?: string;
  displayIdentity?: [number, number, number];
  cameras?: EyeCameraInfo[];
  cameraSignature: string;
  featureVersion: number;
  createdAt: number;
  updatedAt: number;
  dots: number;
  rows: number;
  /** Quality summary posted by the page (rejection counts, dispersion, head spread, camera stats...). */
  quality?: Record<string, unknown>;
  session?: Record<string, unknown>;
}

export interface ArchiveSession { meta: ArchiveMeta; samples: EyeSample[] }

const safe = (s: string) => s.replace(/[^a-zA-Z0-9_.-]+/g, "_");
export const archiveDir = (cacheDir: string) => join(cacheDir, "training-archive");

/** Group id format is `<monitorKey>#<run>:<n>`; legacy groups without a run map to "legacy". */
export function runOfGroup(g: string | undefined): string {
  const m = /#([^:]+):/.exec(g || "");
  return m ? m[1] : "legacy";
}

const sigOf = (cameras?: EyeCameraInfo[]) => (cameras || []).map((c) => c.label || "").join(" | ");

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export interface ArchiveInput {
  monitorKey: string;
  monitor: EyeMonitorRect;
  label?: string;
  displayIdentity?: [number, number, number];
  cameras?: EyeCameraInfo[];
  samples: EyeSample[];
  session?: Record<string, unknown>;
  featureVersion?: number;
  now?: number;
}

/** Mirror samples into the archive (grouped per run). Returns metas of the touched sessions. */
export function archiveSamples(cacheDir: string, input: ArchiveInput): ArchiveMeta[] {
  const dir = archiveDir(cacheDir);
  mkdirSync(dir, { recursive: true });
  const now = input.now ?? Date.now();
  const byRun = new Map<string, EyeSample[]>();
  for (const s of input.samples) {
    const run = runOfGroup(s.g);
    (byRun.get(run) || byRun.set(run, []).get(run)!).push(s);
  }
  const out: ArchiveMeta[] = [];
  for (const [run, samples] of byRun) {
    const id = `${safe(input.monitorKey)}__${safe(run)}`;
    const file = join(dir, `${id}.json`);
    let prev: ArchiveSession | undefined;
    try { if (existsSync(file)) prev = JSON.parse(readFileSync(file, "utf8")); } catch { prev = undefined; }
    // Replace groups present in this save, keep groups only the archive has (e.g. dropped from the working set).
    const groups = new Map<string, EyeSample[]>();
    for (const s of prev?.samples || []) (groups.get(s.g || "") || groups.set(s.g || "", []).get(s.g || "")!).push(s);
    const fresh = new Set(samples.map((s) => s.g || ""));
    for (const g of fresh) groups.delete(g);
    for (const s of samples) (groups.get(s.g || "") || groups.set(s.g || "", []).get(s.g || "")!).push(s);
    const merged = [...groups.values()].flat();
    const meta: ArchiveMeta = {
      id, run, monitorKey: input.monitorKey, monitor: input.monitor, label: input.label ?? prev?.meta.label,
      displayIdentity: input.displayIdentity ?? prev?.meta.displayIdentity,
      cameras: input.cameras ?? prev?.meta.cameras, cameraSignature: sigOf(input.cameras ?? prev?.meta.cameras),
      featureVersion: input.featureVersion ?? 4, createdAt: prev?.meta.createdAt ?? now, updatedAt: now,
      dots: groups.size, rows: merged.length,
      quality: (input.session?.quality as Record<string, unknown> | undefined) ?? prev?.meta.quality,
      session: input.session ?? prev?.meta.session,
    };
    writeAtomic(file, JSON.stringify({ meta, samples: merged }));
    writeAtomic(join(dir, `${id}.meta.json`), JSON.stringify(meta));
    out.push(meta);
  }
  return out;
}

export function listArchive(cacheDir: string): ArchiveMeta[] {
  const dir = archiveDir(cacheDir);
  if (!existsSync(dir)) return [];
  const metas: ArchiveMeta[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".meta.json")) continue;
    try { metas.push(JSON.parse(readFileSync(join(dir, name), "utf8"))); } catch { /* skip corrupt */ }
  }
  return metas.sort((a, b) => a.createdAt - b.createdAt);
}

export function readArchiveSession(cacheDir: string, id: string): ArchiveSession | undefined {
  if (safe(id) !== id) return undefined;
  const file = join(archiveDir(cacheDir), `${id}.json`);
  try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined; } catch { return undefined; }
}

/** Move a session out of the active archive (kept under removed/, never deleted). */
export function removeArchiveSession(cacheDir: string, id: string): boolean {
  if (safe(id) !== id) return false;
  const dir = archiveDir(cacheDir), removed = join(dir, "removed");
  if (!existsSync(join(dir, `${id}.json`))) return false;
  mkdirSync(removed, { recursive: true });
  const stamp = Date.now();
  renameSync(join(dir, `${id}.json`), join(removed, `${stamp}-${id}.json`));
  if (existsSync(join(dir, `${id}.meta.json`))) renameSync(join(dir, `${id}.meta.json`), join(removed, `${stamp}-${id}.meta.json`));
  return true;
}

/**
 * Archived samples that can seed training of `monitorKey` under the same camera setup and are not yet in `have`
 * (a set of group ids already in the working set).
 */
export function restorableSamples(cacheDir: string, monitorKey: string, cameras: EyeCameraInfo[] | undefined, have: Set<string>, ids?: string[]): { samples: EyeSample[]; sessions: string[] } {
  const sig = sigOf(cameras);
  const samples: EyeSample[] = [];
  const sessions: string[] = [];
  for (const meta of listArchive(cacheDir)) {
    if (meta.monitorKey !== monitorKey || meta.cameraSignature !== sig || (ids && !ids.includes(meta.id))) continue;
    const session = readArchiveSession(cacheDir, meta.id);
    if (!session) continue;
    const add = session.samples.filter((s) => !have.has(s.g || ""));
    if (add.length) { samples.push(...add); sessions.push(meta.id); }
  }
  return { samples, sessions };
}

/** Totals per monitor key and camera setup, for the UI. */
export function summarizeArchive(metas: ArchiveMeta[]) {
  const groups = new Map<string, { monitorKey: string; cameraSignature: string; sessions: number; dots: number; rows: number; first: number; last: number }>();
  for (const m of metas) {
    const k = `${m.monitorKey}||${m.cameraSignature}`;
    const g = groups.get(k) || { monitorKey: m.monitorKey, cameraSignature: m.cameraSignature, sessions: 0, dots: 0, rows: 0, first: m.createdAt, last: m.updatedAt };
    g.sessions++; g.dots += m.dots; g.rows += m.rows; g.first = Math.min(g.first, m.createdAt); g.last = Math.max(g.last, m.updatedAt);
    groups.set(k, g);
  }
  return [...groups.values()];
}
