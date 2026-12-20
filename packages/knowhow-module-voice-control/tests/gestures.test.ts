import { engine, Shape } from "../src/gestures";
import { handLibrary } from "../src/handShapes";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const palm = (x: number) =>
  Array.from({ length: 21 }, (_, i) => ({ x, y: 0.8 - i * 0.01, z: 0 }));
function simulate(rules: Shape[] = []) {
  const e = engine();
  let time = 10000;
  return (
    poses: string[],
    image = poses.map((_, i) => palm(0.25 + i * 0.5)),
    dt = 80
  ) =>
    e.frame(
      poses.map((name) => ({ name, mask: "11111", confidence: 0.9 })),
      image,
      [],
      1,
      rules,
      (time += dt)
    );
}
test("hand identity follows wrists through reordering, waving together and loss", () => {
  const frame = simulate([
    { type: "compound", name: "Both", hands: ["Wave", "Wave"] },
  ]);
  const wave = (x: number, reverse = false) => {
    const p = [palm(0.2 + x), palm(0.7 + x)];
    return frame(["Open palm", "Open palm"], reverse ? p.reverse() : p);
  };
  const ids = wave(0).hands.map((h) => h.id);
  expect(wave(0.12, true).hands.map((h) => h.id)).toEqual(ids.reverse());
  expect(wave(0).active).not.toContain("Double wave");
  const match = wave(0.12);
  expect(match.active).toEqual(expect.arrayContaining(["Double wave", "Both"]));
  expect(wave(0.12).events).toHaveLength(0);
  expect(frame(["Open palm"], [palm(0.2)], 600).active).not.toContain("Wave");
});
test.each([1, -1])(
  "mirrored fingertip circle %i, pose-qualified motion",
  (direction) => {
    const motion =
      direction === 1 ? "Circle clockwise" : "Circle counterclockwise";
    const frame = simulate([
      { type: "motion", pose: "Point", motion, name: "Dial" },
    ]);
    const events: string[] = [];
    for (let i = 0; i <= 16; i++) {
      const p = palm(0.5),
        a = (direction * i * Math.PI) / 8;
      p[8] = { x: 0.5 - 0.1 * Math.cos(a), y: 0.6 + 0.1 * Math.sin(a), z: 0 };
      events.push(...frame(["Point"], [p]).events.map((e) => e.name));
    }
    expect(events).toContain(motion);
    expect(events).toContain("Dial");
  }
);
test("pose debounce and sequence deadline", () => {
  const frame = simulate([
    { type: "sequence", steps: ["Point", "Fist"], name: "Test", withinMs: 300 },
  ]);
  frame(["Point"]);
  expect(frame(["Fist"]).active).toContain("Point");
  expect(frame(["Fist"]).active).toContain("Test");
  frame(["Point"]);
  frame(["Point"]);
  frame(["Fist"], undefined, 260);
  expect(frame(["Fist"]).active).not.toContain("Test");
});
test("persistent examples, bounded history, validated names and dependencies", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-"));
  try {
    const path = join(dir, "library.json"),
      lib = handLibrary(path);
    lib.frame({ hands: [palm(0.45)] });
    expect(lib.history()[0].hands[0].position.x).toBeCloseTo(0.55);
    for (let i = 0; i < 2; i++) lib.edit({ name: "Demo", hand: 0 }, false);
    lib.edit(
      { name: "Pair", type: "compound", hands: ["Demo", "Fist"] },
      false
    );
    expect(() => lib.edit({ name: "Demo" }, true)).toThrow(/dependent/);
    expect(() =>
      lib.edit(
        { name: "No", type: "sequence", steps: ["Pair", "Missing"] },
        false
      )
    ).toThrow();
    expect(handLibrary(path).library().custom[1].examples).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
