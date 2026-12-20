import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const EXAMPLES = path.resolve(__dirname, "../examples/asl-i-love-you");
const LOGIC_FILE = path.join(EXAMPLES, "aslILoveYou.logic.ts");

// Load the (import-free) logic module by transpiling it to CommonJS.
function loadLogic(): any {
  const src = fs.readFileSync(LOGIC_FILE, "utf8");
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod: any = { exports: {} };
  new Function("module", "exports", js)(mod, mod.exports);
  return mod.exports;
}

const L = loadLogic();

const ILY = { name: "I love you", mask: "11001", fingers: [1, 1, 0.1, 0.1, 1] };

describe("matchFingers", () => {
  test("exact match from fingers[]", () => {
    const m = L.matchFingers(ILY);
    expect(m.matched).toBe(true);
    expect(m.matchCount).toBe(5);
    expect(m.fingers.map((f: any) => f.name)).toEqual(["Thumb", "Index", "Middle", "Ring", "Pinky"]);
    expect(m.fingers.every((f: any) => f.ok)).toBe(true);
    expect(m.confidence).toBeGreaterThan(0.9);
    expect(L.adviceFor(m)).toEqual([]);
  });

  test("exact match from the mask string only", () => {
    const m = L.matchFingers({ mask: "11001" });
    expect(m.matched).toBe(true);
    expect(m.hasData).toBe(true);
  });

  test.each([
    [0, [0.2, 1, 0.1, 0.1, 1], "Extend your thumb"],
    [1, [1, 0.2, 0.1, 0.1, 1], "Extend your index finger"],
    [2, [1, 1, 1, 0.1, 1], "Fold your middle finger"],
    [3, [1, 1, 0.1, 1, 1], "Fold your ring finger"],
    [4, [1, 1, 0.1, 0.1, 0.2], "Extend your pinky finger"],
  ])("single wrong finger %i is flagged with advice", (idx, fingers, advice) => {
    const m = L.matchFingers({ fingers });
    expect(m.matched).toBe(false);
    expect(m.matchCount).toBe(4);
    m.fingers.forEach((f: any, i: number) => expect(f.ok).toBe(i !== idx));
    expect(m.fingers[idx].status).toBe("wrong");
    expect(L.adviceFor(m)).toEqual([advice]);
  });

  test("missing, short and NaN data never throws", () => {
    for (const h of [null, undefined, {}, { fingers: [1, 1] }, { fingers: [NaN, "x", null, undefined, {}] }, { mask: "1" }, { mask: 5 }]) {
      expect(() => L.matchFingers(h)).not.toThrow();
      const m = L.matchFingers(h);
      expect(m.matched).toBe(false);
      expect(Number.isFinite(m.confidence)).toBe(true);
      expect(() => L.adviceFor(m)).not.toThrow();
    }
    expect(L.matchFingers(null).hasData).toBe(false);
    expect(L.matchFingers({ fingers: [1, 1] }).fingers[4].status).toBe("unknown");
    expect(L.adviceFor(L.matchFingers(null))).toEqual([]);
  });

  test("borderline values near the extension threshold are flagged amber", () => {
    const m = L.matchFingers({ fingers: [0.9, 1, 0.1, 0.1, 1] });
    expect(m.fingers[0].ok).toBe(true);
    expect(m.fingers[0].status).toBe("borderline");
    expect(m.matched).toBe(true);
    const below = L.matchFingers({ fingers: [0.85, 1, 0.1, 0.1, 1] });
    expect(below.fingers[0].ok).toBe(false);
    expect(below.fingers[0].status).toBe("borderline");
    expect(below.fingers[0].score).toBeLessThan(0.5);
    expect(m.fingers[0].score).toBeGreaterThanOrEqual(0.5);
  });

  test("custom extension threshold and target mask", () => {
    const horns = L.matchFingers({ fingers: [0.1, 1, 0.1, 0.1, 1] }, { target: "01001" });
    expect(horns.matched).toBe(true);
    const strict = L.matchFingers({ fingers: [1, 0.95, 0.1, 0.1, 1] }, { extension: 0.99 });
    expect(strict.fingers[1].ok).toBe(false);
  });
});


const BAD = { name: "Fist", mask: "00000", fingers: [0, 0, 0, 0, 0] };
const NEAR = { name: "Shaka", mask: "10001", fingers: [1, 0.1, 0.1, 0.1, 1] };
const frame = (t: number, ...hands: any[]) => ({ timestamp: t, hands, active: [], events: [] });

describe("createHoldTracker", () => {
  test("needs holdMs of continuous match, then recognizes once", () => {
    const tr = L.createHoldTracker({ holdMs: 600 });
    let r = tr.update(frame(0, ILY), 0);
    expect(r.state).toBe("holding");
    expect(r.progress).toBe(0);
    r = tr.update(frame(300, ILY), 300);
    expect(r.state).toBe("holding");
    expect(r.progress).toBeCloseTo(0.5);
    expect(r.justRecognized).toBe(false);
    r = tr.update(frame(600, ILY), 600);
    expect(r.state).toBe("recognized");
    expect(r.progress).toBe(1);
    expect(r.justRecognized).toBe(true);
    r = tr.update(frame(700, ILY), 700);
    expect(r.state).toBe("recognized");
    expect(r.justRecognized).toBe(false);
  });

  test("partial state when a hand is visible but wrong", () => {
    const tr = L.createHoldTracker();
    const r = tr.update(frame(0, NEAR), 0);
    expect(r.state).toBe("partial");
    expect(r.progress).toBe(0);
    expect(r.match.matchCount).toBe(4);
    expect(tr.update(frame(10), 10).state).toBe("idle");
  });

  test("a short flicker within releaseMs does not reset the hold", () => {
    const tr = L.createHoldTracker({ holdMs: 600, releaseMs: 250 });
    tr.update(frame(0, ILY), 0);
    tr.update(frame(200, ILY), 200);
    const flick = tr.update(frame(300, BAD), 300);
    expect(flick.state).toBe("holding");
    expect(flick.progress).toBeCloseTo(200 / 600);
    tr.update(frame(400, ILY), 400);
    const r = tr.update(frame(600, ILY), 600);
    expect(r.justRecognized).toBe(true);
  });

  test("resets after the grace period", () => {
    const tr = L.createHoldTracker({ holdMs: 600, releaseMs: 250 });
    tr.update(frame(0, ILY), 0);
    tr.update(frame(300, ILY), 300);
    const r = tr.update(frame(700, BAD), 700);
    expect(r.state).toBe("partial");
    expect(r.progress).toBe(0);
    const again = tr.update(frame(800, ILY), 800);
    expect(again.progress).toBe(0);
    expect(again.state).toBe("holding");
  });

  test("null (hub down) and stale frames count as no hand", () => {
    const tr = L.createHoldTracker({ holdMs: 600, releaseMs: 250, staleMs: 300 });
    tr.update(frame(0, ILY), 0);
    tr.update(frame(300, ILY), 300);
    const off = tr.update(null, 400);
    expect(off.offline).toBe(true);
    expect(off.hand).toBeNull();
    expect(off.state).toBe("holding"); // still inside the release grace
    const gone = tr.update(null, 700);
    expect(gone.state).toBe("idle");
    expect(gone.progress).toBe(0);
    // stale frame: timestamp far older than now
    const stale = tr.update(frame(1000, ILY), 2000);
    expect(stale.stale).toBe(true);
    expect(stale.offline).toBe(false);
    expect(stale.state).toBe("idle");
    expect(stale.hand).toBeNull();
  });

  test("justRecognized fires once per recognition and re-arms after release", () => {
    const tr = L.createHoldTracker({ holdMs: 300, releaseMs: 200 });
    let fired = 0;
    const step = (t: number, ...h: any[]) => {
      const r = tr.update(frame(t, ...h), t);
      if (r.justRecognized) fired++;
      return r;
    };
    for (let t = 0; t <= 1000; t += 100) step(t, ILY);
    expect(fired).toBe(1);
    step(1100, BAD);
    step(1400, BAD);
    expect(step(1500).state).toBe("idle");
    for (let t = 1600; t <= 2400; t += 100) step(t, ILY);
    expect(fired).toBe(2);
  });

  test("pick prefers a name match, then the most matching fingers", () => {
    const tr = L.createHoldTracker();
    expect(tr.pick([])).toBeNull();
    expect(tr.pick(null)).toBeNull();
    expect(tr.pick([BAD, NEAR])).toBe(NEAR);
    expect(tr.pick([NEAR, ILY])).toBe(ILY);
    const namedButWrong = { name: "I love you", fingers: [0, 0, 0, 0, 0] };
    expect(tr.pick([NEAR, namedButWrong])).toBe(namedButWrong);
    const r = tr.update(frame(0, BAD, ILY), 0);
    expect(r.hand).toBe(ILY);
  });
});


const KINDS = ["rect", "circle", "line", "point", "text"];
const COLOR_RE = /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/;
const BOX = { x: 100, y: 200, width: 420, height: 336 };
const SCREEN = { width: 1920, height: 1080 };

function validatePrims(prims: any[]) {
  expect(prims.length).toBeGreaterThan(0);
  for (const p of prims) {
    expect(KINDS).toContain(p.kind);
    for (const k of ["x", "y", "width", "height", "x2", "y2", "fontSize", "lineWidth"]) {
      if (p[k] !== undefined) expect(Number.isFinite(p[k])).toBe(true);
    }
    if (p.color !== undefined) expect(p.color).toMatch(COLOR_RE);
    if (p.kind === "text") expect(typeof p.text).toBe("string");
    if (p.kind === "line") {
      expect(Number.isFinite(p.x2)).toBe(true);
      expect(Number.isFinite(p.y2)).toBe(true);
    }
  }
}

function inside(prims: any[], box: any, slack = 1) {
  for (const p of prims) {
    if (p.kind === "text") {
      // text anchors must be inside; extent is wrapped to fit by the builder
      expect(p.x).toBeGreaterThanOrEqual(box.x - slack);
      expect(p.x).toBeLessThanOrEqual(box.x + box.width + slack);
      expect(p.y).toBeGreaterThanOrEqual(box.y - slack);
      expect(p.y).toBeLessThanOrEqual(box.y + box.height + slack);
      continue;
    }
    const pts: number[][] = [[p.x, p.y]];
    if (p.kind === "line") pts.push([p.x2, p.y2]);
    if (p.width !== undefined && p.kind !== "point") pts.push([p.x + p.width, p.y + (p.height || 0)]);
    for (const [px, py] of pts) {
      expect(px).toBeGreaterThanOrEqual(box.x - slack);
      expect(px).toBeLessThanOrEqual(box.x + box.width + slack);
      expect(py).toBeGreaterThanOrEqual(box.y - slack);
      expect(py).toBeLessThanOrEqual(box.y + box.height + slack);
    }
  }
}

const IMAGE = Array.from({ length: 21 }, (_, i) => ({ x: 0.3 + (i % 5) * 0.08, y: 0.2 + Math.floor(i / 5) * 0.1 }));
// finger status bars: width-6 lines that are not the blue target guide
const lineColors = (prims: any[]) =>
  prims.filter((p) => p.kind === "line" && p.lineWidth === 6 && p.color !== "#4DA3FFFF").map((p) => p.color);

describe("guideHand", () => {
  test("valid primitives, inside the box, covering thumb/index/pinky", () => {
    const g = L.guideHand({ x: 10, y: 20, width: 180, height: 140 });
    validatePrims(g);
    inside(g, { x: 10, y: 20, width: 180, height: 140 });
    expect(g.some((p: any) => p.kind === "line")).toBe(true);
    expect(g.some((p: any) => p.kind === "point")).toBe(true);
  });
  test("accepts per-finger colors", () => {
    const g = L.guideHand({ x: 0, y: 0, width: 100, height: 80 }, ["#FF0000FF", "#00FF00FF", "#0000FFFF", "#FFFF00FF", "#00FFFFFF"]);
    validatePrims(g);
    expect(g.some((p: any) => p.color === "#FF0000FF")).toBe(true);
  });
});

describe("buildOverlay", () => {
  const build = (hand: any, now = 0, extra: any = {}) => {
    const tr = L.createHoldTracker({ holdMs: 600 });
    const hold = tr.update(frame(now, ...(hand ? [hand] : [])), now);
    return { hold, prims: L.buildOverlay({ box: BOX, screen: SCREEN, match: hold.match, hold, hand: hold.hand, ...extra }) };
  };

  test("valid primitives inside the HUD box in every state", () => {
    const states = [
      build(null).prims,
      build(BAD).prims,
      build(NEAR).prims,
      build(ILY).prims,
      build({ ...ILY, image: IMAGE }).prims,
      build({ ...ILY, position: { x: 0.5, y: 0.5 } }).prims,
      build({ ...ILY, position: { x: 7, y: -3 } }).prims,
      L.buildOverlay({ box: BOX, screen: SCREEN, match: L.matchFingers(null), hold: { state: "idle", progress: 0, offline: true }, offline: true }),
      L.buildOverlay({ box: BOX, screen: SCREEN, match: L.matchFingers(ILY), hold: { state: "holding", progress: 0.5 }, hand: ILY, celebrate: true }),
    ];
    for (const prims of states) {
      validatePrims(prims);
      inside(prims, BOX);
    }
  });

  test("finger colors follow the match state (green / red / amber)", () => {
    const green = "#2ECC71FF", red = "#E74C3CFF", amber = "#F5A623FF";
    expect(lineColors(build(ILY).prims)).toEqual([green, green, green, green, green]);
    const ring = build({ fingers: [1, 1, 0.1, 1, 1] }).prims;
    expect(lineColors(ring)).toEqual([green, green, green, red, green]);
    const edge = build({ fingers: [0.9, 1, 0.1, 0.1, 1] }).prims;
    expect(lineColors(edge)[0]).toBe(amber);
  });

  test("status text tracks state and advice", () => {
    const texts = (p: any[]) => p.filter((x) => x.kind === "text").map((x) => x.text).join("|");
    expect(texts(build(null).prims)).toContain("Show the sign");
    expect(texts(build({ fingers: [1, 1, 0.1, 1, 1] }).prims)).toContain("Almost: fold your ring finger");
    expect(texts(build(ILY).prims)).toContain("Hold it");
    const tr = L.createHoldTracker({ holdMs: 100 });
    tr.update(frame(0, ILY), 0);
    const done = tr.update(frame(100, ILY), 100);
    const prims = L.buildOverlay({ box: BOX, screen: SCREEN, match: done.match, hold: done, hand: done.hand });
    expect(texts(prims)).toContain("I love you");
    expect(prims.some((p: any) => p.color === "#2ECC71FF" && p.kind === "rect")).toBe(true);
    const offline = L.buildOverlay({ box: BOX, screen: SCREEN, match: L.matchFingers(null), hold: { state: "idle", progress: 0, offline: true }, offline: true });
    expect(texts(offline)).toContain("offline");
  });

  test("hold progress bar grows with progress", () => {
    const barLen = (prims: any[]) => {
      const bar = prims.filter((p) => p.kind === "line" && p.lineWidth === 6 && p.color === "#F5A623FF");
      return bar.length ? bar[bar.length - 1].x2 - bar[bar.length - 1].x : 0;
    };
    const mk = (progress: number) =>
      L.buildOverlay({ box: BOX, screen: SCREEN, match: L.matchFingers(BAD), hold: { state: "holding", progress }, hand: BAD });
    expect(barLen(mk(0))).toBe(0);
    expect(barLen(mk(0.5))).toBeGreaterThan(0);
    expect(barLen(mk(1))).toBeGreaterThan(barLen(mk(0.5)));
  });

  test("skeleton is drawn only when image has 21 valid points", () => {
    const skeletonLines = (p: any[]) => p.filter((x) => x.kind === "line" && x.lineWidth === 3).length;
    expect(skeletonLines(build({ ...ILY, image: IMAGE }).prims)).toBe(21);
    expect(skeletonLines(build(ILY).prims)).toBe(0);
    expect(skeletonLines(build({ ...ILY, image: IMAGE.slice(0, 20) }).prims)).toBe(0);
    expect(skeletonLines(build({ ...ILY, image: [...IMAGE.slice(0, 20), { x: NaN, y: 0 }] }).prims)).toBe(0);
    expect(L.validImage(IMAGE)).toBe(true);
    expect(L.validImage(null)).toBe(false);
  });

  test("falls back to a wrist dot from position when there is no image", () => {
    const pts = (p: any[]) => p.filter((x) => x.kind === "point" && x.width === 12);
    expect(pts(build({ ...ILY, position: { x: 0.5, y: 0.5 } }).prims)).toHaveLength(1);
    expect(pts(build(ILY).prims)).toHaveLength(0);
  });
});

describe("hudBox / wrapText", () => {
  test("positions the HUD inside the screen for each corner", () => {
    for (const c of ["tl", "tr", "bl", "br"]) {
      const b = L.hudBox(SCREEN, c, 420);
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(SCREEN.width);
      expect(b.y + b.height).toBeLessThanOrEqual(SCREEN.height);
    }
    expect(L.hudBox(SCREEN, "tl").x).toBeLessThan(L.hudBox(SCREEN, "br").x);
    expect(L.hudBox(SCREEN, "tl").y).toBeLessThan(L.hudBox(SCREEN, "br").y);
    expect(() => L.hudBox(null, undefined, NaN)).not.toThrow();
  });
  test("wraps text", () => {
    expect(L.wrapText("aaa bbb ccc", 7)).toEqual(["aaa bbb", "ccc"]);
    expect(L.wrapText("", 5)).toEqual([]);
  });
});


// ── automation structure + headless fake run (never live: no real SDK, no input) ──
const AUTOMATION_FILE = path.join(EXAMPLES, "aslILoveYou.ts");
const CU_BUILD = path.resolve(__dirname, "../../knowhow-module-computer-use/ts_build/automation.js");
const hasBuild = fs.existsSync(CU_BUILD);
const cu: any = hasBuild ? require(CU_BUILD) : null;
const describeCU = hasBuild ? describe : describe.skip;

describeCU("aslILoveYou automation", () => {
  const script = fs.readFileSync(AUTOMATION_FILE, "utf8");

  test("has the full skill header", () => {
    const doc = cu.parseAutomationDoc(script);
    expect(doc).toBeTruthy();
    for (const k of ["description", "window", "useWhen", "startState", "endState"]) {
      expect(typeof doc[k]).toBe("string");
      expect(doc[k].length).toBeGreaterThan(5);
    }
    const tags = [...script.matchAll(/@(\w+)/g)].map((m) => m[1]);
    expect(tags.slice(0, 5)).toEqual(["description", "window", "useWhen", "startState", "endState"]);
  });

  test("prepareAutomationScript resolves the logic sibling and validateScript passes", () => {
    const prepared = cu.prepareAutomationScript(script, EXAMPLES);
    expect(prepared).toContain("function matchFingers");
    expect(prepared).toContain("function buildOverlay");
    expect(prepared).not.toMatch(/^\s*import\s/m);
    expect(() => cu.validateScript(prepared)).not.toThrow();
    expect(() => cu.validateScript(script)).not.toThrow();
  });

  test("does not generate input or register gestures", () => {
    for (const bad of ["clickAt", "typeText", "keyDown", "pressKey", "registerGesture", "fetch("]) {
      expect(script).not.toContain(bad);
    }
    expect(script).toContain("clearOverlay");
  });

  async function fakeRun(liveFeed: (i: number) => any, params: any, maxTicks = 80) {
    const prepared = cu.prepareAutomationScript(script, EXAMPLES);
    const code = cu.transpileMainScript(prepared);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction("sdk", code);
    const shown: any[][] = [];
    const logs: any[] = [];
    const exits: any[] = [];
    let cleared = 0;
    let unsubbed = 0;
    let gestureName = "";
    let i = 0;
    const sdk: any = {
      params,
      ctl: { stopped: false, stop() { this.stopped = true; } },
      screenSize: async () => SCREEN,
      log: (e: any) => logs.push(e),
      onExit: (f: any) => exits.push(f),
      showOverlay: async (p: any[]) => { shown.push(p); },
      clearOverlay: async () => { cleared++; },
      ext: {
        hands: {
          live: async () => liveFeed(i),
          onGesture: (n: string) => { gestureName = n; return () => { unsubbed++; }; },
        },
      },
      runEvery: async (cb: any) => {
        for (; i < maxTicks && !sdk.ctl.stopped; i++) {
          await cb();
          await new Promise((r) => setTimeout(r, 5));
        }
      },
    };
    await fn(sdk);
    for (const e of exits) await e();
    return { shown, logs, cleared, unsubbed, gestureName, ticks: i };
  }

  test("headless run: recognizes, celebrates, logs, clears and stops with once=true", async () => {
    const r = await fakeRun((i) => frame(Date.now(), { ...ILY, image: IMAGE }), { holdMs: 40, once: true, durationSec: 30 }, 1000);
    expect(r.logs.some((l) => l.recognized === "I love you")).toBe(true);
    expect(r.logs.filter((l) => l.recognized).length).toBe(1);
    expect(r.shown.length).toBeGreaterThan(2);
    for (const prims of r.shown) validatePrims(prims);
    expect(r.cleared).toBe(1);
    expect(r.unsubbed).toBe(1);
    expect(r.gestureName).toBe("I love you");
    expect(r.ticks).toBeLessThan(1000); // stopped itself after celebrating
  }, 15000);

  test("headless run: hub offline shows the offline message and never recognizes", async () => {
    const r = await fakeRun(() => null, { durationSec: 30 }, 5);
    expect(r.shown.length).toBe(5);
    const texts = r.shown[0].filter((p) => p.kind === "text").map((p) => p.text).join(" ");
    expect(texts).toContain("offline");
    expect(r.logs.some((l) => l.recognized)).toBe(false);
    expect(r.cleared).toBe(1);
  });

  test("headless run: wrong pose gives advice, no recognition", async () => {
    const wrong = { name: "Shaka", fingers: [1, 0.1, 0.1, 0.1, 1] };
    const r = await fakeRun(() => frame(Date.now(), wrong), { holdMs: 20 }, 6);
    const texts = r.shown[r.shown.length - 1].filter((p) => p.kind === "text").map((p) => p.text).join(" ");
    expect(texts).toContain("Almost: extend your index finger");
    expect(r.logs.some((l) => l.recognized)).toBe(false);
  });
});

// ── installed copies in .knowhow/automations must match the canonical ones ──
describe("installed copies", () => {
  const installedDir = path.resolve(__dirname, "../../../.knowhow/automations");
  for (const f of ["aslILoveYou.ts", "aslILoveYou.logic.ts"]) {
    const installed = path.join(installedDir, f);
    (fs.existsSync(installed) ? test : test.skip)(`${f} is byte-identical to the canonical copy`, () => {
      expect(fs.readFileSync(installed, "utf8")).toBe(fs.readFileSync(path.join(EXAMPLES, f), "utf8"));
    });
  }
});
