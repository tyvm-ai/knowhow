import { volumeDrag } from "../src/handVolume";

test("volume drag requires a hold, ignores jitter and releases on stale frames or identity change", () => {
  const drag = volumeDrag("Pinch", "y", false);
  const move = (timestamp: number, y: number, id = 1, now = timestamp) =>
    drag(
      {
        timestamp,
        hands: [{ id, name: "Pinch", position: { x: 0.5, y } }],
        active: [],
        events: [],
      },
      now
    );
  expect(move(100, 0.5)).toBeNull();
  expect(move(300, 0.5)).toBeNull();
  expect(move(500, 0.51)).toBe(0);
  expect(move(600, 0.4)).toBe(15);
  expect(move(700, 0.6)).toBe(-15);
  expect(move(800, 0.6, 2)).toBeNull();
  expect(move(900, 0.6, 2, 1500)).toBeNull();
});
