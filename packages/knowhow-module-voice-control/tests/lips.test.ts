import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createLipsTracker, mouthMetrics, parseLipsFrame } from "../src/lips";
import { startEyeTrackingServer } from "../src/eyeTracking";

describe("lips (native mouth activity)", () => {
  const face = (gap: number) => {
    const l = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
    l[234] = { x: 0.2, y: 0.5 }; l[454] = { x: 0.8, y: 0.5 };
    l[61] = { x: 0.4, y: 0.7 }; l[291] = { x: 0.6, y: 0.7 };
    l[13] = { x: 0.5, y: 0.7 }; l[14] = { x: 0.5, y: 0.7 + gap };
    return l;
  };

  test("mouthMetrics is scale free and rejects partial faces", () => {
    expect(mouthMetrics(face(0.02))).toEqual({ present: true, open: expect.closeTo(0.1, 5), width: expect.closeTo(1 / 3, 5) });
    expect(mouthMetrics(face(0).slice(0, 100))).toBeNull();
    expect(mouthMetrics(null)).toBeNull();
  });

  test("parseLipsFrame accepts only numeric frames", () => {
    expect(parseLipsFrame({ present: false })).toEqual({ present: false, open: 0, width: 0 });
    expect(parseLipsFrame({ present: true, open: 0.1, width: 0.3 })).toEqual({ present: true, open: 0.1, width: 0.3 });
    expect(parseLipsFrame({ present: true, open: "x", width: 0.3 })).toBeUndefined();
    expect(parseLipsFrame({ present: true, open: 9, width: 0.3 })).toBeUndefined();
    expect(parseLipsFrame("image")).toBeUndefined();
  });

  test("tracks recent activity, history, staleness and idle", () => {
    let t = 1_000_000;
    const tracker = createLipsTracker({ now: () => t });
    expect(tracker.status()).toMatchObject({ enabled: true, running: false, recentActivity: false, lastActivityAt: null, activityTimes: [] });
    tracker.push({ present: true, open: 0.02, width: 0.3 });
    t += 50;
    expect(tracker.push({ present: true, open: 0.02, width: 0.3 }).recentActivity).toBe(false);
    t += 50;
    const s = tracker.push({ present: true, open: 0.15, width: 0.3 });
    expect(s).toMatchObject({ recentActivity: true, active: true, state: "moving", lastActivityAt: t, activityTimes: [t] });
    t += 1000;
    expect(tracker.status()).toMatchObject({ recentActivity: true, msSinceActivity: 1000 });
    expect(tracker.status(500).recentActivity).toBe(false);
    t += 600;
    for (let i = 0; i < 6; i++) { tracker.push({ present: true, open: 0.15, width: 0.3 }); t += 50; } // held open: smoothed activity decays
    t += 1500;
    tracker.push({ present: true, open: 0.15, width: 0.3 });
    expect(tracker.status()).toMatchObject({ recentActivity: false, state: "open", running: true });
    t += 31_000;
    expect(tracker.status()).toMatchObject({ running: false, activityTimes: [], state: "idle" });
  });

  test("a missing face never counts as activity; disabled tracker stays silent", () => {
    const tracker = createLipsTracker({ now: () => 5 });
    tracker.push({ present: true, open: 0.02, width: 0.3 });
    expect(tracker.push({ present: false, open: 0, width: 0 })).toMatchObject({ present: false, recentActivity: false });
    const off = createLipsTracker({ enabled: false });
    expect(off.push({ present: true, open: 1, width: 1 })).toMatchObject({ enabled: false, running: false, frames: 0 });
  });

  test("hub serves /api/lips and the mouth routes with eyes disabled (no calibration)", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "knowhow-lips-"));
    const modelPath = join(cacheDir, "face.task");
    writeFileSync(modelPath, Buffer.alloc(1_000_001));
    const tracker = await startEyeTrackingServer({ port: 0, open: false, modelPath, cacheDir, worker: false, tokenFilePath: null, eyes: false });
    const auth = { authorization: `Bearer ${tracker.authToken}` };
    const post = (body: unknown) => fetch(`${tracker.url}api/lips?source=worker`, { method: "POST", headers: auth, body: JSON.stringify(body) });
    try {
      expect((await fetch(`${tracker.url}api/lips`)).status).toBe(401);
      const idle = await (await fetch(`${tracker.url}api/lips`, { headers: auth })).json();
      expect(idle).toMatchObject({ enabled: true, running: false, recentActivity: false, lastActivityAt: null });
      expect((await post({ present: true, open: 0.02, width: 0.3 })).status).toBe(200);
      expect((await post({ present: true, open: 0.2, width: 0.3 })).status).toBe(200);
      expect((await post({ image: "AAAA" })).status).toBe(400);
      const live = await (await fetch(`${tracker.url}api/lips?withinMs=1000`, { headers: auth })).json();
      expect(live).toMatchObject({ running: true, recentActivity: true, withinMs: 1000, state: "moving" });
      expect(live.activityTimes).toHaveLength(1);
      expect(tracker.getLips().recentActivity).toBe(true);
      const page = await fetch(`${tracker.url}mouth`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect((await fetch(`${tracker.url}mouth.js`)).headers.get("content-type")).toContain("javascript");
    } finally {
      await tracker.close();
    }
  });

  test("lips can be disabled in the hub", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "knowhow-lips-off-"));
    const modelPath = join(cacheDir, "face.task");
    writeFileSync(modelPath, Buffer.alloc(1_000_001));
    const tracker = await startEyeTrackingServer({ port: 0, open: false, modelPath, cacheDir, worker: false, tokenFilePath: null, eyes: false, lips: false });
    try {
      const auth = { authorization: `Bearer ${tracker.authToken}` };
      expect((await fetch(`${tracker.url}api/lips`, { headers: auth }).then((r) => r.json()))).toMatchObject({ enabled: false, running: false });
      expect((await fetch(`${tracker.url}api/lips`, { method: "POST", headers: auth, body: JSON.stringify({ present: false }) })).status).toBe(204);
    } finally {
      await tracker.close();
    }
  });
});
