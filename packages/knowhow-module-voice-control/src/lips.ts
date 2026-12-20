/**
 * Native mouth ("lips") activity from the existing MediaPipe face landmarks.
 *
 * The desktop worker computes two scale-free numbers per frame (mouthMetrics(), mirrored by mouth_metrics()
 * in python/eyeTrackingWorker.py) and posts only those numbers to the hub: never images or landmarks.
 * The tracker below turns the stream into a live status with a "recent activity" timestamp that the local
 * voice process can use to gate speech (e.g. only accept audio while the lips moved within the last 1.5 s).
 */

export interface LipsFrame {
  /** A face with mouth landmarks was visible in this frame. */
  present: boolean;
  /** Inner-lip gap / mouth width (0 closed, ~0.1 talking, >0.4 yawn). */
  open: number;
  /** Mouth corner distance / face width (smile or pucker changes this). */
  width: number;
}

export type LipsState = "idle" | "moving" | "open";

export interface LipsStatus {
  /** The lips feature is switched on in the hub. */
  enabled: boolean;
  /** Frames are arriving (a frame within staleMs). */
  running: boolean;
  /** A face was visible in the latest frame. */
  present: boolean;
  /** running && recentActivity: the one boolean to gate voice on. */
  active: boolean;
  state: LipsState;
  /** Epoch ms of the last mouth movement, or null if none since start. */
  lastActivityAt: number | null;
  msSinceActivity: number | null;
  /** Mouth movement within the last withinMs (default 1500) while frames are fresh. */
  recentActivity: boolean;
  withinMs: number;
  lastFrameAt: number | null;
  /** Epoch ms of mouth-movement samples from the last 30 s (oldest first, >= 100 ms apart, max 300), for matching delayed speech. */
  activityTimes: number[];
  open: number;
  width: number;
  /** Smoothed per-frame movement (diagnostic). */
  activity: number;
  threshold: number;
  frames: number;
}

export interface LipsTrackerOptions {
  enabled?: boolean;
  now?: () => number;
  /** Frames older than this mean the worker stopped (default 2000). */
  staleMs?: number;
  /** Default recent-activity window (default 1500). */
  withinMs?: number;
  /** Per-frame movement (|d open| + 0.5 |d width|) that counts as activity (default 0.015). */
  moveThreshold?: number;
  /** Open ratio at which a held-open mouth reports state "open" (default 0.12). */
  openThreshold?: number;
  onChange?: (status: LipsStatus) => void;
}

export const LIPS_STALE_MS = 2000;
export const LIPS_WITHIN_MS = 1500;
export const LIPS_MOVE_THRESHOLD = 0.015;
export const LIPS_OPEN_THRESHOLD = 0.12;
export const LIPS_HISTORY_MS = 30_000;
const LIPS_HISTORY_GAP_MS = 100;
const LIPS_HISTORY_MAX = 300;

type Point = { x: number; y: number };

/**
 * Mouth metrics from FaceLandmarker landmarks (468 mesh points; indices as in MediaPipe):
 * 13/14 inner upper/lower lip, 61/291 mouth corners, 234/454 face sides. Returns null without a full face.
 */
export function mouthMetrics(landmarks: Point[] | null | undefined): LipsFrame | null {
  if (!landmarks || landmarks.length < 455) return null;
  const dist = (a: number, b: number) => Math.hypot(landmarks[a].x - landmarks[b].x, landmarks[a].y - landmarks[b].y);
  const mouthWidth = dist(61, 291);
  const faceWidth = dist(234, 454);
  if (!(mouthWidth > 1e-4) || !(faceWidth > 1e-4)) return null;
  const out = { present: true, open: dist(13, 14) / mouthWidth, width: mouthWidth / faceWidth };
  return Number.isFinite(out.open) && Number.isFinite(out.width) ? out : null;
}

/** Validates an untrusted POST body into a frame (numbers only, bounded). */
export function parseLipsFrame(value: unknown): LipsFrame | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.present !== "boolean") return undefined;
  const open = v.present ? Number(v.open) : 0;
  const width = v.present ? Number(v.width) : 0;
  if (![open, width].every((n) => Number.isFinite(n) && n >= 0 && n <= 5)) return undefined;
  return { present: v.present, open, width };
}

export function createLipsTracker(options: LipsTrackerOptions = {}) {
  const now = options.now ?? Date.now;
  const enabled = options.enabled !== false;
  const staleMs = options.staleMs ?? LIPS_STALE_MS;
  const defaultWithin = options.withinMs ?? LIPS_WITHIN_MS;
  const moveThreshold = options.moveThreshold ?? LIPS_MOVE_THRESHOLD;
  const openThreshold = options.openThreshold ?? LIPS_OPEN_THRESHOLD;
  let prev: LipsFrame | undefined;
  let current: LipsFrame = { present: false, open: 0, width: 0 };
  let lastFrameAt: number | null = null;
  let lastActivityAt: number | null = null;
  let activity = 0;
  let frames = 0;
  let times: number[] = [];

  const status = (withinMs = defaultWithin): LipsStatus => {
    const t = now();
    const running = enabled && lastFrameAt !== null && t - lastFrameAt <= staleMs;
    const msSinceActivity = lastActivityAt === null ? null : Math.max(0, t - lastActivityAt);
    const recentActivity = running && msSinceActivity !== null && msSinceActivity <= withinMs;
    const present = running && current.present;
    while (times.length && t - times[0] > LIPS_HISTORY_MS) times.shift();
    const state: LipsState = recentActivity ? "moving" : present && current.open >= openThreshold ? "open" : "idle";
    return {
      enabled, running, present, active: recentActivity, state, lastActivityAt, msSinceActivity, recentActivity,
      withinMs, lastFrameAt, activityTimes: times.slice(), open: current.open, width: current.width, activity, threshold: moveThreshold, frames,
    };
  };

  /** Feed one frame; returns the new status. Activity is stamped with the hub clock, not the worker's. */
  const push = (frame: LipsFrame): LipsStatus => {
    if (!enabled) return status();
    const t = now();
    frames++;
    lastFrameAt = t;
    current = frame;
    if (frame.present && prev?.present) {
      const delta = Math.abs(frame.open - prev.open) + 0.5 * Math.abs(frame.width - prev.width);
      activity = activity * 0.5 + delta * 0.5;
      if (delta >= moveThreshold || activity >= moveThreshold) {
        lastActivityAt = t;
        if (!times.length || t - times[times.length - 1] >= LIPS_HISTORY_GAP_MS) {
          times.push(t);
          if (times.length > LIPS_HISTORY_MAX) times.shift();
        }
      }
    } else {
      activity = 0;
    }
    prev = frame;
    const s = status();
    options.onChange?.(s);
    return s;
  };

  return { push, status, enabled };
}

export type LipsTracker = ReturnType<typeof createLipsTracker>;
