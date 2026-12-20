import { EventEmitter } from "events";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eyeTrackingPage, eyeTrackingScript } from "../src/eyeTrackingPage";
import { startEyeTrackingServer, validModel } from "../src/eyeTracking";
import { SmartSnapService } from "../src/smartSnap";

const page = () => eyeTrackingPage() + eyeTrackingScript();
const load = () => {
  const p = page();
  const code = p.slice(p.indexOf("// ---- features"), p.indexOf("// ---- monitors ----"));
  const prelude = "const median=a=>{const v=[...a].sort((x,y)=>x-y);return v[v.length>>1]};let session=null;";
  return new Function(prelude + code + ";return {feature,poseFeatures,matrixRows,expand,vec,fitVariants,predict,applyBias,fitAffineRecenter};")();
};

// Row-major 4x4 used for JS/Python parity; the Python worker's pose_features() returns the same values for it.
const M = [[0.9, -0.1, 0.2, 1.5], [0.15, 0.95, -0.2, -2.5], [-0.25, 0.3, 0.92, -40], [0, 0, 0, 1]];
const PY_EXPECTED = [0.2674347114247677, 0.31521469975071104, 0.16514867741462683, 0.0375, -0.0625, -0.8];

describe("6-DoF head pose features", () => {
  test("pose math matches the Python worker and tolerates a missing matrix", () => {
    const api = load();
    api.poseFeatures(M).forEach((v: number, i: number) => expect(v).toBeCloseTo(PY_EXPECTED[i], 10));
    expect(api.poseFeatures(null)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(api.poseFeatures([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])).toEqual([0, 0, 0, 0, 0, 0]);
  });

  test("MediaPipe JS matrices are column-major and become the same row-major 4x4", () => {
    const api = load();
    const data: number[] = [];
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) data.push(M[r][c]);
    expect(api.matrixRows({ rows: 4, columns: 4, data })).toEqual(M);
    expect(api.matrixRows({ rows: 3, columns: 3, data: [] })).toBeNull();
    expect(api.matrixRows(undefined)).toBeNull();
  });

  test("feature vector is 19 long with pose last, 13 legacy values unchanged", () => {
    const api = load();
    const lm = Array.from({ length: 478 }, (_, i) => ({ x: 0.5 + (i % 7) * 0.01, y: 0.5 + (i % 5) * 0.01, z: (i % 3) * 0.01 }));
    const data: number[] = [];
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) data.push(M[r][c]);
    const f = api.feature(lm, { rows: 4, columns: 4, data });
    const legacy = api.feature(lm);
    expect(f).toHaveLength(19);
    expect(legacy).toHaveLength(19);
    expect(legacy.slice(13)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(f.slice(0, 13)).toEqual(legacy.slice(0, 13));
    f.slice(13).forEach((v: number, i: number) => expect(v).toBeCloseTo(PY_EXPECTED[i], 10));
  });

  const rowsOf = (n: number, withPose: boolean) => {
    let seed = 11;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const rows: any[] = [];
    for (let d = 0; d < 16; d++) {
      const tx = rnd() * 1920, ty = rnd() * 1080, yaw = (rnd() - 0.5) * 0.4;
      for (let k = 0; k < n; k++) {
        const ix = (tx - 900) / 20000 + (rnd() - 0.5) * 0.002, iy = (ty - 500) / 30000 + (rnd() - 0.5) * 0.002;
        const f = [ix, iy, ix, iy, 0, 0.3, 0, 0, yaw, 0, 0.5, 0.5, 0.15];
        rows.push({ c: [withPose ? f.concat([yaw, 0.01, 0, 0, 0, -0.8]) : f], x: tx + yaw * 400, y: ty, g: "d" + d });
      }
    }
    return rows;
  };

  test("rows with pose fit a 20-feature model; legacy and mixed rows fit the legacy 14-feature model", () => {
    const api = load();
    const full = api.fitVariants(rowsOf(8, true));
    expect(full["0"].mean).toHaveLength(20);
    const legacy = api.fitVariants(rowsOf(8, false));
    expect(legacy["0"].mean).toHaveLength(14);
    const mixed = api.fitVariants(rowsOf(8, true).slice(0, 60).concat(rowsOf(8, false).slice(60)));
    expect(mixed["0"].mean).toHaveLength(14);
    // Both predict from 19-long rows (a 14-feature model simply ignores raw 13..18).
    const probe = rowsOf(1, true)[0].c;
    for (const vs of [full, legacy]) {
      const p = api.predict({ version: 4, variants: vs }, probe, -1);
      expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
    }
  });

  test("a saved legacy 14-feature model keeps working and validating; 20-feature ones validate too", () => {
    const api = load();
    const ridge = (n: number) => ({ mean: Array(n).fill(0), std: Array(n).fill(1), wx: [100, ...Array(n).fill(0)], wy: [200, ...Array(n).fill(0)] });
    const legacy = { version: 4, variants: { "0": ridge(14) } };
    const upgraded = { version: 4, variants: { "0": ridge(20) } };
    const row = [Array(19).fill(0.1)];
    expect(api.predict(legacy, row, -1)).toMatchObject({ x: 100, y: 200 });
    expect(api.predict(upgraded, row, -1)).toMatchObject({ x: 100, y: 200 });
    expect(validModel(legacy)).toBe(true);
    expect(validModel(upgraded)).toBe(true);
    expect(validModel({ version: 4, variants: { "0": ridge(17) } })).toBe(false);
  });
});

describe("affine recenter", () => {
  const rect = { x: 0, y: 0, width: 1920, height: 1080 };
  const five = [[.5, .5], [.15, .15], [.85, .15], [.15, .85], [.85, .85]];

  test("pure offset gives identity linear part and the offset as translation", () => {
    const api = load();
    const pairs = five.map(([u, v]) => ({ tx: u * 1920, ty: v * 1080, px: u * 1920 - 60, py: v * 1080 + 40 }));
    const fit = api.fitAffineRecenter(pairs, rect);
    expect(fit.dx).toBeCloseTo(60);
    expect(fit.dy).toBeCloseTo(-40);
    expect(fit.affine.a).toBeCloseTo(1, 1);
    expect(fit.affine.d).toBeCloseTo(1, 1);
    pairs.forEach((q) => {
      const o = api.applyBias({ monitor: rect, ...fit }, { x: q.px, y: q.py });
      expect(Math.hypot(o.x - q.tx, o.y - q.ty)).toBeLessThan(3);
    });
  });

  test("scale error is corrected better by the affine than by the offset alone", () => {
    const api = load();
    const shrink = (t: number, size: number) => size / 2 + (t - size / 2) * 0.8;
    const pairs = five.map(([u, v]) => ({ tx: u * 1920, ty: v * 1080, px: shrink(u * 1920, 1920), py: shrink(v * 1080, 1080) }));
    const fit = api.fitAffineRecenter(pairs, rect);
    expect(fit.affine.a).toBeGreaterThan(1.05);
    const err = (b: any) => pairs.reduce((s, q) => { const o = api.applyBias(b, { x: q.px, y: q.py }); return s + Math.hypot(o.x - q.tx, o.y - q.ty); }, 0) / pairs.length;
    const affineErr = err({ monitor: rect, ...fit });
    const offsetErr = err({ monitor: rect, dx: fit.dx, dy: fit.dy });
    expect(affineErr).toBeLessThan(offsetErr / 2);
  });

  test("wild input is clamped and fewer than 3 pairs fall back to the offset", () => {
    const api = load();
    const wild = five.map(([u, v], i) => ({ tx: u * 1920, ty: v * 1080, px: i % 2 ? 0 : 1920, py: i % 2 ? 1080 : 0 }));
    const A = api.fitAffineRecenter(wild, rect).affine;
    expect(A.a).toBeGreaterThanOrEqual(0.5);
    expect(A.a).toBeLessThanOrEqual(1.5);
    expect(Math.abs(A.tx)).toBeLessThanOrEqual(800);
    const two = api.fitAffineRecenter([{ tx: 10, ty: 10, px: 0, py: 0 }, { tx: 30, ty: 10, px: 20, py: 0 }], rect);
    expect(two.affine).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: two.dx, ty: two.dy });
    expect(api.fitAffineRecenter([], rect)).toBeNull();
  });

  test("applyBias falls back to dx/dy without an affine, and the server validates the affine", () => {
    const api = load();
    expect(api.applyBias({ monitor: rect, dx: 7, dy: -3 }, { x: 100, y: 100 })).toMatchObject({ x: 107, y: 97 });
    const ridge = { mean: [], std: [], wx: [], wy: [] };
    const n = 14;
    const v = { mean: Array(n).fill(0), std: Array(n).fill(1), wx: Array(n + 1).fill(0), wy: Array(n + 1).fill(0) };
    void ridge;
    const withBias = (affine: unknown) => ({ version: 4, variants: { "0": v }, bias: [{ key: "k", monitor: rect, dx: 1, dy: 2, affine }] });
    expect(validModel(withBias({ a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 6 }))).toBe(true);
    expect(validModel(withBias(undefined))).toBe(true);
    expect(validModel(withBias({ a: 1, b: 0, c: 0, d: 1, tx: NaN, ty: 6 }))).toBe(false);
    expect(validModel(withBias({ a: 9, b: 0, c: 0, d: 1, tx: 5, ty: 6 }))).toBe(false);
  });
});

function fakeChild(reply: (line: string) => string | null | Promise<string | null>) {
  const child: any = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  child.stdin = Object.assign(new EventEmitter(), {
    write: (line: string) => { Promise.resolve(reply(line)).then((r) => { if (r !== null) child.stdout.emit("data", r + "\n"); }); return true; },
    end: () => undefined,
  });
  child.kill = jest.fn(() => child.emit("exit"));
  return child;
}

describe("SmartSnapService", () => {
  const snapped = { snapped: true, x: 50, y: 60, role: "AXButton", title: "OK", bounds: { x: 40, y: 50, width: 20, height: 20 } };
  const opts = (spawn: any, extra: any = {}) => ({ platform: "darwin", binaryPath: __filename, spawn, ...extra });

  test("returns a snapped element, serializes queries and reuses one persistent child", async () => {
    const lines: string[] = [];
    const spawn = jest.fn(() => fakeChild((l) => { lines.push(l.trim()); return JSON.stringify(snapped); }));
    const svc = new SmartSnapService(opts(spawn));
    const [a, b] = await Promise.all([svc.query(10, 20, 140), svc.query(11, 21, 90)]);
    expect(a).toMatchObject({ snapped: true, title: "OK" });
    expect(b.snapped).toBe(true);
    expect(lines).toEqual(["10 20 140", "11 21 90"]);
    expect(spawn).toHaveBeenCalledTimes(1);
    svc.close();
  });

  test("not-snapped, garbage and not-trusted replies never throw", async () => {
    const replies = [JSON.stringify({ snapped: false }), "not json", JSON.stringify({ snapped: false, error: "not-trusted" })];
    const svc = new SmartSnapService(opts(() => fakeChild(() => replies.shift()!)));
    expect((await svc.query(1, 1, 50)).snapped).toBe(false);
    expect((await svc.query(1, 1, 50)).snapped).toBe(false);
    expect((await svc.query(1, 1, 50)).snapped).toBe(false);
    expect(svc.status().error).toMatch(/Accessibility/);
    svc.close();
  });

  test("times out, restarts the helper, and a late reply never answers the next query", async () => {
    let n = 0;
    const children: any[] = [];
    const spawn = () => {
      const id = ++n;
      const c = fakeChild(async (l) => {
        if (id === 1) { await new Promise((r) => setTimeout(r, 120)); return JSON.stringify({ ...snapped, title: "LATE" }); }
        return JSON.stringify({ ...snapped, title: "FRESH" });
      });
      children.push(c);
      return c;
    };
    const svc = new SmartSnapService(opts(spawn, { timeoutMs: 30 }));
    expect((await svc.query(1, 1, 50)).snapped).toBe(false);
    const next = await svc.query(2, 2, 50);
    expect(next.title).toBe("FRESH");
    expect(children[0].kill).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 150));
    svc.close();
  });

  test("non-macOS, missing binary and spawn failure all resolve to not snapped", async () => {
    const spawn = jest.fn(() => fakeChild(() => JSON.stringify(snapped)));
    expect(await new SmartSnapService(opts(spawn, { platform: "linux" })).query(1, 1, 50)).toEqual({ snapped: false });
    expect(spawn).not.toHaveBeenCalled();
    expect(await new SmartSnapService({ platform: "darwin", binaryPath: "/nonexistent/snap", spawn }).query(1, 1, 50)).toEqual({ snapped: false });
    const boom = new SmartSnapService(opts(() => { throw new Error("nope"); }));
    expect(await boom.query(1, 1, 50)).toEqual({ snapped: false });
    expect(boom.status().available).toBe(false);
  });
});

describe("/api/smart-snap", () => {
  const start = async (cacheDir: string, smartSnapService?: any) => {
    const modelPath = join(cacheDir, "face.task");
    writeFileSync(modelPath, Buffer.alloc(1_000_001));
    const tracker = await startEyeTrackingServer({ port: 0, open: false, modelPath, cacheDir, worker: false, tokenFilePath: null, smartSnapService });
    const call = (path: string, init: RequestInit = {}, auth = true) =>
      fetch(`${tracker.url}${path}`, { ...init, headers: { ...(auth ? { authorization: `Bearer ${tracker.authToken}` } : {}), "content-type": "application/json" } });
    return { tracker, call };
  };
  const gaze = { x: 100, y: 100, normalized: { x: 0.1, y: 0.1 }, confidence: 1, phase: "live", monitor: { x: 0, y: 0, width: 1000, height: 1000 }, timestamp: 1 };

  test("defaults, auth, validation, persistence to settings.json and close() shutting the helper down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "knowhow-snap-"));
    const close = jest.fn();
    const { tracker, call } = await start(dir, { query: async () => ({ snapped: false }), close });
    try {
      expect((await call("api/smart-snap", {}, false)).status).toBe(401);
      expect(await (await call("api/smart-snap")).json()).toMatchObject({ enabled: false, radius: 140 });
      expect((await call("api/smart-snap", { method: "POST", body: JSON.stringify({ enabled: "yes" }) })).status).toBe(400);
      expect((await call("api/smart-snap", { method: "POST", body: JSON.stringify({}) })).status).toBe(400);
      const ok = await call("api/smart-snap", { method: "POST", body: JSON.stringify({ enabled: true, radius: 9999 }) });
      expect(await ok.json()).toMatchObject({ enabled: true, radius: 400 });
      expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).smartSnap).toEqual({ enabled: true, radius: 400 });
    } finally {
      await tracker.close();
    }
    expect(close).toHaveBeenCalled();
    // A new server on the same cache dir loads the saved settings.
    const again = await start(dir, { query: async () => ({ snapped: false }), close: () => undefined });
    try {
      expect(await (await again.call("api/smart-snap")).json()).toMatchObject({ enabled: true, radius: 400 });
    } finally {
      await again.tracker.close();
    }
  });

  test("when enabled, worker gaze is snapped without blocking, raw coordinates are kept; disabled adds no fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "knowhow-snap-"));
    const query = jest.fn(async () => ({ snapped: true, x: 130, y: 120, role: "AXButton", title: "Send", bounds: { x: 110, y: 100, width: 40, height: 40 } }));
    const { tracker, call } = await start(dir, { query, close: () => undefined });
    const post = (b: unknown) => call("api/gaze", { method: "POST", body: JSON.stringify(b) });
    try {
      await post(gaze);
      expect(tracker.getLatest()).toEqual(gaze);
      expect(query).not.toHaveBeenCalled();
      await call("api/smart-snap", { method: "POST", body: JSON.stringify({ enabled: true, radius: 100 }) });
      await post(gaze); // starts the async query, replies immediately with the unsnapped sample
      expect(tracker.getLatest()).toMatchObject({ x: 100, y: 100, rawX: 100, rawY: 100, snapped: false });
      await new Promise((r) => setTimeout(r, 80));
      await post({ ...gaze, x: 101, y: 101 });
      expect(query).toHaveBeenCalledWith(100, 100, 100);
      expect(tracker.getLatest()).toMatchObject({ x: 130, y: 120, rawX: 101, rawY: 101, snapped: true, snappedElement: { role: "AXButton", title: "Send" } });
      expect(await (await call("api/smart-snap")).json()).toMatchObject({ snapped: true, element: { title: "Send" } });
      // Page-sourced samples are never snapped.
      await post({ ...gaze, source: "page" });
      expect(tracker.getLatest()).toEqual({ ...gaze, source: "page" });
    } finally {
      await tracker.close();
    }
  });
});
