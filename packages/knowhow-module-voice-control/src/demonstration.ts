import type { Shape } from "./gestures";
import type { BodyFrame } from "./bodyGesture";
import { MIN_RECORDING_FRAMES, MAX_RECORDING_FRAMES } from "./gestureRecording";

type Hand = { id: number; name: string; feature: number[]; template: number[] };
type Sample = {
  timestamp: number;
  hands: Hand[];
  active: string[];
  posture?: BodyFrame;
};

// Ignore isolated tracking spikes on either end of a range.
function percentile(values: number[], fraction: number) {
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length * fraction)];
}
function moves(track: Hand[]) {
  const spread = (i: number) => {
    const values = track.map((h) => h.feature[i]);
    return percentile(values, 0.85) - percentile(values, 0.15);
  };
  // Screen-space wrist travel, depth, then palm-relative fingertip travel.
  return (
    Math.hypot(spread(0), spread(1)) > 0.09 ||
    spread(2) >
      0.45 *
        percentile(
          track.map((h) => h.feature[2]),
          0.5
        ) ||
    [3, 5, 7, 9, 11].some((i) => Math.hypot(spread(i), spread(i + 1)) > 0.65)
  );
}

export function inferDemo(
  name: string,
  samples: Sample[],
  known: Shape[]
): Shape {
  // Prefer the dominant stable set of tracks over brief extra/missing hands.
  const groups = new Map<string, Sample[]>();
  for (const sample of samples) {
    if (!sample.hands.length && !sample.posture) continue;
    const hands = [...sample.hands].sort((a, b) => a.id - b.id);
    const key = hands.map((h) => h.id).join(",");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...sample, hands });
  }
  const rows = [...groups.values()].sort((a, b) => b.length - a.length)[0];
  if (
    !rows ||
    rows.length < MIN_RECORDING_FRAMES ||
    rows.length < samples.length * 0.6
  )
    throw Error("Keep the same one or two hands visible and record again.");
  const tracks = rows[0].hands.map((_, i) => rows.map((r) => r.hands[i]));
  const existing = known.find(
    (s) => s.name.toLowerCase() === name.toLowerCase()
  );
  const recording = (): Shape => ({
    name,
    type: "recording",
    frames: rows.map((r) => r.hands.flatMap((h) => h.feature)),
  });
  if (rows.length > MAX_RECORDING_FRAMES) throw Error("Recording too long");
  if (existing?.frames) return recording();

  const frames = rows
    .map((r) => r.posture)
    .filter((p) => p && p.joints.filter(Boolean).length >= 4);
  const usable =
    frames.length >= Math.max(MIN_RECORDING_FRAMES, rows.length * 0.75);
  if ((!tracks.length || existing?.bodyExamples) && !usable)
    throw Error("Keep shoulders and body visible and try again.");
  // Keep plain poses portable. Attach body context for sustained contact
  // near a reference point, or head/leg motion independent of the hands.
  const anchored =
    frames.filter((f) => f.hands.some((h) => h.location)).length >=
    rows.length * 0.3;
  const bodyMoves =
    usable &&
    [0, 9, 10, 11, 12, 13, 14, 15, 16].some((i) => {
      const points = frames.map((f) => f.joints[i]).filter(Boolean);
      if (points.length < frames.length * 0.8) return false;
      return [0, 1].some((axis) => {
        const v = points.map((p) => p[axis]);
        return percentile(v, 0.85) - percentile(v, 0.15) > 0.32;
      });
    });
  const contextual: Shape = { name, type: "body", bodyExamples: [frames] };
  if (!tracks.length || existing?.bodyExamples) return contextual;

  // Use the most frequent pose pair, not independent votes from different times.
  const counts = new Map<string, number>();
  const labels = rows.map((r) => JSON.stringify(r.hands.map((h) => h.name)));
  for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);
  const [winner, votes] = [...counts].sort((a, b) => b[1] - a[1])[0];
  const pair: string[] = JSON.parse(winner);
  const moving = tracks.some(moves);
  const poses: string[] = [],
    events: string[] = [];
  // A sustained hand shape is a step; higher-level gestures already have
  // their own temporal filters and can fire for only one frame.
  const special = new Set(
    known.filter((s) => s.type && s !== existing).map((s) => s.name)
  );
  let run = 0;
  rows.forEach((r, i) => {
    run = labels[i] === labels[i - 1] ? run + 1 : 1;
    const event = r.active.find(
      (n) => special.has(n) && !rows[i - 1]?.active.includes(n)
    );
    const pose = tracks.length === 1 && run === 4 ? r.hands[0].name : undefined;
    if (event && events.at(-1) !== event) events.push(event);
    if (
      pose &&
      pose !== "Unknown" &&
      pose !== existing?.name &&
      poses.at(-1) !== pose
    )
      poses.push(pose);
  });
  // A single horizontal flick is directional, not tied to its starting
  // screen coordinates. Don't turn a wave or an actual sequence into one.
  if (
    !existing &&
    tracks.length === 1 &&
    poses.length <= 1 &&
    events.length === 1 &&
    ["Swipe left", "Swipe right"].includes(events[0]) &&
    rows.slice(1).some((r) => r.active.includes(events[0]))
  )
    return { name, type: "motion", motion: events[0] };
  // Prefer sustained changes over incidental swipes. A single motion on
  // top of a steady pose should remain a movement, not a two-step rule.
  const steps = poses.length >= 2 ? poses : events;
  if (steps.length >= 2 && steps.length <= 12 && !existing?.template)
    return {
      name,
      type: "sequence",
      steps,
      withinMs: Math.min(
        15000,
        rows.at(-1).timestamp - rows[0].timestamp + 750
      ),
    };
  if (!existing && usable && (anchored || bodyMoves)) return contextual;
  if (moving || votes < rows.length * 0.7) return recording();
  if (tracks.length === 2)
    return pair.includes("Unknown")
      ? recording()
      : { name, type: "compound", hands: pair };
  const templates = tracks[0]
    .filter((_, i) => labels[i] === winner)
    .map((h) => h.template);
  return {
    name,
    template: templates[0].map((_, i) =>
      percentile(
        templates.map((t) => t[i]),
        0.5
      )
    ),
  };
}
