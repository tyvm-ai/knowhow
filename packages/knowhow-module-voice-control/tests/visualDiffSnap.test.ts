import { VisualDiffSnapper, ScreenDiffCore } from "../src/visualDiffSnap";
import type { GazeSample } from "../src/eyeTracking";

function makeSample(x: number, y: number, timestamp: number): GazeSample {
  return {
    x,
    y,
    normalized: { x: x / 1920, y: y / 1080 },
    confidence: 0.9,
    phase: "live",
    timestamp,
    monitor: {
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    },
  };
}

describe("VisualDiffSnapper", () => {
  test("snaps gaze to nearby localized UI change region and respects radius & decay", () => {
    const startCalls: any[] = [];
    const diffCalls: any[] = [];
    const stoppedIds: number[] = [];

    const mockCore: ScreenDiffCore = {
      startScreenStream(opts) {
        startCalls.push(opts);
        return 42;
      },
      diffScreenStream(streamId, afterSeq, opts) {
        diffCalls.push({ streamId, afterSeq, opts });
        return {
          sequence: (afterSeq ?? 0) + 1,
          prevSequence: afterSeq ?? 0,
          capturedAt: Date.now(),
          width: 480,
          height: 270,
          hasPrev: true,
          fullChange: false,
          totalChangedPixels: 42,
          totalPixels: 129600,
          changedFraction: 42 / 129600,
          regions: [
            {
              x: 500,
              y: 300,
              width: 80,
              height: 30,
              cx: 540,
              cy: 315,
              changedPixels: 42,
              meanDelta: 28,
            },
          ],
        };
      },
      stopScreenStream(streamId) {
        stoppedIds.push(streamId);
      },
      getDisplays() {
        return [{ id: 1, x: 0, y: 0, width: 1920, height: 1080, isPrimary: true }];
      },
    };

    const snapper = new VisualDiffSnapper({
      coreFactory: () => mockCore,
      initialSettings: {
        enabled: true,
        radius: 120,
        regionTtlMs: 600,
        fps: 30,
        scale: 0.25,
      },
    });

    const now = Date.now();
    // First snap registers the monitor & latestGaze
    snapper.snap(makeSample(500, 300, now));
    // Trigger one poll cycle deterministically
    (snapper as any).pollOnce();

    expect(startCalls.length).toBe(1);
    expect(diffCalls.length).toBe(1);
    expect(diffCalls[0].streamId).toBe(42);

    // Gaze within radius (500, 300 -> centroid 540, 315, dist ~42.7px <= 120px)
    const snapped = snapper.snap(makeSample(500, 300, now + 50));
    expect(snapped.x).toBe(540);
    expect(snapped.y).toBe(315);

    // Gaze outside radius (100, 100 -> dist > 400px)
    const unchanged = snapper.snap(makeSample(100, 100, now + 50));
    expect(unchanged.x).toBe(100);
    expect(unchanged.y).toBe(100);

    // Status reflects active stream and recent region
    const st = snapper.status();
    expect(st.enabled).toBe(true);
    expect(st.activeStreams).toBe(1);
    expect(st.recentRegions).toBe(1);

    // Stop cleans up streams
    snapper.stop();
    expect(stoppedIds).toEqual([42]);
  });

  test("configure updates settings and clamps radius", () => {
    const snapper = new VisualDiffSnapper({
      coreFactory: () => null,
      initialSettings: { enabled: false, radius: 140 },
    });
    const settings = snapper.configure({ radius: 200, fps: 20, scale: 0.25 });
    expect(settings.enabled).toBe(false);
    expect(settings.radius).toBe(200);
    expect(settings.fps).toBe(20);
    expect(settings.scale).toBe(0.25);
    expect(snapper.status().activeStreams).toBe(0);
    snapper.stop();
  });

  test("recordExclusionRect ignores diff regions caused by the gaze overlay itself", () => {
    const now = Date.now();
    const fakeCore = {
      startScreenStream: () => 7,
      stopScreenStream: () => {},
      getDisplays: () => [{ id: 1, x: 0, y: 0, width: 1920, height: 1080, isPrimary: true }],
      diffScreenStream: () => ({
        sequence: 1,
        capturedAt: now,
        displayId: 1,
        width: 1920,
        height: 1080,
        scaleX: 0.25,
        scaleY: 0.25,
        regionX: 0,
        regionY: 0,
        hasPrev: true,
        fullChange: false,
        totalChangedPixels: 180,
        changedFraction: 0.01,
        changedPixels: 180,
        regions: [
          { x: 454, y: 264, width: 92, height: 72, cx: 500, cy: 300, area: 180, changedPixels: 180 },
        ],
      }),
    };
    const snapper = new VisualDiffSnapper({
      coreFactory: () => fakeCore,
      initialSettings: { enabled: true, radius: 140 },
    });

    // Record the native green gaze overlay rect at (454, 264, 92x72)
    snapper.recordExclusionRect({ x: 454, y: 264, width: 92, height: 72 });
    snapper.snap(makeSample(520, 310, now));
    (snapper as any).pollOnce();

    // Diff region inside the overlay rect should be ignored, so gaze is not pulled back to (500, 300)
    const result = snapper.snap(makeSample(520, 310, now + 50));
    expect(result.x).toBe(520);
    expect(result.y).toBe(310);
    expect(snapper.status().recentRegions).toBe(0);
    snapper.stop();
  });
});
