import { handLibrary } from "../src/handShapes";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Move three fingers about a stationary wrist in the mirrored preview.
function flick(dx: number, x = 0.5, dy = 0, tips = [8, 12, 16]) {
  const world = Array.from({ length: 21 }, (_, i) => ({
    x: 0,
    y: -i * 0.01,
    z: 0,
  }));
  const image = world.map((p, i) => ({
    x: x - (tips.includes(i) ? dx : 0),
    y: 0.6 + p.y + (tips.includes(i) ? dy : 0),
  }));
  return { hands: [world], image: [image] };
}
test.each([-1, 1])(
  "learns mirrored flick %i, generalizes from another start and rejects reverse",
  (sign) => {
    jest.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "flick-"));
    try {
      const lib = handLibrary(join(dir, "shapes.json"));
      const run = (s: number, x: number) =>
        Array.from({ length: 10 }, (_, i) => {
          jest.advanceTimersByTime(75);
          return lib.frame(
            flick(s * Math.min(0.15, Math.max(0, (i - 3) * 0.05)), x)
          );
        });
      const name = "My custom flick";
      const timestamps = run(sign, 0.35).map((f) => f.timestamp);
      const result = lib.edit({ type: "demo", timestamps, name }, false);
      expect(result.custom[0].motion).toEqual(
        sign < 0 ? "Swipe left" : "Swipe right"
      );
      expect(
        run(sign, 0.65)
          .flatMap((f) => f.events)
          .filter((e) => e.name === name)
      ).toHaveLength(1);
      jest.advanceTimersByTime(600);
      expect(run(-sign, 0.65).flatMap((f) => f.active)).not.toContain(name);
    } finally {
      jest.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
test("vertical motion, jitter and a single finger are not flicks", () => {
  const lib = handLibrary("missing-flick-library.json");
  for (const frame of [
    flick(0),
    flick(0.01),
    flick(0.02),
    flick(0.2, 0.5, 0, [8]),
    flick(0.01, 0.5, 0.2),
  ])
    expect(lib.frame(frame).active.join()).not.toMatch(/Swipe/);
});

test.each([-1, 1])(
  "whole-hand swipe %i fires once through return, not slow drift",
  (sign) => {
    jest.useFakeTimers();
    try {
      const lib = handLibrary("missing-flick-library.json");
      const step = (x: number) => {
        jest.advanceTimersByTime(75);
        return lib
          .frame(flick(0, 0.5 - sign * x))
          .active.filter((n) => n.startsWith("Swipe"));
      };
      expect(
        [0, 0, 0, 0.08, 0.16, 0.24, 0.16, 0.08, 0, 0].flatMap(step)
      ).toEqual([sign < 0 ? "Swipe left" : "Swipe right"]);
      jest.advanceTimersByTime(2000);
      expect(
        Array.from({ length: 30 }, (_, i) => i * 0.01).flatMap(step)
      ).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  }
);
