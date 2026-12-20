import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createServer } from "http";
import type { AutomationExtensionContext } from "@tyvm/knowhow-module-computer-use";
import { HandsClient } from "../src/hands";
import { createHandsApi, handsExtension } from "../src/extensions";
import { gestureFeed, gestureScript } from "../src/gazeOverlay";
import { startEyeTrackingServer, HANDS_BODY_LIMIT } from "../src/eyeTracking";

function makeCtx() {
  const disposers: Array<() => void | Promise<void>> = [];
  const abort = new AbortController();
  const ctx = {
    automationName: "t", dryRun: false, signal: abort.signal, isPaused: () => false,
    log: jest.fn(), onDispose: (fn: any) => { disposers.push(fn); }, sdk: {},
  } as unknown as AutomationExtensionContext;
  return { ctx, dispose: () => Promise.all(disposers.map((d) => d())) };
}

function fakeFetch(handler: (url: string, init?: any) => { ok?: boolean; json?: unknown }) {
  const calls: Array<{ url: string; init?: any }> = [];
  const f = (async (url: string, init?: any) => {
    calls.push({ url, init });
    const r = handler(url, init);
    return { ok: r.ok ?? true, status: r.ok === false ? 400 : 200, json: async () => r.json } as any;
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("HandsClient", () => {
  it("live/library/history never throw and return empty values when the hub is down", async () => {
    const c = new HandsClient({ hubUrl: "http://127.0.0.1:9" });
    expect(await c.live()).toBeNull();
    expect(await c.library()).toBeNull();
    expect(await c.history()).toEqual([]);
  });

  it("history requests ?history=1 and register/remove use POST/DELETE on /api/hand-shapes", async () => {
    const { f, calls } = fakeFetch((url) => url.includes("history") ? { json: [{ timestamp: 1, hands: [] }] } : { json: { builtins: [], custom: [] } });
    const c = new HandsClient({ hubUrl: "http://h:1/", fetch: f });
    expect(await c.history()).toEqual([{ timestamp: 1, hands: [] }]);
    await c.register({ name: "X", mask: "01000" });
    await c.remove("X");
    expect(calls[0].url).toBe("http://h:1/api/hands?history=1");
    expect(calls[1]).toMatchObject({ url: "http://h:1/api/hand-shapes", init: { method: "POST", body: JSON.stringify({ name: "X", mask: "01000" }) } });
    expect(calls[2].init.method).toBe("DELETE");
  });

  it("register rejects with the hub's error", async () => {
    const { f } = fakeFetch(() => ({ ok: false, json: { error: "Name already in use" } }));
    await expect(new HandsClient({ hubUrl: "http://h:1", fetch: f }).register({ name: "Fist" })).rejects.toThrow("Name already in use");
  });
});

describe("hands extension", () => {
  it("has metadata and the expected API", () => {
    expect(handsExtension.name).toBe("hands");
    const { ctx } = makeCtx();
    const api = handsExtension.create(ctx) as any;
    for (const m of ["registerGesture", "live", "history", "library", "onGesture"]) expect(typeof api[m]).toBe("function");
    expect(handsExtension.typings).toContain("registerGesture");
  });

  it("registerGesture is persistent by default: dispose never deletes, unregister is explicit", async () => {
    const { f, calls } = fakeFetch(() => ({ json: { builtins: [], custom: [] } }));
    const { ctx, dispose } = makeCtx();
    const api = createHandsApi(ctx, new HandsClient({ hubUrl: "http://h:1", fetch: f }));
    const a = await api.registerGesture({ name: "A", mask: "01000" });
    await api.registerGesture({ name: "B", type: "compound", hands: ["Fist", "Fist"] });
    await api.registerGesture({ name: "C", type: "sequence", steps: ["Fist", "Open palm"], withinMs: 1000 });
    expect(JSON.parse(calls[1].init.body)).toMatchObject({ type: "compound", hands: ["Fist", "Fist"] });
    await dispose();
    expect(calls.some((c) => c.init?.method === "DELETE")).toBe(false);
    await a.unregister();
    expect(calls.filter((c) => c.init?.method === "DELETE").map((c) => JSON.parse(c.init.body).name)).toEqual(["A"]);
    await expect(api.registerGesture({ name: "D", mask: "01000" })).rejects.toThrow("disposed");
  });

  it("temporary registrations are removed on dispose only when newly created", async () => {
    let custom: any[] = [{ name: "Old", mask: "01000" }];
    const { f, calls } = fakeFetch((url, init) => url.endsWith("/api/hand-shapes") && !init?.method ? { json: { builtins: [], custom } } : { json: { builtins: [], custom } });
    const { ctx, dispose } = makeCtx();
    const api = createHandsApi(ctx, new HandsClient({ hubUrl: "http://h:1", fetch: f }));
    await api.registerGesture({ name: "old", type: "recording", frames: [[1]] }, { temporary: true });
    await api.registerGesture({ name: "New", type: "motion", pose: "Point", motion: "Wave" }, { temporary: true });
    await dispose();
    expect(calls.filter((c) => c.init?.method === "DELETE").map((c) => JSON.parse(c.init.body).name)).toEqual(["New"]);
  });

  it("onGesture delivers each NEW matching event once, serialised, and stops on unsubscribe/dispose", async () => {
    let events: any[] = [];
    const { f } = fakeFetch(() => ({ json: { timestamp: 1, hands: [], active: [], events } }));
    const { ctx, dispose } = makeCtx();
    const api = createHandsApi(ctx, new HandsClient({ hubUrl: "http://h:1", fetch: f }), 5);
    const got: string[] = [];
    const all: number[] = [];
    const off = api.onGesture("fist", (e) => { got.push(e.name); });
    api.onGesture("*", (e) => { all.push(e.id); });
    const now = Date.now();
    // Event from before the subscription is ignored.
    events = [{ name: "Fist", id: 1, timestamp: now - 10_000 }];
    await new Promise((r) => setTimeout(r, 30));
    events = [{ name: "Fist", id: 1, timestamp: now - 10_000 }, { name: "Fist", id: 2, timestamp: now + 1 }, { name: "Wave", id: 3, timestamp: now + 2 }];
    await new Promise((r) => setTimeout(r, 40));
    expect(got).toEqual(["Fist"]);
    expect(all).toEqual([2, 3]);
    off();
    events = [...events, { name: "Fist", id: 4, timestamp: now + 3 }];
    await new Promise((r) => setTimeout(r, 30));
    expect(got).toEqual(["Fist"]);
    expect(all).toEqual([2, 3, 4]);
    await dispose();
    events = [...events, { name: "Fist", id: 5, timestamp: now + 4 }];
    await new Promise((r) => setTimeout(r, 30));
    expect(all).toEqual([2, 3, 4]);
  });
});

describe("gesture overlay", () => {
  it("gestureScript dispatches knowhow:gesture with the event and active set", () => {
    const js = gestureScript([{ name: "Fist", id: 2, timestamp: 5 }], ["Fist"]);
    expect(js).toContain("knowhow:gesture");
    expect(js).toContain('"name":"Fist"');
    expect(js).toContain('"active":["Fist"]');
  });

  it("gestureFeed POSTs the script to the overlay daemon /eval", async () => {
    const bodies: any[] = [];
    const server = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => { bodies.push({ path: req.url, ...JSON.parse(b) }); res.end("{}"); });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const feed = gestureFeed((server.address() as any).port);
    try {
      feed.send([{ name: "Wave", id: 1, timestamp: 1 }], ["Wave"]);
      for (let i = 0; i < 50 && !bodies.length; i++) await new Promise((r) => setTimeout(r, 20));
      expect(bodies[0].path).toBe("/eval");
      expect(bodies[0].js).toContain("knowhow:gesture");
    } finally {
      feed.close();
      server.close();
    }
  });

  it("gestureFeed is silent when the daemon is down", async () => {
    const feed = gestureFeed(9);
    feed.send([{ name: "Wave", id: 1, timestamp: 1 }]);
    await new Promise((r) => setTimeout(r, 50));
    feed.close();
  });
});

describe("hub hands routes", () => {
  it("accepts >=128KB hands POSTs, exposes history, and forwards NEW events only", async () => {
    expect(HANDS_BODY_LIMIT).toBeGreaterThanOrEqual(128 * 1024);
    const received: string[] = [];
    const overlay = createServer((req, res) => {
      let b = ""; req.on("data", (c) => (b += c));
      req.on("end", () => { received.push(JSON.parse(b).js); res.end("{}"); });
    });
    await new Promise<void>((r) => overlay.listen(0, "127.0.0.1", r));
    const prevPort = process.env.KNOWHOW_OVERLAY_PORT;
    process.env.KNOWHOW_OVERLAY_PORT = String((overlay.address() as any).port);
    const cacheDir = mkdtempSync(join(tmpdir(), "hands-ext-"));
    const modelPath = join(cacheDir, "face.task");
    writeFileSync(modelPath, Buffer.alloc(1_000_001));
    const server = await startEyeTrackingServer({ cacheDir, modelPath, worker: false, open: false, port: 0, tokenFilePath: null });
    const api = (path: string, data?: object, method = data ? "POST" : "GET") => fetch(server.url + "api/" + path, {
      headers: { authorization: `Bearer ${server.authToken}` }, method, body: data ? JSON.stringify(data) : undefined,
    });
    const points = Array.from({ length: 21 }, (_, i) => ({ x: i / 100, y: 0, z: 0 }));
    try {
      const big = await api("hands", { hands: [points], pad: "x".repeat(130 * 1024) });
      expect(big.status).toBe(200);
      const first = await big.json();
      expect(Array.isArray(first.events)).toBe(true);
      const second = await (await api("hands", { hands: [points] })).json();
      expect(second.events).toEqual([]);
      const history = await (await api("hands?history=1")).json();
      expect(Array.isArray(history)).toBe(true);
      expect(history.length).toBeGreaterThan(0);
      expect(history[0].hands[0]).toEqual(expect.objectContaining({ id: expect.any(Number), name: expect.any(String), feature: expect.any(Array), template: expect.any(Array), position: { x: expect.any(Number), y: expect.any(Number) } }));
      const live = await (await api("hands")).json();
      expect(live.hands[0].position).toEqual({ x: expect.any(Number), y: expect.any(Number) });
      await new Promise((r) => setTimeout(r, 100));
      // Each gesture event is forwarded once (second frame had none).
      const total = first.events.length;
      expect(received.reduce((n, js) => n + (js.match(/knowhow:gesture/g)?.length ?? 0) - 1, 0)).toBeLessThanOrEqual(total + received.length);
      expect(received.length).toBe(total ? 1 : 0);
    } finally {
      await server.close();
      overlay.close();
      if (prevPort === undefined) delete process.env.KNOWHOW_OVERLAY_PORT; else process.env.KNOWHOW_OVERLAY_PORT = prevPort;
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
