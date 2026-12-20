import { inferDemo } from "../src/demonstration";
import { handLibrary } from "../src/handShapes";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const hand = (id: number, name: string, x = 0) => ({
  id,
  name,
  template: [1],
  feature: [x, 0, 0.2, ...Array(18).fill(0)],
});
const demo = (fn: (i: number) => ReturnType<typeof hand>[]) =>
  inferDemo(
    "Example",
    Array.from({ length: 12 }, (_, i) => ({
      timestamp: i * 90,
      hands: fn(i),
      active: [],
    })),
    []
  );

test("ignores a transient extra hand and chooses a pose", () => {
  expect(
    demo((i) =>
      i === 2 ? [hand(2, "Point"), hand(1, "Unknown")] : [hand(1, "Unknown")]
    )
  ).toEqual({ name: "Example", template: [1] });
});
test("distinguishes a pair from coordinated movement despite order changes", () => {
  const pair = (i: number, x: number) => {
    const hands = [hand(1, "Fist"), hand(2, "Point", x)];
    return i % 2 ? hands.reverse() : hands;
  };
  expect(demo((i) => pair(i, 0)).hands).toEqual(["Fist", "Point"]);
  expect(demo((i) => pair(i, i * 0.03)).frames[0]).toHaveLength(42);
  expect(demo((i) => [hand(1, "Point", i * 0.03)]).frames[0]).toHaveLength(21);
});
test("infers a sequence from sustained labels and ignores short transitions", () => {
  expect(
    demo((i) => [hand(1, i < 5 ? "Fist" : i < 7 ? "Four" : "Point")]).steps
  ).toEqual(["Fist", "Point"]);
  expect(() => demo(() => [])).toThrow(/visible/);
});
test("saves the inferred template using recent server samples", () => {
  const dir = mkdtempSync(join(tmpdir(), "demo-"));
  const file = join(dir, "library.json");
  const lib = handLibrary(file);
  const points = Array.from({ length: 21 }, (_, i) => ({
    x: i / 100,
    y: 0,
    z: 0,
  }));
  jest.useFakeTimers();
  try {
    const timestamps = Array.from({ length: 10 }, () => {
      jest.advanceTimersByTime(90);
      return lib.frame({ hands: [points] }).timestamp;
    });
    lib.edit({ type: "demo", name: "Example", timestamps }, false);
    expect(handLibrary(file).library().custom[0].template).toHaveLength(91);
  } finally {
    jest.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
