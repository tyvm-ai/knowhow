import {
  buildHandContext,
  fetchHandHistory,
  isDemonstrativeRequest,
  summarizeHandHistory,
  HandHistorySample,
} from "../src/handContext";

const HUB = "http://127.0.0.1:7465";
const T0 = 1_000_000;

function sample(dt: number, id: number, name: string, x: number, y: number): HandHistorySample {
  return {
    timestamp: T0 + dt,
    hands: [{ id, name, position: { x, y }, template: Array(91).fill(0.123456), feature: Array(40).fill(0.5) }],
  };
}
const okFetch = (body: unknown, ok = true) =>
  (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

describe("isDemonstrativeRequest", () => {
  test.each([
    "when I do this turn it up",
    "when I go this way turn it up and this way turn it down",
    "make it like this",
    "watch my hand",
  ])("matches %p", (t) => expect(isDemonstrativeRequest(t)).toBe(true));
  test.each(["open Safari", "what is the weather", "turn the volume up"])("ignores %p", (t) =>
    expect(isDemonstrativeRequest(t)).toBe(false));
});

describe("summarizeHandHistory", () => {
  const samples = [
    sample(-20_000, 1, "Fist", 0.1, 0.1), // outside the window
    ...[0, 200, 400, 600, 800].map((dt, i) => sample(dt, 1, "Point", 0.3 + i * 0.1, 0.5)),
    ...[1500, 1700, 1900, 2100].map((dt, i) => sample(dt, 1, "Open palm", 0.7, 0.5 + i * 0.1)),
  ];
  const out = summarizeHandHistory(samples, { spokenAt: T0, endedAt: T0 + 3000 }, HUB);

  test("is time-aligned, names poses and describes the wrist path", () => {
    expect(out).toContain('"Point" +0.0s→+0.8s');
    expect(out).toContain("moved: right");
    expect(out).toContain('"Open palm" +1.5s→+2.1s');
    expect(out).toContain("moved: down");
    expect(out).not.toContain("Fist");
  });

  test("keeps order for a same-pose up-then-down movement with turn time and epoch", () => {
    const ys = [0.6, 0.5, 0.4, 0.3, 0.4, 0.5, 0.6, 0.7];
    const up = ys.map((y, i) => sample(i * 200, 3, "Open palm", 0.5, y));
    const o = summarizeHandHistory(up, { spokenAt: T0, endedAt: T0 + 2000 }, HUB);
    expect(o).toContain(`epoch ${T0} ms`);
    expect(o).toMatch(/up \+0\.0s→\+0\.6s, then down \+0\.6s→\+1\.4s/);
    expect(o).toContain("sampled (0.50,0.60)@+0.0s");
  });

  test("never embeds raw template/feature arrays, and says how to fetch them", () => {
    expect(out).not.toContain("0.123456");
    expect(out).not.toMatch(/\[[\d.,\s]{40,}\]/);
    expect(out).toContain("/api/hands?history=1");
    expect(out).toContain("Authorization: Bearer");
    expect(out.length).toBeLessThanOrEqual(2200);
  });

  test("says so when no hands were seen in the window", () => {
    expect(summarizeHandHistory([sample(-20_000, 1, "Fist", 0, 0)], { spokenAt: T0, endedAt: T0 + 1000 }, HUB))
      .toContain("no hands");
  });
});

describe("fail soft", () => {
  test("fetchHandHistory returns undefined on offline / non-ok / non-array / bad json", async () => {
    expect(await fetchHandHistory(HUB, { fetch: (async () => { throw new Error("down"); }) as any })).toBeUndefined();
    expect(await fetchHandHistory(HUB, { fetch: okFetch([], false) })).toBeUndefined();
    expect(await fetchHandHistory(HUB, { fetch: okFetch({ timestamp: 1, hands: [] }) })).toBeUndefined();
    expect(await fetchHandHistory(HUB, { fetch: (async () => ({ ok: true, json: async () => { throw new Error("x"); } })) as any })).toBeUndefined();
  });

  test("times out on a hung hub", async () => {
    const hung = ((_u: string, init: RequestInit) =>
      new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted"))))) as any;
    const started = Date.now();
    expect(await fetchHandHistory(HUB, { fetch: hung, timeoutMs: 30 })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("buildHandContext: skips non-demonstrative text without any request", async () => {
    const fetchSpy = jest.fn();
    expect(await buildHandContext("open Safari", { endedAt: T0 }, HUB, { fetch: fetchSpy as any })).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("buildHandContext: '' when hub offline, block when available", async () => {
    const timing = { spokenAt: T0, endedAt: T0 + 3000 };
    const text = "when I go this way turn it up";
    expect(await buildHandContext(text, timing, HUB, { fetch: (async () => { throw new Error("x"); }) as any })).toBe("");
    const body = [0, 300, 600].map((dt, i) => sample(dt, 2, "Point", 0.2 + i * 0.2, 0.5));
    const ctx = await buildHandContext(text, timing, HUB, { fetch: okFetch(body) });
    expect(ctx).toContain("HAND CONTEXT");
    expect(ctx).toContain('"Point"');
  });
});
