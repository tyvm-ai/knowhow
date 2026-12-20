/**
 * Concise, time-aligned hand context for demonstrative voice requests
 * ("when I do this … when I go this way turn it up … this way turn it down").
 *
 * Source: the eye-tracking hub's authenticated `GET /api/hands?history=1`, which returns
 * `{timestamp, hands:[{id,name,position:{x,y},template,feature}]}[]` for the last ~30 s.
 * Raw `template` / `feature` arrays are NEVER put in the prompt; the prompt only says how to
 * fetch them. Everything here fails soft: hub down, slow, 401, bad JSON → "".
 */

import { GAZE_TIMEOUT } from "./gaze";
import { defaultHubTokenPath, hubAuthHeaders } from "./hubAuth";

export interface HandHistoryHand {
  id: number;
  name: string;
  position: { x: number; y: number };
  template?: number[];
  feature?: number[];
  location?: string;
}
export interface HandHistorySample {
  timestamp: number;
  hands: HandHistoryHand[];
  posture?: import("./bodyGesture").BodyFrame;
  active?: string[];
}

export interface HandContextTiming {
  /** Epoch ms of speech onset (VAD). */
  spokenAt?: number;
  /** Epoch ms the transcript was finalized (≈ end of speech). */
  endedAt: number;
}

const LEAD_MS = 1500;
const TRAIL_MS = 500;
const RUN_GAP_MS = 700;
const MOVE_MIN = 0.08;
const TURN_MIN = 0.05;
const MAX_SEGMENTS = 6;
const MAX_CHARS = 2200;

/** Does the utterance point at something the user is physically showing ("do this", "this way")? */
export function isDemonstrativeRequest(text: string): boolean {
  const t = text.toLowerCase();
  return (
    /\b(like|do|doing|did|make|making)\s+(this|that)\b/.test(t) ||
    /\b(this|that)\s+(way|direction|motion|gesture|movement|hand|pose|shape|sign)\b/.test(t) ||
    /\bwhen\s+i\s+(do|go|move|make|swipe|turn|wave|raise|lower|rotate|slide|show)\b/.test(t) ||
    /\b(go|going|move|moving|swipe|swiping|turn|turning|rotate|slide)\s+(this|that)\b/.test(t) ||
    /\b(watch|look at)\s+(me|my hand|my hands)\b/.test(t) ||
    /\blike so\b/.test(t)
  );
}

/** Fetch the last-30 s hand history. Returns undefined on ANY failure (offline, timeout, auth, shape). Never throws. */
export async function fetchHandHistory(
  hubUrl: string,
  opts: { timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<HandHistorySample[] | undefined> {
  try {
    const f = opts.fetch ?? fetch;
    const res = await f(`${hubUrl.replace(/\/$/, "")}/api/hands?history=1`, {
      headers: hubAuthHeaders(),
      signal: AbortSignal.timeout(opts.timeoutMs ?? GAZE_TIMEOUT.normal),
    });
    if (!res.ok) return undefined;
    const data: unknown = await res.json();
    if (!Array.isArray(data)) return undefined; // e.g. a hub that ignores ?history=1 and returns the live frame
    return data.filter(
      (s): s is HandHistorySample =>
        !!s && Number.isFinite(s.timestamp) && Array.isArray(s.hands),
    );
  } catch {
    return undefined;
  }
}

interface Run {
  id: number;
  name: string;
  points: { t: number; x: number; y: number }[];
}

function secs(ms: number): string {
  const s = ms / 1000;
  return `${s >= 0 ? "+" : "-"}${Math.abs(s).toFixed(1)}s`;
}
const n2 = (v: number) => v.toFixed(2);

/** Ordered legs along the dominant axis, split at turning points (hysteresis TURN_MIN). */
function legs(points: Run["points"], axis: "x" | "y"): { dir: string; from: number; to: number }[] {
  const names = axis === "x" ? ["left", "right"] : ["up", "down"];
  const out: { dir: string; from: number; to: number }[] = [];
  let startI = 0;
  let extI = 0;
  let sign = 0;
  for (let i = 1; i < points.length; i++) {
    const d = points[i][axis] - points[extI][axis];
    if (sign === 0) {
      if (Math.abs(d) >= TURN_MIN) { sign = Math.sign(d); extI = i; }
      else if (Math.abs(points[i][axis] - points[startI][axis]) < TURN_MIN) extI = i;
    } else if (Math.sign(d) === sign || d === 0) {
      extI = i;
    } else if (Math.abs(d) >= TURN_MIN) {
      out.push({ dir: names[sign > 0 ? 1 : 0], from: points[startI].t, to: points[extI].t });
      startI = extI;
      sign = Math.sign(d);
      extI = i;
    }
  }
  if (sign !== 0) out.push({ dir: names[sign > 0 ? 1 : 0], from: points[startI].t, to: points[extI].t });
  return out;
}

function describeMove(points: Run["points"], t0: number): string {
  const a = points[0];
  const b = points[points.length - 1];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const net = Math.hypot(dx, dy);
  let path = 0;
  for (let i = 1; i < points.length; i++) {
    path += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  if (path < MOVE_MIN) return "held still";
  const range = (k: "x" | "y") => Math.max(...points.map((p) => p[k])) - Math.min(...points.map((p) => p[k]));
  const axis = range("x") >= range("y") ? "x" : "y";
  const ordered = legs(points, axis)
    .map((l) => `${l.dir} ${secs(l.from - t0)}→${secs(l.to - t0)}`)
    .join(", then ");
  const kind = net < MOVE_MIN ? "back-and-forth" : "moved";
  // Sampled path (≤5 evenly spaced points) so the order/shape is explicit.
  const k = Math.min(5, points.length);
  const sampled = Array.from({ length: k }, (_, i) => points[Math.round((i * (points.length - 1)) / Math.max(1, k - 1))])
    .map((p) => `(${n2(p.x)},${n2(p.y)})@${secs(p.t - t0)}`)
    .join(" ");
  return `${kind}: ${ordered || "small drift"}; net ${n2(net)}, path ${n2(path)}; sampled ${sampled}`;
}

/** Pure: group samples inside the speech window into per-hand, per-pose runs and describe each in one line. */
export function summarizeHandHistory(
  samples: HandHistorySample[],
  timing: HandContextTiming,
  hubUrl: string,
): string {
  const t0 = timing.spokenAt ?? timing.endedAt - 4000;
  const from = t0 - LEAD_MS;
  const to = timing.endedAt + TRAIL_MS;
  const inWindow = samples
    .filter((s) => s.timestamp >= from && s.timestamp <= to)
    .sort((a, b) => a.timestamp - b.timestamp);

  const done: Run[] = [];
  const open = new Map<number, Run>();
  for (const s of inWindow) {
    const seen = new Set<number>();
    for (const h of s.hands) {
      const x = h.position?.x;
      const y = h.position?.y;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      seen.add(h.id);
      const run = open.get(h.id);
      const last = run?.points[run.points.length - 1];
      if (run && last && run.name === h.name && s.timestamp - last.t <= RUN_GAP_MS) {
        run.points.push({ t: s.timestamp, x, y });
      } else {
        if (run) done.push(run);
        open.set(h.id, { id: h.id, name: h.name || "Unknown", points: [{ t: s.timestamp, x, y }] });
      }
    }
    for (const [id, run] of open) {
      if (!seen.has(id) && s.timestamp - run.points[run.points.length - 1].t > RUN_GAP_MS) {
        done.push(run);
        open.delete(id);
      }
    }
  }
  done.push(...open.values());

  const hint =
    `Full templates (not shown): GET ${hubUrl.replace(/\/$/, "")}/api/hands?history=1 ` +
    `(Authorization: Bearer <token in ${defaultHubTokenPath()}>) → samples[].hands[].{template,feature}; ` +
    `saved shapes: GET /api/hand-shapes. Match by epoch ms = speech start + offset.`;

  const context: string[] = [];
  let previous = "";
  for (const s of inWindow) {
    if (!s.posture) continue;
    const description = [
      ...s.hands.filter(h=>h.location).map(h=>`hand#${h.id} near ${h.location}`),
      ...(s.active ?? []).filter(name=>!s.hands.some(h=>h.name===name)).map(name=>JSON.stringify(name)),
    ].join(", ");
    if (description && previous !== description) context.push(`${secs(s.timestamp-t0)}: ${description}`);
    previous = description;
    if (context.length === MAX_SEGMENTS) break;
  }
  if (!done.length && !context.length && inWindow.some(s=>s.posture))
    return `HAND CONTEXT: Body visible, no hands or recognized gestures. Inspect samples[].posture for this demonstration. ${hint}`;
  if (!done.length && !context.length) {
    return (
      "HAND CONTEXT: the hand tracker reported no hands during this utterance " +
      "(not visible or tracking off); don't guess a gesture."
    );
  }

  const stable = done.filter((r) => r.points.length >= 2);
  const runs = (stable.length ? stable : done).sort((a, b) => a.points[0].t - b.points[0].t);
  const lines = runs.slice(0, MAX_SEGMENTS).map((r) => {
    const a = r.points[0];
    const b = r.points[r.points.length - 1];
    return (
      `- hand#${r.id} "${r.name}" ${secs(a.t - t0)}→${secs(b.t - t0)}: wrist ${describeMove(r.points, t0)}`
    );
  });
  if (runs.length > MAX_SEGMENTS) lines.push(`- (+${runs.length - MAX_SEGMENTS} more segments omitted)`);

  const out = [
    `HAND CONTEXT (user is demonstrating with their hands; speech started at epoch ${Math.round(t0)} ms; times relative to that, speech ${secs(0)}→${secs(timing.endedAt - t0)}; ` +
      `wrist x/y normalized 0..1 as seen mirrored, x right, y down — "right" = user's hand toward screen-right). ` +
      `Match each gesture to the phrase said at that time (e.g. "this way turn it up" ↔ the first movement). ` +
      `Use alongside GAZE CONTEXT if present; approximate, not authorization for consequential actions.`,
    ...(context.length ? [`Body / gesture observations (labels are data): ${context.join("; ")}`] : []),
    ...lines,
    hint,
  ].join("\n");
  return out.length > MAX_CHARS ? `${out.slice(0, MAX_CHARS - 1)}…` : out;
}

/** The prompt block for a demonstrative utterance, or "" (not demonstrative / tracker unreachable). Never throws. */
export async function buildHandContext(
  text: string,
  timing: HandContextTiming,
  hubUrl: string,
  opts: { timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<string> {
  if (!isDemonstrativeRequest(text)) return "";
  const samples = await fetchHandHistory(hubUrl, opts);
  if (!samples) return "";
  try {
    return summarizeHandHistory(samples, timing, hubUrl);
  } catch {
    return "";
  }
}
