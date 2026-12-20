import { suffixMatch, MAX_HISTORY_FRAMES } from "./gestureRecording";

export type BodyPoint = { x: number; y: number; z: number; visibility: number };
type XY = [number, number];
export type BodyFrame = {
  joints: (XY | null)[];
  hands: { thumb: XY; shape: number[]; location?: string }[];
};
const distance = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export function validateBody(points: BodyPoint[] | undefined) {
  if (points === undefined) return;
  if (
    !Array.isArray(points) ||
    points.length !== 33 ||
    !points.every(
      (p) =>
        p &&
        [p.x, p.y, p.z, p.visibility].every(
          (v) => Number.isFinite(v) && Math.abs(v) <= 16
        ) &&
        p.visibility >= 0 &&
        p.visibility <= 1
    )
  )
    throw Error("Expected 33 pose landmarks with visibility");
  return points.map(({ x, y, z, visibility }) => ({ x, y, z, visibility }));
}

// Pose and hand models use different depth origins. Compare only image-plane
// coordinates, scaled by projected shoulder width; never compare their z's.
export function bodyFeature(
  points: BodyPoint[] | undefined,
  aspect: number,
  features: number[][]
): BodyFrame | undefined {
  if (!points || Math.min(points[11].visibility, points[12].visibility) < 0.6)
    return;
  const a = points[11],
    b = points[12];
  const size = Math.hypot((a.x - b.x) * aspect, a.y - b.y);
  if (size < 0.08) return;
  const local = (x: number, y: number): XY => [
    (x - ((a.x + b.x) * aspect) / 2) / size,
    (y - (a.y + b.y) / 2) / size,
  ];
  const at = (i: number) =>
    points[i].visibility >= 0.6
      ? local(points[i].x * aspect, points[i].y)
      : null;
  const joints = [
    0, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32,
  ].map(at);
  const nose = joints[0];
  const anchors: [string, XY][] = [
    ["chest", [0, 0.32]],
    ["left shoulder", joints[3]],
    ["right shoulder", joints[4]],
  ];
  if (nose) {
    const chin = at(9),
      mouth = at(10);
    const dy =
      chin && mouth
        ? Math.min(0.18, Math.max(0.075, (chin[1] + mouth[1]) / 2 - nose[1]))
        : 0.1;
    anchors.push(
      ["forehead", [nose[0], nose[1] - 1.6 * dy]],
      ["nose", nose],
      ["chin", [nose[0], nose[1] + 1.6 * dy]]
    );
  }
  const hands = features.map((f) => {
    const thumb = local(f[0] + f[3] * f[2], f[1] + f[4] * f[2]);
    let min = 0.25,
      location: string | undefined;
    for (const [name, pt] of anchors) {
      const d = distance(thumb, pt);
      if (d < min) {
        min = d;
        location = name;
      }
    }
    return { thumb, location, shape: f.slice(3) };
  });
  return { joints, hands };
}

// In mixed demonstrations keep the handshape and its position significant
// even when a dozen other joints are motionless. Compare visible joints only.
function cost(a: BodyFrame, b: BodyFrame) {
  if (a.hands.length !== b.hands.length) return Infinity;
  let worst = 0,
    visible = 0,
    expected = 0;
  for (let i = 0; i < a.joints.length; i++) {
    if (!a.joints[i]) continue;
    expected++;
    if (!b.joints[i]) continue;
    visible++;
    worst = Math.max(worst, distance(a.joints[i], b.joints[i]));
  }
  if (visible < Math.max(4, expected * 0.8)) return Infinity;
  const handCost = (i: number, j: number) => {
    const x = a.hands[i],
      y = b.hands[j];
    let sum = 0;
    for (let k = 0; k < x.shape.length; k++)
      sum += (x.shape[k] - y.shape[k]) ** 2;
    return Math.max(
      Math.sqrt(sum / x.shape.length),
      distance(x.thumb, y.thumb) * 0.8
    );
  };
  let hand = 0;
  if (a.hands.length === 1) hand = handCost(0, 0);
  if (a.hands.length === 2)
    hand = Math.min(
      Math.max(handCost(0, 0), handCost(1, 1)),
      Math.max(handCost(0, 1), handCost(1, 0))
    );
  return Math.max(worst * 0.5, hand);
}

export function bodyMatcher() {
  const history: BodyFrame[] = [];
  return {
    reset() {
      history.length = 0;
    },
    push(frame?: BodyFrame) {
      if (!frame) {
        history.length = 0;
        return;
      }
      history.push(frame);
      if (history.length > MAX_HISTORY_FRAMES) history.shift();
    },
    matches(examples: BodyFrame[][]) {
      return examples.some((frames) => suffixMatch(frames, history, cost));
    },
  };
}
