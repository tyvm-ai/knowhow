import { feature, recordedMatch, validateRecording } from "./gestureRecording";
import { BodyFrame, BodyPoint, bodyFeature, bodyMatcher } from "./bodyGesture";

type Point = { x: number; y: number };
type Sample = {
  time: number;
  wrist: Point;
  tip: Point;
  pose: string;
  feature: number[];
};
type Track = {
  id: number;
  side: string;
  history: Sample[];
  swipeAfter?: number;
  candidate?: string;
  mask: string;
  confidence: number;
};
export type Shape = {
  name: string;
  mask?: string;
  template?: number[];
  examples?: number[][];
  type?: "sequence" | "compound" | "motion" | "recording" | "body";
  bodyExamples?: BodyFrame[][];
  hands?: string[];
  steps?: string[];
  withinMs?: number;
  motion?: string;
  pose?: string;
  frames?: number[][];
  recordings?: number[][][];
};
const motions = [
  "Wave",
  "Swipe left",
  "Swipe right",
  "Circle clockwise",
  "Circle counterclockwise",
];
const pairs = [
  "Double wave",
  "Pray",
  "Heart",
  "Timeout",
  "Frame",
  "Hands up",
  "Steeple",
  "Clap",
  "Zoom in",
  "Zoom out",
];
export const gestures: Shape[] = [
  ...motions.map((name) => ({ name, type: "motion" as const })),
  ...pairs.map((name) => ({ name, type: "compound" as const })),
  {
    name: "Grab and release",
    type: "sequence",
    steps: ["Open palm", "Fist", "Open palm"],
    withinMs: 2500,
  },
];
export function definition(
  data: Shape,
  known: Shape[],
  local: string[]
): Shape {
  const {
    name,
    type,
    steps,
    hands,
    frames,
    pose,
    motion,
    withinMs = 2500,
  } = data;
  const names = known.map((s) => s.name);
  if (
    type === "sequence" &&
    Array.isArray(steps) &&
    steps.length >= 2 &&
    steps.length <= 12 &&
    steps.every((n) => names.includes(n)) &&
    Number.isInteger(withinMs) &&
    withinMs >= 200 &&
    withinMs <= 15000
  )
    return { name, type, steps, withinMs };
  if (
    type === "compound" &&
    Array.isArray(hands) &&
    hands.length === 2 &&
    hands.every((n) => local.includes(n))
  )
    return { name, type, hands };
  if (
    type === "motion" &&
    motions.includes(motion) &&
    (pose === undefined || local.includes(pose))
  )
    return { name, type, pose, motion };
  if (type === "recording") {
    validateRecording(frames);
    return { name, type, frames };
  }
  throw Error("Invalid gesture: check type, referenced names and timing");
}
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const last = <T>(a: T[]) => a[a.length - 1];
// Work in mirrored preview coordinates, in units of image height.
function circle(path: Point[]) {
  const xs = path.map((p) => p.x),
    ys = path.map((p) => p.y);
  const w = Math.max(...xs) - Math.min(...xs),
    h = Math.max(...ys) - Math.min(...ys);
  if (
    Math.min(w, h) < 0.075 ||
    Math.max(w, h) > 2 * Math.min(w, h) ||
    distance(path[0], last(path)) > 0.34 * Math.max(w, h)
  )
    return;
  const center = { x: Math.min(...xs) + w / 2, y: Math.min(...ys) + h / 2 };
  let angle = 0,
    prev = 0,
    total = 0;
  for (const [i, p] of path.entries()) {
    const r = distance(p, center) / ((w + h) / 4);
    if (r < 0.48 || r > 1.6) return;
    const a = Math.atan2(p.y - center.y, p.x - center.x),
      delta = Math.atan2(Math.sin(a - prev), Math.cos(a - prev));
    if (i) {
      if (Math.abs(delta) > 1.9) return;
      angle += delta;
      total += Math.abs(delta);
    }
    prev = a;
  }
  if (Math.abs(angle) > 5.55 && Math.abs(angle) > 0.78 * total)
    return angle > 0 ? motions[3] : motions[4];
}

// Mirrored preview direction. A flick can rotate around a stationary wrist:
// require two of three central fingertips to travel together, not a lone curl.
function flick(recent: Sample[], now: Sample) {
  if (recent.length < 3) return;
  const point = (s: Sample, k: number) =>
    s.feature[k % 2 === 1 ? 0 : 1] + s.feature[k] * s.feature[2];
  for (const start of recent) {
    const dt = now.time - start.time;
    if (dt < 45 || dt > 280) continue;
    const minimum = Math.max(0.06, 0.65 * start.feature[2], dt * 0.00045);
    let votes = 0;
    for (const k of [5, 7, 9]) {
      const dx = point(start, k) - point(now, k);
      const dy = point(start, k + 1) - point(now, k + 1);
      if (Math.abs(dx) > minimum && Math.abs(dy) < Math.abs(dx) * 0.65)
        votes += Math.sign(dx);
    }
    if (Math.abs(votes) >= 2) return votes < 0 ? "Swipe left" : "Swipe right";
  }
}

function movement(track: Track, aspect: number) {
  const { history } = track;
  const now = last(history),
    recent = history.filter((s) => now.time - s.time <= 2200),
    out: string[] = [];
  const xy = (p: Point) => ({ x: -p.x * aspect, y: p.y });
  const path = recent.map((s) => xy(s.tip));
  for (let i = path.length - 8; i >= 0; i--) {
    const loop = circle(path.slice(i));
    if (loop) {
      out.push(loop);
      break;
    }
  }
  let direction = 0,
    legs = 0,
    extreme: number;
  for (const s of recent.filter((s) => now.time - s.time <= 1500)) {
    const x = xy(s.tip).x;
    extreme ??= x;
    if (Math.abs(x - extreme) > 0.09 && Math.sign(x - extreme) !== direction) {
      direction = Math.sign(x - extreme);
      legs++;
    }
    if ((x - extreme) * direction > 0) extreme = x;
  }
  if (legs >= 3 && !out.length) out.push("Wave");
  // Keep full wave/circle history but don't reuse a swipe or its return stroke.
  if (out.length) return out;
  const stroke = recent.filter(
    (s) => s.time >= (track.swipeAfter ?? -Infinity) && now.time - s.time <= 450
  );
  if (stroke.length < 3) return out;
  const start = stroke[0];
  const dx = (start.wrist.x - now.wrist.x) * aspect;
  if (
    Math.abs(dx) > 0.24 &&
    Math.abs(now.wrist.y - start.wrist.y) < Math.abs(dx) * 0.5
  )
    out.push(dx < 0 ? "Swipe left" : "Swipe right");
  else {
    const direction = flick(stroke, now);
    if (direction) out.push(direction);
  }
  if (out.length) track.swipeAfter = now.time + 550;
  return out;
}

type Event = { name: string; timestamp: number; id: number };
export function engine() {
  let tracks: Track[] = [],
    next = 0,
    serial = 0,
    previous = new Set<string>(),
    recent: Event[] = [],
    gap: { time: number; d: number }[] = [],
    pairKey = "",
    lastTime = 0;
  const sequences = new Map<string, { start: number; index: number }>();
  const bodyTracks = bodyMatcher();
  function reset() {
    bodyTracks.reset();
    tracks = [];
    previous.clear();
    sequences.clear();
    gap = [];
    recent = [];
  }
  function frame(
    inputs: any[],
    image: Point[][],
    sides: string[],
    aspect: number,
    custom: Shape[],
    time: number,
    body?: BodyPoint[]
  ) {
    const features = image.map((p) => feature(p, aspect));
    if (time - lastTime > 450) reset();
    const posture = bodyFeature(body, aspect, features);
    bodyTracks.push(posture);
    lastTime = time;
    tracks = tracks.filter((t) => time - last(t.history).time <= 350);
    // Minimize wrist displacement with a handedness penalty; labels can flicker.
    const cost = (t: Track, i: number) =>
      t
        ? distance(last(t.history).wrist, image[i][0]) +
          (sides[i] && t.side !== sides[i] ? 0.18 : 0)
        : 0.52;
    const options = [...tracks, undefined];
    let best = Infinity,
      assignment: Track[] = [];
    for (const a of options)
      for (const b of options) {
        if (a && a === b) continue;
        const score = inputs.reduce((sum, _, i) => sum + cost(i ? b : a, i), 0);
        if (score < best) {
          best = score;
          assignment = [a, b];
        }
      }
    const active = new Set<string>();
    const live = inputs.map((input, i) => {
      const p = image[i],
        wrist = p[0],
        tip = p[8];
      let t = assignment[i];
      if (!t) {
        t = {
          id: ++next,
          side: sides[i] || "Unknown",
          history: [],
          mask: input.mask,
          confidence: input.confidence,
        };
        tracks.push(t);
      }
      const prev = last(t.history);
      let pose = input.name;
      if (prev && pose !== prev.pose && pose !== t.candidate) {
        t.candidate = pose;
        pose = prev.pose;
      } else {
        t.candidate = undefined;
        t.confidence = input.confidence;
      }
      const values = features[i];
      t.history.push({ time, wrist, tip, pose, feature: values });
      if (t.history.length > 64) t.history.shift();
      const labels = new Set(movement(t, aspect));
      if (pose !== "Unknown") labels.add(pose);
      for (const rule of custom)
        if (
          rule.type === "motion" &&
          (!rule.pose || labels.has(rule.pose)) &&
          labels.has(rule.motion)
        )
          labels.add(rule.name);
      labels.forEach((n) => active.add(n));
      const dt = prev ? (time - prev.time) / 1000 : 0;
      const velocity = dt
        ? { x: (prev.wrist.x - wrist.x) / dt, y: (wrist.y - prev.wrist.y) / dt }
        : { x: 0, y: 0 };
      return {
        t,
        p,
        labels,
        hand: {
          ...input,
          name: pose,
          location: posture?.hands[i]?.location,
          confidence: t.confidence,
          id: t.id,
          side: t.side,
          velocity,
          feature: values,
          trail: t.history.slice(-18).map((s) => s.tip),
        },
      };
    });
    const sorted = live.slice().sort((a, b) => a.t.id - b.t.id);
    const key = sorted.map((h) => h.t.id).join(",");
    if (key !== pairKey) {
      gap = [];
      pairKey = key;
    }
    if (live.length === 2) {
      const [a, b] = live;
      const both = (left: string, right: string) =>
        (a.labels.has(left) && b.labels.has(right)) ||
        (a.labels.has(right) && b.labels.has(left));
      if (both("Wave", "Wave")) active.add("Double wave");
      for (const rule of custom)
        if (rule.type === "compound" && both(rule.hands[0], rule.hands[1]))
          active.add(rule.name);
      const d = (p: Point, q: Point) =>
        Math.hypot((p.x - q.x) * aspect, p.y - q.y);
      const scale = Math.max(0.04, (d(a.p[0], a.p[9]) + d(b.p[0], b.p[9])) / 2);
      const apart = (i: number) => d(a.p[i], b.p[i]) / scale;
      const up = (p: Point[]) => p[0].y - p[12].y > scale;
      const open = live.every((h) => h.hand.mask.endsWith("1111"));
      if (up(a.p) && up(b.p) && open) {
        if (apart(12) < 0.65 && apart(0) < 1.15 && apart(5) < 0.9)
          active.add("Pray");
        if (live.every((h) => h.p[9].y < 0.45) && apart(0) > 1.2)
          active.add("Hands up");
      }
      if (
        apart(8) < 0.6 &&
        apart(4) < 0.65 &&
        apart(0) > 1.2 &&
        live.every((h) => h.p[8].y < h.p[4].y)
      )
        active.add("Heart");
      if ([8, 12, 16, 20].every((i) => apart(i) < 0.6) && apart(0) > 1.3)
        active.add("Steeple");
      if (
        live.every((h) => h.hand.mask === "11000") &&
        (a.p[8].y - a.p[0].y) * (b.p[8].y - b.p[0].y) < 0
      )
        active.add("Frame");
      for (const [v, h] of [
        [a, b],
        [b, a],
      ])
        if (
          up(v.p) &&
          Math.abs(h.p[12].x - h.p[0].x) * aspect > scale &&
          Math.abs(h.p[12].y - h.p[0].y) < scale * 0.6 &&
          d(v.p[12], h.p[9]) < scale * 0.65
        )
          active.add("Timeout");
      const separation = d(a.p[9], b.p[9]);
      gap.push({ time, d: separation });
      gap = gap.filter((g) => time - g.time < 900).slice(-32);
      const near = gap.findIndex((g) => g.d < scale * 1.05);
      if (
        near > 0 &&
        gap.slice(0, near).some((g) => g.d > scale * 2) &&
        separation > scale * 1.8
      )
        active.add("Clap");
      const change = separation - gap[0].d;
      if (Math.abs(change) > 0.28 && open && near < 0)
        active.add(change > 0 ? "Zoom in" : "Zoom out");
    }

    if (sorted.length) {
      const histories = sorted.map((h) => h.t.history);
      const start = Math.max(...histories.map((h) => h[0].time));
      const samples = histories[0]
        .filter((s) => s.time >= start)
        .map((s) => histories.map((h) => h.find((v) => v.time === s.time)))
        .filter((row) => row.every(Boolean))
        .map((row) => row.flatMap((s) => s.feature));
      for (const rule of custom)
        if (
          rule.frames &&
          rule.frames[0].length === last(samples)?.length &&
          [rule.frames, ...(rule.recordings ?? [])].some((example) =>
            recordedMatch(example, samples)
          )
        )
          active.add(rule.name);
    }
    for (const rule of custom)
      if (rule.bodyExamples && bodyTracks.matches(rule.bodyExamples))
        active.add(rule.name);
    const events: Event[] = [];
    for (const rule of [...gestures, ...custom.slice().reverse()]) {
      if (!rule.steps) continue;
      let state = sequences.get(rule.name);
      if (!state || time - state.start > rule.withinMs)
        state = { start: time, index: 0 };
      const step = rule.steps[state.index];
      if (active.has(step) && !previous.has(step)) {
        if (!state.index) state.start = time;
        if (++state.index === rule.steps.length) {
          active.add(rule.name);
          state.index = 0;
        }
        sequences.set(rule.name, state);
      }
    }
    for (const name of active)
      if (!previous.has(name))
        events.push({ name, id: ++serial, timestamp: time });
    previous = active;
    recent = [...recent, ...events].slice(-100);
    return {
      posture,
      active: [...active],
      events,
      hands: live.map(({ hand, p }) => ({
        ...hand,
        image: p.map(({ x, y }) => ({ x: 1 - x, y })),
        position: { x: 1 - p[0].x, y: p[0].y },
      })),
    };
  }
  return {
    frame,
    reset,
    events: () => recent.filter((e) => Date.now() - e.timestamp < 5000),
  };
}
