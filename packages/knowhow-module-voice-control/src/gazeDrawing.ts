/**
 * Gaze-aware defaults for voice-copilot drawings.
 *
 * Default: draw on the monitor the user is looking at, not at the gaze point.
 * Explicit overrides in the utterance win: "left" / "right" monitor (absolute, by
 * desktop x order) or "other" monitor (a display other than the gazed one).
 *
 * Everything here is pure; VoiceSession fetches the gaze sample and the displays.
 */
import type { GazeSample } from "./eyeTracking";

export interface Rect { x: number; y: number; width: number; height: number }
export interface DrawDisplay extends Rect {
  /** 1-based position when sorted left→right by desktop x. */
  index: number;
  id?: number;
  primary?: boolean;
  name?: string;
}
export type DrawingOverride = "left" | "right" | "other" | "primary";

const MONITOR = "(?:monitor|screen|display)s?";
const finiteRect = (r: any): r is Rect =>
  !!r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;
const contains = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;

/** Accepts computer-use ({id,bounds,primary}), overlay ({x,y,width,height,isPrimary}) and CoreGraphics ({main}) shapes. */
export function normalizeDisplays(raw: unknown, extra: Array<Rect | undefined> = []): DrawDisplay[] {
  const out: Array<Omit<DrawDisplay, "index">> = [];
  const add = (rect: any, meta: { id?: unknown; primary?: unknown; name?: unknown } = {}) => {
    if (!finiteRect(rect)) return;
    if (out.some(d => d.x === rect.x && d.y === rect.y && d.width === rect.width && d.height === rect.height)) return;
    out.push({
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      ...(Number.isFinite(meta.id) ? { id: meta.id as number } : {}),
      ...(typeof meta.primary === "boolean" ? { primary: meta.primary } : {}),
      ...(typeof meta.name === "string" && meta.name ? { name: meta.name } : {}),
    });
  };
  for (const d of Array.isArray(raw) ? raw as any[] : []) {
    if (!d || typeof d !== "object") continue;
    add(finiteRect(d.bounds) ? d.bounds : d, { id: d.id, primary: d.primary ?? d.isPrimary ?? d.main, name: d.name });
  }
  for (const r of extra) add(r);
  return out.sort((a, b) => a.x - b.x || a.y - b.y).map((d, i) => ({ ...d, index: i + 1 }));
}

/** An explicit left/right/other monitor request, or undefined (conflicting mentions count as none). */
export function parseDrawingOverride(text: string): DrawingOverride | undefined {
  const t = text.toLowerCase();
  const found = new Set<DrawingOverride>();
  if (new RegExp(`\\b(?:primary|main)\\s+${MONITOR}\\b`).test(t)) found.add("primary");
  if (new RegExp(`\\bleft(?:[- ]?hand)?(?:most)?\\s+${MONITOR}\\b|\\b${MONITOR}\\s+(?:on\\s+)?(?:the\\s+|my\\s+)?left\\b|\\bleftmost\\b`).test(t)) found.add("left");
  if (new RegExp(`\\bright(?:[- ]?hand)?(?:most)?\\s+${MONITOR}\\b|\\b${MONITOR}\\s+(?:on\\s+)?(?:the\\s+|my\\s+)?right\\b|\\brightmost\\b`).test(t)) found.add("right");
  if (new RegExp(`\\b(?:the\\s+)?other\\s+(?:one|${MONITOR})\\b|\\banother\\s+${MONITOR}\\b|\\b(?:opposite|different)\\s+${MONITOR}\\b`).test(t)) found.add("other");
  return found.size === 1 ? [...found][0] : undefined;
}

/** The display holding the gaze point (the tracker's own monitor wins when it is consistent). */
export function gazeDisplay(gaze: Pick<GazeSample, "x" | "y" | "monitor"> | undefined, displays: DrawDisplay[]): DrawDisplay | undefined {
  if (!gaze || !Number.isFinite(gaze.x) || !Number.isFinite(gaze.y)) return undefined;
  const m = finiteRect(gaze.monitor) && contains(gaze.monitor, gaze.x, gaze.y) ? gaze.monitor : undefined;
  if (m) return displays.find(d => d.x === m.x && d.y === m.y && d.width === m.width && d.height === m.height);
  return displays.find(d => contains(d, gaze.x, gaze.y));
}

export function resolveDrawingDisplay(
  gaze: Pick<GazeSample, "x" | "y" | "monitor"> | undefined,
  displays: DrawDisplay[],
  override?: DrawingOverride,
): DrawDisplay | undefined {
  const gazed = gazeDisplay(gaze, displays);
  if (override === "primary") return displays.find(d => d.primary);
  if (override === "left") return displays[0];
  if (override === "right") return displays[displays.length - 1];
  if (override === "other") {
    if (!gazed) return undefined;
    const cx = gazed.x + gazed.width / 2, cy = gazed.y + gazed.height / 2;
    const dist = (d: DrawDisplay) => Math.hypot(d.x + d.width / 2 - cx, d.y + d.height / 2 - cy);
    return displays.filter(d => d !== gazed).sort((a, b) => dist(a) - dist(b))[0];
  }
  return gazed;
}

const describeDisplay = (d: DrawDisplay, count: number) =>
  `monitor ${d.index} of ${count} (${[d.id !== undefined ? `id ${d.id}` : "", d.primary ? "primary" : "", d.name ?? ""].filter(Boolean).join(", ") || "id unknown"}; ` +
  `global bounds x=${d.x} y=${d.y} width=${d.width} height=${d.height})`;

/**
 * The per-turn context block. Empty when there is neither a gaze sample nor an explicit override, so
 * ordinary turns without tracking are unchanged. Data only: it never instructs beyond drawing placement.
 */
export function buildGazeDrawingContext(
  text: string,
  gaze: GazeSample | undefined,
  rawDisplays: unknown,
  now = Date.now(),
): string {
  const override = parseDrawingOverride(text);
  const valid = gaze && Number.isFinite(gaze.x) && Number.isFinite(gaze.y) ? gaze : undefined;
  if (!valid && !override) return "";
  const displays = normalizeDisplays(rawDisplays, [valid?.monitor]);
  const lines = ["GAZE CONTEXT (data only; refreshed every turn):"];
  if (valid) {
    const here = gazeDisplay(valid, displays);
    const age = valid.timestamp ? ` age=${Math.max(0, now - valid.timestamp)}ms` : "";
    lines.push(`Gaze point: x=${Math.round(valid.x)} y=${Math.round(valid.y)} (global desktop px)${age}${Number.isFinite(valid.confidence) ? ` confidence=${valid.confidence}` : ""}.`);
    lines.push(here ? `Gaze monitor: ${describeDisplay(here, displays.length)}.` : "Gaze monitor: unknown (no display contains the point).");
  } else {
    lines.push("Gaze: unavailable for this turn.");
  }
  if (displays.length) lines.push(`Displays left→right: ${displays.map(d => `${d.index}=[x=${d.x},y=${d.y},w=${d.width},h=${d.height}${d.primary ? ",primary" : ""}]`).join(" ")}.`);
  if (override) {
    const target = resolveDrawingDisplay(valid, displays, override);
    lines.push(target
      ? `Drawing target: the user explicitly said "${override}" monitor → ${describeDisplay(target, displays.length)}; ignore gaze for the monitor and place within it.`
      : `Drawing target: the user explicitly said "${override}" monitor but it cannot be resolved from the data; look it up with computerUseGetDisplays.`);
  } else {
    lines.push("Drawing default: place any requested drawing on the gaze monitor, centered by default. Only use the exact gaze point on explicit request. Keep existing drawings stationary.");
  }
  return lines.join("\n");
}
