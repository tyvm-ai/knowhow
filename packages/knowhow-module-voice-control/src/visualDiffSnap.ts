import type { GazeSample } from "./eyeTracking";

export interface VisualDiffRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  changedPixels: number;
}

export interface VisualDiffResult {
  sequence: number;
  capturedAt: number;
  width: number;
  height: number;
  hasPrev: boolean;
  fullChange: boolean;
  totalChangedPixels: number;
  changedFraction: number;
  regions: VisualDiffRegion[];
}

export interface ScreenDiffCore {
  startScreenStream(options?: {
    displayId?: number;
    fps?: number;
    scale?: number;
    framesToKeep?: number;
  }): number;
  diffScreenStream(
    streamId: number,
    afterSequence?: number,
    options?: {
      roi?: { x: number; y: number; width: number; height: number };
      pixelThreshold?: number;
      tileSize?: number;
      minChangedPixels?: number;
      maxChangedFraction?: number;
      maxRegions?: number;
    }
  ): VisualDiffResult | null;
  stopScreenStream(streamId: number): void;
  getDisplays?(): Array<{ id: number; x: number; y: number; width: number; height: number; isPrimary: boolean }>;
}

export interface VisualDiffSnapSettings {
  enabled: boolean;
  radius: number;
  fps: number;
  scale: number;
  roiSize: number;
  regionTtlMs: number;
}

export interface TrackedDiffRegion extends VisualDiffRegion {
  seenAt: number;
  monitorKey: string;
}

export interface VisualDiffSnapperOptions {
  coreFactory?: () => ScreenDiffCore | null;
  initialSettings?: Partial<VisualDiffSnapSettings>;
}

export const VISUAL_DIFF_MIN_RADIUS = 30;
export const VISUAL_DIFF_MAX_RADIUS = 400;

function defaultCoreFactory(): ScreenDiffCore | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require("@tyvm/knowhow-computer-core");
    if (mod && typeof mod.ComputerCore === "function") {
      const core = new mod.ComputerCore();
      if (typeof core.diffScreenStream === "function") {
        return core as ScreenDiffCore;
      }
    }
  } catch {
    // Native addon not installed or unavailable on this platform.
  }
  return null;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export class VisualDiffSnapper {
  private coreFactory: () => ScreenDiffCore | null;
  private core: ScreenDiffCore | null = null;
  private coreLoadAttempted = false;
  private lastError: string | null = null;

  private settings: VisualDiffSnapSettings;
  private streams = new Map<string, { streamId: number; lastSequence: number; displayId?: number }>();
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private recentRegions: TrackedDiffRegion[] = [];
  private latestGaze: { x: number; y: number; monitor: GazeSample["monitor"]; monitorKey: string } | null = null;
  private pollCount = 0;
  private diffHitCount = 0;
  private exclusionRects: Array<{ x: number; y: number; width: number; height: number; expiresAt: number }> = [];

  constructor(options: VisualDiffSnapperOptions = {}) {
    this.coreFactory = options.coreFactory ?? defaultCoreFactory;
    const init = options.initialSettings ?? {};
    this.settings = {
      enabled: Boolean(init.enabled ?? false),
      radius: clamp(Math.round(init.radius ?? 160), VISUAL_DIFF_MIN_RADIUS, VISUAL_DIFF_MAX_RADIUS),
      fps: clamp(Math.round(init.fps ?? 30), 5, 60),
      scale: clamp(init.scale ?? 0.25, 0.1, 1.0),
      roiSize: clamp(Math.round(init.roiSize ?? 800), 200, 2400),
      regionTtlMs: clamp(Math.round(init.regionTtlMs ?? 1200), 200, 5000),
    };
    if (this.settings.enabled) {
      this.startPolling();
    }
  }

  private getCore(): ScreenDiffCore | null {
    if (!this.coreLoadAttempted) {
      this.coreLoadAttempted = true;
      try {
        this.core = this.coreFactory();
        if (!this.core) {
          this.lastError = "@tyvm/knowhow-computer-core diffScreenStream unavailable";
        }
      } catch (err: any) {
        this.core = null;
        this.lastError = err?.message ?? String(err);
      }
    }
    return this.core;
  }

  private monitorKey(m: GazeSample["monitor"]): string {
    return `${m.x},${m.y},${m.width}x${m.height}`;
  }

  private resolveDisplayId(m: GazeSample["monitor"]): number | undefined {
    const core = this.getCore();
    if (!core?.getDisplays) return undefined;
    try {
      const displays = core.getDisplays();
      const exact = displays.find(
        (d) => Math.abs(d.x - m.x) <= 2 && Math.abs(d.y - m.y) <= 2 && Math.abs(d.width - m.width) <= 2
      );
      return exact?.id;
    } catch {
      return undefined;
    }
  }

  private ensureStreamForMonitor(m: GazeSample["monitor"]): { streamId: number; lastSequence: number; displayId?: number } | null {
    const key = this.monitorKey(m);
    const existing = this.streams.get(key);
    if (existing) return existing;

    const core = this.getCore();
    if (!core) return null;

    try {
      const displayId = this.resolveDisplayId(m);
      const streamId = core.startScreenStream({
        displayId,
        fps: this.settings.fps,
        scale: this.settings.scale,
        framesToKeep: 4,
      });
      const entry = { streamId, lastSequence: 0, displayId };
      this.streams.set(key, entry);
      this.lastError = null;
      return entry;
    } catch (err: any) {
      this.lastError = err?.message ?? String(err);
      return null;
    }
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.scheduleNextPoll(0);
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.settings.enabled) return;
    const intervalMs = Math.max(16, Math.round(1000 / this.settings.fps));
    const wait = Math.max(delayMs, intervalMs);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      const started = Date.now();
      this.pollOnce(started);
      const took = Date.now() - started;
      if (this.settings.enabled) {
        this.scheduleNextPoll(Math.min(250, took * 2));
      }
    }, wait);
    if (typeof this.pollTimer.unref === "function") {
      this.pollTimer.unref();
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  /** Record a screen rect (e.g. the native gaze overlay box) whose visual diffs should be ignored. */
  public recordExclusionRect(rect: { x: number; y: number; width: number; height: number }, ttlMs = 500, now = Date.now()): void {
    this.exclusionRects = this.exclusionRects.filter((r) => r.expiresAt > now);
    this.exclusionRects.push({ ...rect, expiresAt: now + ttlMs });
    if (this.exclusionRects.length > 4) this.exclusionRects.shift();
  }

  private isExcluded(cx: number, cy: number, now: number): boolean {
    const margin = 12;
    for (const r of this.exclusionRects) {
      if (r.expiresAt <= now) continue;
      if (cx >= r.x - margin && cx <= r.x + r.width + margin && cy >= r.y - margin && cy <= r.y + r.height + margin) {
        return true;
      }
    }
    return false;
  }

  private stopAllStreams(): void {
    const core = this.core;
    if (core) {
      for (const entry of this.streams.values()) {
        try {
          core.stopScreenStream(entry.streamId);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
    this.streams.clear();
    this.recentRegions = [];
  }

  /** Poll the active stream for the monitor under the latest gaze and record localized diff regions. */
  public pollOnce(now = Date.now()): void {
    if (!this.settings.enabled) return;
    this.pruneRegions(now);
    const gaze = this.latestGaze;
    if (!gaze) return;

    const core = this.getCore();
    if (!core) return;

    const stream = this.ensureStreamForMonitor(gaze.monitor);
    if (!stream) return;

    this.pollCount++;
    const half = this.settings.roiSize / 2;
    const roi = {
      x: gaze.x - half,
      y: gaze.y - half,
      width: this.settings.roiSize,
      height: this.settings.roiSize,
    };

    try {
      const diff = core.diffScreenStream(stream.streamId, stream.lastSequence, {
        roi,
        pixelThreshold: 18,
        tileSize: 16,
        minChangedPixels: 2,
        maxChangedFraction: 0.25,
        maxRegions: 12,
      });
      if (!diff) return;
      stream.lastSequence = diff.sequence;
      if (!diff.hasPrev || diff.fullChange || diff.regions.length === 0) return;

      this.diffHitCount++;
      for (const r of diff.regions) {
        if (this.isExcluded(r.cx, r.cy, now)) continue;
        this.recordRegion(r, gaze.monitorKey, now);
      }
      this.lastError = null;
    } catch (err: any) {
      this.lastError = err?.message ?? String(err);
    }
  }

  private recordRegion(r: VisualDiffRegion, monitorKey: string, now: number): void {
    // Deduplicate with existing nearby region on the same monitor.
    const idx = this.recentRegions.findIndex(
      (prev) => prev.monitorKey === monitorKey && Math.hypot(prev.cx - r.cx, prev.cy - r.cy) < 24
    );
    const entry: TrackedDiffRegion = { ...r, seenAt: now, monitorKey };
    if (idx >= 0) {
      this.recentRegions[idx] = entry;
    } else {
      this.recentRegions.push(entry);
      if (this.recentRegions.length > 32) {
        this.recentRegions.shift();
      }
    }
  }

  private pruneRegions(now: number): void {
    const cutoff = now - this.settings.regionTtlMs;
    if (this.recentRegions.length > 0) {
      this.recentRegions = this.recentRegions.filter((r) => r.seenAt >= cutoff);
    }
  }

  /** Record latest gaze and snap to the nearest recent localized UI change if within radius. */
  public snap(sample: GazeSample, now = Date.now()): GazeSample {
    const mKey = this.monitorKey(sample.monitor);
    this.latestGaze = { x: sample.x, y: sample.y, monitor: sample.monitor, monitorKey: mKey };

    if (!this.settings.enabled) return sample;
    this.pruneRegions(now);

    let best: TrackedDiffRegion | null = null;
    let bestScore = Infinity;
    for (const r of this.recentRegions) {
      if (r.monitorKey !== mKey) continue;
      const dist = Math.hypot(sample.x - r.cx, sample.y - r.cy);
      if (dist > this.settings.radius) continue;
      // Slightly prefer fresher changes when distances are comparable.
      const agePenalty = ((now - r.seenAt) / this.settings.regionTtlMs) * 20;
      const score = dist + agePenalty;
      if (score < bestScore) {
        bestScore = score;
        best = r;
      }
    }

    if (!best) return sample;

    const m = sample.monitor;
    const x = clamp(best.cx, m.x, m.x + m.width - 1);
    const y = clamp(best.cy, m.y, m.y + m.height - 1);
    return {
      ...sample,
      rawX: sample.rawX ?? sample.x,
      rawY: sample.rawY ?? sample.y,
      x: Math.round(x),
      y: Math.round(y),
      normalized: { x: (x - m.x) / m.width, y: (y - m.y) / m.height },
      snapped: true,
      snappedElement: {
        role: "VisualDiff",
        title: `Visual change (${best.changedPixels}px)`,
        bounds: {
          x: Math.round(best.x),
          y: Math.round(best.y),
          width: Math.round(best.width),
          height: Math.round(best.height),
        },
      },
    };
  }

  public configure(patch: Partial<VisualDiffSnapSettings>): VisualDiffSnapSettings {
    const wasEnabled = this.settings.enabled;
    const prevFps = this.settings.fps;
    const prevScale = this.settings.scale;

    if (typeof patch.enabled === "boolean") this.settings.enabled = patch.enabled;
    if (typeof patch.radius === "number" && Number.isFinite(patch.radius)) {
      this.settings.radius = clamp(Math.round(patch.radius), VISUAL_DIFF_MIN_RADIUS, VISUAL_DIFF_MAX_RADIUS);
    }
    if (typeof patch.fps === "number" && Number.isFinite(patch.fps)) {
      this.settings.fps = clamp(Math.round(patch.fps), 5, 60);
    }
    if (typeof patch.scale === "number" && Number.isFinite(patch.scale)) {
      this.settings.scale = clamp(patch.scale, 0.1, 1.0);
    }
    if (typeof patch.roiSize === "number" && Number.isFinite(patch.roiSize)) {
      this.settings.roiSize = clamp(Math.round(patch.roiSize), 200, 2400);
    }
    if (typeof patch.regionTtlMs === "number" && Number.isFinite(patch.regionTtlMs)) {
      this.settings.regionTtlMs = clamp(Math.round(patch.regionTtlMs), 200, 5000);
    }

    const streamParamsChanged = this.settings.fps !== prevFps || this.settings.scale !== prevScale;
    if (!this.settings.enabled) {
      this.stopPolling();
      this.stopAllStreams();
    } else {
      if (streamParamsChanged) {
        this.stopPolling();
        this.stopAllStreams();
      }
      if (!wasEnabled || streamParamsChanged) {
        this.startPolling();
      }
    }

    return { ...this.settings };
  }

  public status() {
    const now = Date.now();
    this.pruneRegions(now);
    const core = this.settings.enabled ? this.getCore() : this.core;
    return {
      ...this.settings,
      available: core !== null || !this.coreLoadAttempted,
      activeStreams: this.streams.size,
      recentRegions: this.recentRegions.length,
      pollCount: this.pollCount,
      diffHitCount: this.diffHitCount,
      lastError: this.lastError,
      min: VISUAL_DIFF_MIN_RADIUS,
      max: VISUAL_DIFF_MAX_RADIUS,
    };
  }

  public stop(): void {
    this.settings.enabled = false;
    this.stopPolling();
    this.stopAllStreams();
  }
}
