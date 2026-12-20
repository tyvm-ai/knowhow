/**
 * Recorded-gesture features and matching.
 *
 * A frame is the concatenation of one feature vector per tracked hand
 * (1 or 2 hands). `recordedMatch` compares a recorded example with the most
 * recent suffix of a live history using end-anchored, open-begin DTW so the
 * gesture may be performed faster or slower than it was recorded.
 */

export const FEATURE_SIZE = 21;
export const MIN_RECORDING_FRAMES = 6;
export const MAX_RECORDING_FRAMES = 40;
export const MAX_HISTORY_FRAMES = 64;
/** Largest absolute value any feature component may take. */
export const FEATURE_BOUND = 16;
/** Maximum normalized (per-component RMS, symmetric DTW) cost for a match. */
export const MATCH_THRESHOLD = 0.12;
/** Allowed speed ratio between the live suffix and the example. */
const MAX_SPEED_RATIO = 2;

type Point = { x: number; y: number };

const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

// Tips plus finger bases; the thumb tip and index..pinky MCPs describe pose.
const SHAPE_LANDMARKS = [4, 8, 12, 16, 20, 5, 9, 13, 17];

/**
 * Feature (21 numbers) from 21 normalized, unmirrored image landmarks
 * (x,y in 0..1 of the image) and the image aspect ratio (width / height):
 *  [0,1] wrist position (height-normalized units, x scaled by aspect)
 *  [2]   palm size in the same units
 *  [3..20] nine landmarks relative to the wrist, in palm sizes
 */
export function feature(points: Point[], aspect: number): number[] {
  if (!Array.isArray(points) || points.length !== 21)
    throw new Error("Expected 21 landmarks");
  if (!finite(aspect) || aspect <= 0 || aspect > 10)
    throw new Error("Invalid aspect");
  const pts = points.map((p) => {
    if (!p || !finite(p.x) || !finite(p.y)) throw new Error("Invalid landmark");
    return { x: p.x * aspect, y: p.y };
  });
  const d = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const size = (d(pts[0], pts[9]) + d(pts[5], pts[17])) / 2;
  if (!(size > 1e-4)) throw new Error("Invalid palm size");
  const out = [pts[0].x, pts[0].y, size];
  for (const i of SHAPE_LANDMARKS)
    out.push((pts[i].x - pts[0].x) / size, (pts[i].y - pts[0].y) / size);
  if (!out.every((v) => finite(v) && Math.abs(v) <= FEATURE_BOUND))
    throw new Error("Feature out of bounds");
  return out;
}

const frameOk = (frame: unknown, dim?: number) =>
  Array.isArray(frame) &&
  (dim === undefined
    ? frame.length === FEATURE_SIZE || frame.length === 2 * FEATURE_SIZE
    : frame.length === dim) &&
  frame.every((v) => finite(v) && Math.abs(v) <= FEATURE_BOUND);

/** Throws unless frames is a 6..40 frame recording of 1 or 2 hands, in bounds. */
export function validateRecording(frames: number[][]): void {
  if (!Array.isArray(frames)) throw new Error("Recording must be an array");
  if (
    frames.length < MIN_RECORDING_FRAMES ||
    frames.length > MAX_RECORDING_FRAMES
  )
    throw new Error(
      `Recording needs ${MIN_RECORDING_FRAMES}..${MAX_RECORDING_FRAMES} frames`
    );
  const dim = Array.isArray(frames[0]) ? frames[0].length : -1;
  if (dim !== FEATURE_SIZE && dim !== 2 * FEATURE_SIZE)
    throw new Error("Invalid frame dimensions");
  for (const f of frames) {
    if (!Array.isArray(f) || f.length !== dim)
      throw new Error("Invalid frame dimensions");
    if (!frameOk(f, dim)) throw new Error("Frame value out of bounds");
  }
}

/**
 * True when the end of `history` (at most the last 64 frames) performs the
 * recorded `example`, at 0.5x..2x speed. Invalid input never matches.
 * Cost is O(n * min(history, 2n)) with n <= 40: at most ~3k distance cells.
 */
export function recordedMatch(
  example: number[][],
  history: number[][]
): boolean {
  try {
    validateRecording(example);
  } catch {
    return false;
  }
  const n = example.length;
  const dim = example[0].length;
  if (!Array.isArray(history) || history.length === 0) return false;
  const hist =
    history.length > MAX_HISTORY_FRAMES
      ? history.slice(history.length - MAX_HISTORY_FRAMES)
      : history;
  if (!hist.every((f) => frameOk(f, dim))) return false;
  return suffixMatch(example, hist, (a, b) => {
    let s = 0;
    for (let k = 0; k < dim; k++) {
      const t = a[k] - b[k];
      s += t * t;
    }
    return Math.sqrt(s / dim);
  });
}
export function suffixMatch<T>(
  example: T[],
  hist: T[],
  distance: (a: T, b: T) => number
) {
  const n = example.length;
  const h = hist.length;
  const minLen = Math.ceil(n / MAX_SPEED_RATIO);
  if (h < minLen) return false;
  const m = Math.min(h, n * MAX_SPEED_RATIO);

  // Reverse both sequences: history index j (0 = newest) and example index i
  // (0 = final frame). Start is anchored at (0,0); the end is free in j.
  const dist = (i: number, j: number) => {
    const a = example[n - 1 - i];
    const b = hist[h - 1 - j];
    return distance(a, b);
  };

  // Symmetric DTW (diagonal step weighs 2) anchored at the newest frame and
  // the example's final frame; the history start is free, so the best suffix
  // length is chosen automatically. Rolling rows keep memory at O(2m).
  const w = m;
  let prev = new Float64Array(w);
  let cur = new Float64Array(w);
  for (let i = 0; i < n; i++) {
    cur.fill(Infinity);
    let rowMin = Infinity;
    // Band keeps the warp within the allowed speed ratio and bounds CPU.
    const lo = Math.max(0, Math.ceil((i - 1) / MAX_SPEED_RATIO));
    const hi = Math.min(w - 1, MAX_SPEED_RATIO * i + 1);
    for (let j = lo; j <= hi; j++) {
      const d = dist(i, j);
      let best: number;
      if (i === 0 && j === 0) best = 2 * d;
      else {
        best = Infinity;
        if (j > 0) best = Math.min(best, cur[j - 1] + d);
        if (i > 0) best = Math.min(best, prev[j] + d);
        if (i > 0 && j > 0) best = Math.min(best, prev[j - 1] + 2 * d);
      }
      cur[j] = best;
      if (best < rowMin) rowMin = best;
    }
    // Path cost never decreases and the normalizer is at most n + m, so a
    // row whose cheapest cell is already too costly cannot recover.
    if (rowMin / (n + m) > MATCH_THRESHOLD) return false;
    [prev, cur] = [cur, prev];
  }
  // prev holds the last example row; j + 1 is the matched suffix length.
  for (let j = minLen - 1; j < m; j++)
    if (prev[j] / (n + j + 1) <= MATCH_THRESHOLD) return true;
  return false;
}
