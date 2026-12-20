import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { handLibrary } from "../src/handShapes";
import { summarizeHandHistory } from "../src/handContext";

const at = (x: number, y: number) => ({ x, y, z: 0, visibility: 1 });
function pose(dx = 0) {
  const p = Array.from({ length: 33 }, () => at(0.5 + dx, 0.6));
  p[11] = at(0.65 + dx, 0.4);
  p[12] = at(0.35 + dx, 0.4);
  p[0] = at(0.5 + dx, 0.22);
  p[9] = p[10] = at(0.5 + dx, 0.25);
  return p;
}
let dir: string, file: string, lib: ReturnType<typeof handLibrary>;
beforeEach(() => {
  jest.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), "pose-"));
  file = join(dir, "gestures.json");
  lib = handLibrary(file);
});
afterEach(() => {
  jest.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});
function record(
  name: string,
  input: (i: number) => Parameters<typeof lib.frame>[0]
) {
  const timestamps = Array.from({ length: 12 }, (_, i) => {
    jest.advanceTimersByTime(90);
    return lib.frame(input(i)).timestamp;
  });
  return lib.edit({ name, type: "demo", timestamps }, false).custom[0];
}
test("learns body alone and emits once, expires stale live state and feeds voice context", () => {
  const input = { hands: [], body: pose() };
  expect(record("Stand", () => input).type).toBe("body");
  lib = handLibrary(file);
  for (let i = 0; i < 10; i++) lib.frame({ hands: [], body: pose(0.12) });
  expect(lib.live().active).toContain("Stand");
  expect(lib.live().events).toHaveLength(1);
  expect(
    summarizeHandHistory(lib.history(), { endedAt: Date.now() }, "hub")
  ).toContain("Stand");
  jest.advanceTimersByTime(1100);
  expect(lib.live().active).toEqual([]);
  expect(lib.live().body).toBeUndefined();
  expect(lib.frame({ hands: [] }).active).toEqual([]);
});
test("body trajectory rejects a stationary leg, then matches the learned motion", () => {
  const kick = (i: number) => {
    const body = pose();
    body[27] = at(0.5, 0.8 - i * 0.04);
    return { hands: [], body };
  };
  record("Kick", kick);
  for (let i = 0; i < 15; i++)
    expect(lib.frame(kick(0)).active).not.toContain("Kick");
  for (let i = 0; i < 12; i++) lib.frame(kick(i));
  expect(lib.live().active).toContain("Kick");
});
test("same hand shape is distinguished by location after translation", () => {
  const sample = (y: number, dx = 0) => ({
    body: pose(dx),
    hands: [
      Array.from({ length: 21 }, (_, i) => at(0.5 + dx + (i - 4) * 0.005, y)),
    ],
  });
  expect(record("High", () => sample(0.17)).type).toBe("body");
  expect(record("High", () => sample(0.17)).bodyExamples).toHaveLength(2);
  for (let i = 0; i < 12; i++) {
    const result = lib.frame(sample(0.27));
    expect(result.hands[0].location).toBe("chin");
    expect(result.active).not.toContain("High");
  }
  for (let i = 0; i < 12; i++) lib.frame(sample(0.17, 0.1));
  expect(lib.live().active).toContain("High");
  expect(lib.live().hands[0].location).toBe("forehead");
});
test("rejects malformed points and forged templates, skips uncertain shoulders", () => {
  expect(() => lib.frame({ hands: [], body: [at(0, 0)] })).toThrow(/pose/);
  const body = pose();
  body[11].visibility = 0.1;
  expect(lib.frame({ hands: [], body }).posture).toBeUndefined();
  expect(() =>
    lib.edit({ type: "body", name: "Fake", bodyExamples: [[]] }, false)
  ).toThrow();
});
