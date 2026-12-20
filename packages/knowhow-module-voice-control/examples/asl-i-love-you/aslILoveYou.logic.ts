/**
 * Pure logic for the ASL "I love you" example automation (aslILoveYou.ts).
 *
 * Constraints (so the automation importer can inline this file):
 *  - no imports, only `export function` / `export const`
 *  - no SDK / IO / Date.now(): time is always injected, so it is unit-testable
 *
 * Finger order everywhere: Thumb, Index, Middle, Ring, Pinky.
 * Overlay primitives are {kind, x, y, width?, height?, x2?, y2?, text?, fontSize?, color?, lineWidth?}
 * with colors as #RRGGBBAA, in absolute desktop pixels.
 */

/** ASL "I love you": thumb, index and pinky extended; middle and ring folded. */
export const ILY_TARGET_MASK = "11001";
export const ILY_NAME = "I love you";
export const FINGER_NAMES = ["Thumb", "Index", "Middle", "Ring", "Pinky"];
export const DEFAULT_EXTENSION = 0.89;

export const COLOR_GREEN = "#2ECC71FF";
export const COLOR_RED = "#E74C3CFF";
export const COLOR_AMBER = "#F5A623FF";
export const COLOR_GRAY = "#9AA0A6FF";
export const COLOR_WHITE = "#FFFFFFFF";
export const COLOR_BLUE = "#4DA3FFFF";

/** MediaPipe 21-point hand skeleton: [from, to, finger index or -1 for palm]. */
export const HAND_BONES = [
  [0, 1, 0], [1, 2, 0], [2, 3, 0], [3, 4, 0],
  [0, 5, -1], [5, 6, 1], [6, 7, 1], [7, 8, 1],
  [5, 9, -1], [9, 10, 2], [10, 11, 2], [11, 12, 2],
  [9, 13, -1], [13, 14, 3], [14, 15, 3], [15, 16, 3],
  [13, 17, -1], [17, 18, 4], [18, 19, 4], [19, 20, 4],
  [0, 17, -1],
];

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function num(v: any): number | null {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Compare one live hand against a target mask, finger by finger.
 * Uses hand.fingers[] (0..1 extension) when present, else the hand.mask string.
 * Never throws on missing / short / NaN data (those fingers are 'unknown').
 *
 * status per finger: 'ok' | 'borderline' | 'wrong' | 'unknown'
 * (borderline = within `band` of the extension threshold, either side).
 */
export function matchFingers(hand: any, opts: any = {}): any {
  const target = String((opts && opts.target) || ILY_TARGET_MASK);
  const ext = num(opts && opts.extension) ?? DEFAULT_EXTENSION;
  const band = num(opts && opts.band) ?? 0.08;
  const fingersArr = hand && Array.isArray(hand.fingers) ? hand.fingers : [];
  const maskStr = hand && typeof hand.mask === "string" ? hand.mask : "";
  const out: any[] = [];
  let matchCount = 0;
  let scoreSum = 0;
  let known = 0;
  for (let i = 0; i < 5; i++) {
    const expected = target.charAt(i) === "1";
    const v = num(fingersArr[i]);
    const mc = maskStr.charAt(i);
    let actual: boolean | null = null;
    let ok = false;
    let score = 0;
    let status = "unknown";
    let value: number | null = null;
    if (v !== null) {
      value = v;
      actual = v >= ext;
      const margin = expected ? v - ext : ext - v;
      ok = margin >= 0;
      const posRange = Math.max(expected ? 1 - ext : ext, 0.05);
      const negRange = Math.max(expected ? ext : 1 - ext, 0.05);
      score = margin >= 0
        ? 0.5 + 0.5 * Math.min(1, margin / posRange)
        : 0.5 + 0.5 * Math.max(-1, margin / negRange);
      status = Math.abs(margin) < band ? "borderline" : ok ? "ok" : "wrong";
    } else if (mc === "0" || mc === "1") {
      actual = mc === "1";
      ok = actual === expected;
      score = ok ? 1 : 0;
      status = ok ? "ok" : "wrong";
    }
    if (status !== "unknown") known++;
    if (ok) matchCount++;
    scoreSum += score;
    out.push({ name: FINGER_NAMES[i], expected, actual, value, ok, score, status });
  }
  return {
    fingers: out,
    matchCount,
    matched: matchCount === 5,
    confidence: scoreSum / 5,
    hasData: known > 0,
  };
}

/** One human-readable correction per mismatched finger (empty when matched / no data). */
export function adviceFor(match: any): string[] {
  const list: string[] = [];
  if (!match || !Array.isArray(match.fingers)) return list;
  for (const f of match.fingers) {
    if (f.status === "unknown" || f.ok) continue;
    const n = String(f.name).toLowerCase();
    const what = n === "thumb" ? n : n + " finger";
    list.push((f.expected ? "Extend your " : "Fold your ") + what);
  }
  return list;
}

/** Pick the best hand: name-match first, then most matching fingers, then confidence. */
export function pickHand(hands: any[], opts: any = {}): any {
  if (!Array.isArray(hands) || hands.length === 0) return null;
  const target = String((opts && opts.name) || ILY_NAME).toLowerCase();
  let best: any = null;
  let bestKey: number[] = [];
  for (const h of hands) {
    if (!h || typeof h !== "object") continue;
    const m = matchFingers(h, opts);
    const key = [
      String(h.name || "").toLowerCase() === target ? 1 : 0,
      m.matchCount,
      m.confidence,
    ];
    let better = best === null;
    for (let i = 0; !better && i < key.length; i++) {
      if (key[i] !== bestKey[i]) better = key[i] > bestKey[i];
      if (key[i] !== bestKey[i]) break;
    }
    if (better) {
      best = h;
      bestKey = key;
    }
  }
  return best;
}


/**
 * Hold / debounce tracker. Feed it each hands.live() result (or null when the
 * hub is down) with an injected timestamp; no clocks are read inside.
 *
 * - needs a continuous match for holdMs before state becomes 'recognized'
 * - a mismatch shorter than releaseMs does not reset the hold (flicker grace)
 * - frames older than staleMs (by live.timestamp) and null frames count as "no hand"
 * - `justRecognized` is true for exactly one update per recognition; it re-arms
 *   once the pose has been lost for longer than releaseMs.
 *
 * update() returns { state: 'idle'|'partial'|'holding'|'recognized', progress 0..1,
 *   justRecognized, offline, stale, hand, match }.
 */
export function createHoldTracker(cfg: any = {}): any {
  const holdMs = num(cfg.holdMs) ?? 600;
  const releaseMs = num(cfg.releaseMs) ?? 250;
  const staleMs = num(cfg.staleMs) ?? 300;
  const matchOpts = cfg.match || {};
  let startAt: number | null = null;
  let lastMatchAt = 0;
  let recognized = false;

  function update(live: any, now: number): any {
    const offline = live === null || live === undefined;
    const ts = !offline ? num(live.timestamp) : null;
    const stale = !offline && ts !== null && ts > 0 && now - ts > staleMs;
    const hands = !offline && !stale && Array.isArray(live.hands) ? live.hands : [];
    const hand = pickHand(hands, matchOpts);
    const match = matchFingers(hand, matchOpts);
    const matchedNow = !!hand && match.matched;
    let justRecognized = false;

    if (matchedNow) {
      if (startAt === null) startAt = now;
      lastMatchAt = now;
    } else if (startAt !== null && now - lastMatchAt > releaseMs) {
      startAt = null;
      recognized = false;
    }
    let progress = 0;
    if (startAt !== null) {
      const elapsed = Math.max(0, lastMatchAt - startAt);
      progress = holdMs <= 0 ? 1 : Math.min(1, elapsed / holdMs);
      if (!recognized && progress >= 1) {
        recognized = true;
        justRecognized = true;
      }
    }
    const state = recognized
      ? "recognized"
      : startAt !== null
      ? "holding"
      : hand
      ? "partial"
      : "idle";
    return { state, progress, justRecognized, offline, stale, hand, match };
  }

  function reset() {
    startAt = null;
    recognized = false;
    lastMatchAt = 0;
  }

  return { update, reset, pick: (hands: any[]) => pickHand(hands, matchOpts) };
}

/** True when `image` is 21 finite {x,y} points. */
export function validImage(image: any): boolean {
  return (
    Array.isArray(image) &&
    image.length === 21 &&
    image.every((p: any) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
  );
}

function prim(kind: string, x: number, y: number, extra: any = {}): any {
  return { kind, x: Math.round(x), y: Math.round(y), ...extra };
}

/**
 * Simplified target hand figure (palm, thumb out, index up, pinky up, middle and
 * ring curled) drawn inside `box` {x,y,width,height}. Returns OverlayPrimitives.
 * `colors` (optional, 5 entries) tints each finger; default is blue.
 */
export function guideHand(box: any, colors?: string[]): any[] {
  const { x, y, width: w, height: h } = box;
  const P = (fx: number, fy: number) => [x + fx * w, y + fy * h];
  const col = (i: number) => (colors && colors[i]) || COLOR_BLUE;
  const lw = Math.max(3, Math.round(Math.min(w, h) * 0.05));
  const out: any[] = [];
  const line = (a: number[], b: number[], color: string, width = lw) =>
    out.push(prim("line", a[0], a[1], { x2: Math.round(b[0]), y2: Math.round(b[1]), color, lineWidth: width }));
  const dot = (a: number[], size: number, color: string) =>
    out.push(prim("point", a[0], a[1], { width: Math.round(size), color }));
  // palm
  const pl = P(0.3, 0.62), pr = P(0.72, 0.62), bl = P(0.34, 0.95), br = P(0.68, 0.95);
  line(pl, pr, COLOR_GRAY, lw);
  line(pl, bl, COLOR_GRAY, lw);
  line(pr, br, COLOR_GRAY, lw);
  line(bl, br, COLOR_GRAY, lw);
  // thumb (out to the left), index (up), pinky (up)
  line(P(0.3, 0.72), P(0.12, 0.55), col(0));
  line(P(0.12, 0.55), P(0.05, 0.4), col(0));
  line(P(0.36, 0.62), P(0.34, 0.2), col(1));
  line(P(0.72, 0.68), P(0.82, 0.26), col(4));
  // middle and ring: folded stubs
  line(P(0.47, 0.62), P(0.47, 0.5), col(2), Math.max(2, lw - 1));
  line(P(0.6, 0.62), P(0.6, 0.5), col(3), Math.max(2, lw - 1));
  dot(P(0.47, 0.5), lw * 2, col(2));
  dot(P(0.6, 0.5), lw * 2, col(3));
  // finger tips
  dot(P(0.05, 0.4), lw * 2, col(0));
  dot(P(0.34, 0.2), lw * 2, col(1));
  dot(P(0.82, 0.26), lw * 2, col(4));
  return out;
}


/**
 * HUD rectangle for a screen corner. corner: 'tl'|'tr'|'bl'|'br' (default 'br'),
 * size: HUD width in px (default 420; height is 0.8 * width).
 */
export function hudBox(screen: any, corner: string = "br", size: number = 420): any {
  const sw = num(screen && screen.width) ?? 1920;
  const sh = num(screen && screen.height) ?? 1080;
  const width = Math.max(320, Math.min(Math.round(num(size) ?? 420), Math.max(320, sw - 20)));
  const height = Math.round(width * 0.8);
  const margin = 20;
  const c = String(corner || "br").toLowerCase();
  const x = c.indexOf("l") >= 0 ? margin : Math.max(0, sw - width - margin);
  const y = c.indexOf("t") >= 0 ? margin + 30 : Math.max(0, sh - height - margin - 40);
  return { x, y, width, height };
}

/** Split text into lines of at most `maxChars` characters (word wrap). */
export function wrapText(text: string, maxChars: number): string[] {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (cur && (cur + " " + w).length > maxChars) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? cur + " " + w : w;
  }
  if (cur) lines.push(cur);
  return lines;
}

function statusColor(status: string): string {
  return status === "ok" ? COLOR_GREEN : status === "borderline" ? COLOR_AMBER : status === "wrong" ? COLOR_RED : COLOR_GRAY;
}

/** Status line(s) for the current state. */
export function statusText(hold: any, match: any, offline: boolean = false): string {
  if (offline || (hold && hold.offline))
    return "Hand tracking offline: run `knowhow eye-tracking` and open /hands";
  if (hold && hold.state === "recognized") return "I love you \u2714";
  if (hold && hold.state === "holding") return "Hold it...";
  if (!hold || !hold.hand || !match || !match.hasData)
    return "Show the sign: thumb + index + pinky up";
  const adv = adviceFor(match);
  if (match.matchCount >= 3 && adv.length) return "Almost: " + adv[0].charAt(0).toLowerCase() + adv[0].slice(1);
  return "Show the sign: thumb + index + pinky up";
}

/**
 * Build the whole HUD as OverlayPrimitives inside `box`.
 * args: { box, screen?, match, hold, hand?, offline?, celebrate? }
 * Layout (box-relative): title, target guide (left) + live hand (right) in the
 * upper part, five finger bars with ticks, a hold-progress bar, status text.
 * Overlay `rect` is an outline only, so the HUD uses outlines and thick lines.
 */
export function buildOverlay(args: any): any[] {
  const box = args.box;
  const match = args.match || matchFingers(null);
  const hold = args.hold || { state: "idle", progress: 0 };
  const hand = args.hand !== undefined ? args.hand : hold.hand;
  const offline = !!args.offline || !!hold.offline;
  const celebrate = !!args.celebrate || hold.state === "recognized";
  const { x, y, width: w, height: h } = box;
  const pad = Math.round(w * 0.04);
  const fs = Math.max(11, Math.round(w * 0.034));
  const out: any[] = [];
  const border = celebrate ? COLOR_GREEN : offline ? COLOR_RED : COLOR_WHITE;
  out.push(prim("rect", x, y, { width: w, height: h, color: border, lineWidth: celebrate ? 5 : 2 }));
  out.push(prim("text", x + pad, y + pad * 0.6, { text: "ASL: I love you", fontSize: fs + 2, color: COLOR_WHITE }));

  const areaY = y + pad + fs * 2;
  const areaH = Math.round(h * 0.42);
  const areaW = Math.round((w - pad * 3) / 2);
  const guideBox = { x: x + pad, y: areaY, width: areaW, height: areaH };
  const liveBox = { x: x + pad * 2 + areaW, y: areaY, width: areaW, height: areaH };

  const fingerColors = match.fingers.map((f: any) => statusColor(f.status));
  // target guide: always blue, so it reads as "what to copy"
  out.push(...guideHand(guideBox));
  out.push(prim("text", guideBox.x, areaY + areaH + 2, { text: "target", fontSize: fs - 2, color: COLOR_GRAY }));
  out.push(prim("text", liveBox.x, areaY + areaH + 2, { text: "you", fontSize: fs - 2, color: COLOR_GRAY }));
  out.push(prim("rect", liveBox.x, liveBox.y, { width: liveBox.width, height: liveBox.height, color: "#FFFFFF44", lineWidth: 1 }));

  // live hand: full skeleton when hand.image has 21 points, else wrist dot
  const img = hand && validImage(hand.image) ? hand.image : null;
  if (img) {
    const xs = img.map((p: any) => Number(p.x));
    const ys = img.map((p: any) => Number(p.y));
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const sx = (maxX - minX) || 0.01, sy = (maxY - minY) || 0.01;
    const inner = 8;
    const scale = Math.min((liveBox.width - inner * 2) / sx, (liveBox.height - inner * 2) / sy);
    const ox = liveBox.x + (liveBox.width - sx * scale) / 2;
    const oy = liveBox.y + (liveBox.height - sy * scale) / 2;
    const pt = (i: number) => [ox + (xs[i] - minX) * scale, oy + (ys[i] - minY) * scale];
    for (const bone of HAND_BONES) {
      const a = pt(bone[0]), b = pt(bone[1]);
      const color = bone[2] >= 0 ? fingerColors[bone[2]] : COLOR_GRAY;
      out.push(prim("line", a[0], a[1], { x2: Math.round(b[0]), y2: Math.round(b[1]), color, lineWidth: 3 }));
    }
    for (let i = 0; i < 21; i++) {
      const p = pt(i);
      out.push(prim("point", p[0], p[1], { width: 6, color: COLOR_WHITE }));
    }
  } else if (hand && hand.position && Number.isFinite(Number(hand.position.x)) && Number.isFinite(Number(hand.position.y))) {
    const px = liveBox.x + clamp01(Number(hand.position.x)) * liveBox.width;
    const py = liveBox.y + clamp01(Number(hand.position.y)) * liveBox.height;
    const inset = 6;
    out.push(prim("point", Math.min(Math.max(px, liveBox.x + inset), liveBox.x + liveBox.width - inset),
      Math.min(Math.max(py, liveBox.y + inset), liveBox.y + liveBox.height - inset), { width: 12, color: COLOR_WHITE }));
  }

  // per-finger status bars + labels
  const rowY = areaY + areaH + fs * 2;
  const colW = Math.floor((w - pad * 2) / 5);
  match.fingers.forEach((f: any, i: number) => {
    const cx = x + pad + i * colW;
    const color = statusColor(f.status);
    out.push(prim("line", cx, rowY, { x2: cx + colW - 8, y2: rowY, color, lineWidth: 6 }));
    const mark = f.status === "unknown" ? "?" : f.ok ? "\u2713" : "\u2717";
    const want = f.expected ? "up" : "fold";
    out.push(prim("text", cx, rowY + 6, { text: mark + " " + String(f.name).slice(0, 5), fontSize: fs - 1, color }));
    out.push(prim("text", cx, rowY + 6 + fs + 2, { text: want, fontSize: fs - 3, color: COLOR_GRAY }));
  });

  // hold progress bar (outline + thick fill line)
  const barY = rowY + 6 + fs * 2 + 14;
  const barX = x + pad, barW = w - pad * 2;
  out.push(prim("rect", barX, barY - 6, { width: barW, height: 12, color: COLOR_WHITE, lineWidth: 1 }));
  const prog = celebrate ? 1 : clamp01(Number(hold.progress) || 0);
  if (prog > 0.01) {
    out.push(prim("line", barX + 3, barY, { x2: Math.round(barX + 3 + (barW - 6) * prog), y2: Math.round(barY),
      color: celebrate ? COLOR_GREEN : COLOR_AMBER, lineWidth: 6 }));
  }

  // status text (wrapped to fit the box)
  const text = celebrate ? "I love you \u2714" : statusText(hold, match, offline);
  const maxChars = Math.max(10, Math.floor((w - pad * 2) / (fs * 0.62)));
  wrapText(text, maxChars).slice(0, 2).forEach((line, i) => {
    out.push(prim("text", x + pad, barY + 14 + i * (fs + 4), {
      text: line, fontSize: celebrate ? fs + 4 : fs, color: celebrate ? COLOR_GREEN : offline ? COLOR_RED : COLOR_WHITE }));
  });
  return out;
}


