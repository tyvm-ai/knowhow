import {
  feature,
  recordedMatch,
  validateRecording,
} from "../src/gestureRecording";

const hand = (dx = 0, dy = 0, spread = 1) =>
  Array.from({ length: 21 }, (_, i) => ({
    x: 0.4 + dx + Math.cos(i) * 0.05 * spread * (i ? 1 : 0),
    y: 0.5 + dy - (i ? 0.02 + 0.004 * i * spread : 0) + (i === 17 ? 0.02 : 0),
  }));

// Slowly varying synthetic gesture: a hand sweeping right while spreading.
const gesture = (frames: number) =>
  Array.from({ length: frames }, (_, k) => {
    const t = k / (frames - 1);
    return feature(hand(t * 0.4, t * 0.2, 0.3 + 2.5 * t), 4 / 3);
  });
const resample = (seq: number[][], n: number) =>
  Array.from({ length: n }, (_, k) =>
    seq[Math.round((k * (seq.length - 1)) / (n - 1))]
  );
const idle = () => Array.from({ length: 20 }, () => feature(hand(0, 0.3, 0.2), 4 / 3));

describe("feature", () => {
  it("returns 21 finite numbers and accounts for aspect", () => {
    const f = feature(hand(), 2);
    expect(f).toHaveLength(21);
    expect(f.every(Number.isFinite)).toBe(true);
    expect(feature(hand(), 1)[0]).toBeCloseTo(f[0] / 2);
  });

  it("is invariant to translation of the hand relative to the wrist", () => {
    const a = feature(hand(0, 0), 1);
    const b = feature(hand(0.1, 0.1), 1);
    expect(b.slice(3)).toEqual(a.slice(3).map((v, i) => expect.closeTo(v, 8)));
    expect(b[0]).toBeGreaterThan(a[0]);
  });

  it("rejects malformed input", () => {
    expect(() => feature(hand().slice(1), 1)).toThrow();
    expect(() => feature(hand(), 0)).toThrow();
    expect(() => feature(hand(), NaN)).toThrow();
    expect(() => feature(hand().map(() => ({ x: 0.5, y: 0.5 })), 1)).toThrow();
    const bad = hand();
    bad[3] = { x: NaN, y: 0 };
    expect(() => feature(bad, 1)).toThrow();
  });
});

describe("validateRecording", () => {
  const frames = (n: number, dim = 21, v = 0) =>
    Array.from({ length: n }, () => new Array(dim).fill(v));

  it("accepts one or two hands and 6..40 frames", () => {
    expect(() => validateRecording(frames(6))).not.toThrow();
    expect(() => validateRecording(frames(40, 42))).not.toThrow();
  });

  it("rejects bad lengths, dimensions and bounds", () => {
    expect(() => validateRecording(frames(5))).toThrow();
    expect(() => validateRecording(frames(41))).toThrow();
    expect(() => validateRecording(frames(10, 20))).toThrow();
    expect(() => validateRecording(frames(10, 63))).toThrow();
    const mixed = frames(10);
    mixed[4] = new Array(42).fill(0);
    expect(() => validateRecording(mixed)).toThrow();
    expect(() => validateRecording(frames(10, 21, 1e6))).toThrow();
    expect(() => validateRecording(frames(10, 21, NaN))).toThrow();
    expect(() => validateRecording(null as any)).toThrow();
  });
});

describe("recordedMatch", () => {
  const example = gesture(20);

  it("matches the gesture at the end of history after idle frames", () => {
    expect(recordedMatch(example, [...idle(), ...example])).toBe(true);
  });

  it("matches faster and slower performances", () => {
    expect(recordedMatch(example, [...idle(), ...resample(example, 12)])).toBe(true);
    expect(recordedMatch(example, [...idle(), ...resample(example, 35)])).toBe(true);
  });

  it("only considers the recent suffix", () => {
    expect(recordedMatch(example, [...example, ...idle()])).toBe(false);
  });

  it("does not match unrelated, reversed or too-short history", () => {
    expect(recordedMatch(example, idle())).toBe(false);
    expect(recordedMatch(example, [...idle(), ...[...example].reverse()])).toBe(false);
    expect(recordedMatch(example, example.slice(-5))).toBe(false);
    expect(recordedMatch(example, [])).toBe(false);
  });

  it("rejects mismatched dimensions and invalid examples", () => {
    const two = example.map((f) => [...f, ...f]);
    expect(recordedMatch(two, example)).toBe(false);
    expect(recordedMatch(example, two)).toBe(false);
    expect(recordedMatch(example.slice(0, 3), example)).toBe(false);
    expect(recordedMatch(example, [...example.slice(0, 10), [1, 2]])).toBe(false);
  });

  it("supports two-hand recordings and truncates history to 64 frames", () => {
    const two = example.map((f, i) => [...f, ...example[example.length - 1 - i]]);
    const long = Array.from({ length: 100 }, () => two[0]);
    expect(recordedMatch(two, [...long, ...two])).toBe(true);
    expect(recordedMatch(two, [...two, ...long.slice(0, 30)])).toBe(false);
    // Frames older than the newest 64 are ignored, even malformed ones.
    const old = Array.from({ length: 36 }, () => [1]);
    expect(recordedMatch(two, [...old, ...long.slice(0, 44), ...two])).toBe(true);
    expect(recordedMatch(two, [...old, ...long.slice(0, 43), ...two])).toBe(false);
  });

  it("stays fast at maximum sizes", () => {
    const big = Array.from({ length: 40 }, (_, k) => new Array(42).fill(k / 40));
    const hist = Array.from({ length: 64 }, () => new Array(42).fill(5));
    const start = Date.now();
    for (let i = 0; i < 200; i++) recordedMatch(big, hist);
    const near = Array.from({ length: 64 }, (_, k) => new Array(42).fill((k % 40) / 40));
    for (let i = 0; i < 200; i++) recordedMatch(big, near);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
