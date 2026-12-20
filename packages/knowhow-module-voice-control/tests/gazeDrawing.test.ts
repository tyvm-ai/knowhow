import {
  buildGazeDrawingContext,
  normalizeDisplays,
  parseDrawingOverride,
  resolveDrawingDisplay,
} from "../src/gazeDrawing";
import type { GazeSample } from "../src/eyeTracking";

const LEFT = { x: -1920, y: 0, width: 1920, height: 1080 };
const MAIN = { x: 0, y: 0, width: 2560, height: 1440 };
const RIGHT = { x: 2560, y: 0, width: 1920, height: 1080 };
// Deliberately unsorted, mixed shapes (computer-use bounds / overlay rect / CG main).
const RAW = [
  { id: 2, bounds: RIGHT, primary: false },
  { id: 1, ...MAIN, isPrimary: true },
  { id: 3, bounds: LEFT, primary: false, name: "Side" },
];
const sample = (x: number, y: number, monitor?: any): GazeSample => ({
  x, y, normalized: { x: 0.5, y: 0.5 }, confidence: 0.9, phase: "fixation",
  monitor: monitor ?? MAIN, timestamp: 1000,
});

describe("normalizeDisplays", () => {
  test("sorts left→right, 1-based, keeps identity, dedupes, skips junk", () => {
    const d = normalizeDisplays([...RAW, { id: 9, bounds: LEFT }, null, { x: 1 }], [MAIN]);
    expect(d.map(x => [x.index, x.x])).toEqual([[1, -1920], [2, 0], [3, 2560]]);
    expect(d[0]).toMatchObject({ id: 3, name: "Side" });
    expect(d[1].primary).toBe(true);
  });
  test("non-arrays yield only the extra rects", () => {
    expect(normalizeDisplays(undefined, [MAIN])).toHaveLength(1);
    expect(normalizeDisplays(undefined)).toEqual([]);
  });
});

describe("parseDrawingOverride", () => {
  test.each([
    ["draw a circle on the left monitor", "left"],
    ["put it on my right screen", "right"],
    ["on the monitor on the left", "left"],
    ["show it on the rightmost display", "right"],
    ["draw it on the other monitor", "other"],
    ["draw it on the other one", "other"],
    ["use another screen", "other"],
  ])("%s → %s", (text, expected) => expect(parseDrawingOverride(text)).toBe(expected));

  test.each([
    "draw a circle here",
    "turn left at the corner",
    "draw an arrow pointing right",
    "move the left window",
    "draw on the left monitor and the right monitor",
  ])("no override: %s", text => expect(parseDrawingOverride(text)).toBeUndefined());
});

describe("resolveDrawingDisplay", () => {
  const displays = normalizeDisplays(RAW);
  test("defaults to the gaze monitor", () => {
    expect(resolveDrawingDisplay(sample(3000, 200, RIGHT), displays)).toMatchObject({ index: 3 });
  });
  test("falls back to point containment when the tracker monitor is inconsistent", () => {
    expect(resolveDrawingDisplay(sample(-100, 50, MAIN), displays)).toMatchObject({ index: 1 });
  });
  test("left/right pick the extreme displays regardless of gaze", () => {
    expect(resolveDrawingDisplay(sample(100, 100), displays, "left")?.index).toBe(1);
    expect(resolveDrawingDisplay(sample(100, 100), displays, "right")?.index).toBe(3);
    expect(resolveDrawingDisplay(undefined, displays, "right")?.index).toBe(3);
  });
  test("other picks the nearest display that is not the gazed one", () => {
    expect(resolveDrawingDisplay(sample(100, 100), displays, "other")?.index).not.toBe(2);
    expect(resolveDrawingDisplay(sample(-500, 100, LEFT), displays, "other")?.index).toBe(2);
  });
  test("other and default are unresolved without gaze", () => {
    expect(resolveDrawingDisplay(undefined, displays, "other")).toBeUndefined();
    expect(resolveDrawingDisplay(undefined, displays)).toBeUndefined();
  });
});

describe("buildGazeDrawingContext", () => {
  test("is empty with neither gaze nor an override (unchanged behavior)", () => {
    expect(buildGazeDrawingContext("draw a star", undefined, RAW)).toBe("");
  });
  test("default names point, monitor bounds and identity", () => {
    const out = buildGazeDrawingContext("draw a star", sample(3000.4, 200, RIGHT), RAW, 1250);
    expect(out).toContain("Gaze point: x=3000 y=200");
    expect(out).toContain("age=250ms");
    expect(out).toContain("monitor 3 of 3 (id 2; global bounds x=2560 y=0 width=1920 height=1080)");
    expect(out).toContain("Drawing default: place any requested drawing on the gaze monitor");
  });
  test("explicit left override beats gaze", () => {
    const out = buildGazeDrawingContext("draw a star on the left monitor", sample(3000, 200, RIGHT), RAW);
    expect(out).toContain("Gaze monitor: monitor 3");
    expect(out).toContain('explicitly said "left" monitor → monitor 1 of 3 (id 3, Side; global bounds x=-1920');
    expect(out).not.toContain("Drawing default");
  });
  test("override works without gaze and says so", () => {
    const out = buildGazeDrawingContext("on the right screen please", undefined, RAW);
    expect(out).toContain("Gaze: unavailable");
    expect(out).toContain('"right" monitor → monitor 3 of 3');
  });
  test("other without gaze asks for a lookup instead of guessing", () => {
    const out = buildGazeDrawingContext("draw it on the other monitor", undefined, RAW);
    expect(out).toContain("cannot be resolved");
  });
  test("uses the tracker monitor when no display list is available", () => {
    const out = buildGazeDrawingContext("draw", sample(10, 10, MAIN), undefined);
    expect(out).toContain("monitor 1 of 1");
  });
});
