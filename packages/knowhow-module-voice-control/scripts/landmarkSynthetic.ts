/**
 * Deterministic SYNTHETIC landmark clips for self-tests/smoke runs of the
 * evaluator. Not evidence of real-world accuracy (see docs/landmark-eval.md).
 */
import { Clip, Frame, SCHEMA } from "./landmarkDataset";

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}
const gauss = (r: () => number) =>
  Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());

/** Curl 0 (straight) .. 1 (fully folded) per finger, thumb to pinky. */
export type Curls = [number, number, number, number, number];
const BASES = [
  [-0.03, -0.02], [-0.032, -0.09], [-0.006, -0.095], [0.02, -0.09], [0.042, -0.078],
];
const SEG = [[0.035, 0.03, 0.025], [0.04, 0.025, 0.02], [0.045, 0.028, 0.022], [0.042, 0.026, 0.02], [0.033, 0.02, 0.018]];

/** 21 world landmarks (metres); palm faces camera, fingers point up (-y). */
export function worldHand(curls: Curls, scale = 1): { x: number; y: number; z: number }[] {
  const out = [{ x: 0, y: 0, z: 0 }];
  for (let f = 0; f < 5; f++) {
    let [x, y] = BASES[f], z = 0;
    // Thumb abducts sideways; other fingers point up then curl toward the palm (+z).
    let ang = f === 0 ? -0.9 : 0;
    const dirx = f === 0 ? -1 : 0;
    out.push({ x: x * scale, y: y * scale, z });
    for (let j = 0; j < 3; j++) {
      ang += curls[f] * (f === 0 ? 0.5 : 1.35);
      const L = SEG[f][j] * scale;
      if (f === 0) {
        x += dirx * Math.cos(ang * 0.4) * L * 0.7;
        y += -Math.cos(ang) * L;
        z += Math.sin(ang) * L * 0.5;
      } else {
        y += -Math.cos(ang) * L;
        z += Math.sin(ang) * L;
      }
      out.push({ x: x * scale / scale, y, z });
    }
  }
  return out;
}

export interface Spec {
  label?: string;
  negative?: boolean;
  /** Pose per segment; path moves the wrist (normalized image units). */
  curls: Curls;
  path?: (u: number) => { x: number; y: number };
  /** Attach body landmarks; 'up' raises the right wrist/arm above the shoulder. */
  body?: "down" | "up";
}

export function makeClip(spec: Spec, id: string, signer: string, seed: number, extra: Partial<Clip> = {}): Clip {
  const r = rng(seed);
  const aspect = 16 / 9, n = 20 + Math.floor(r() * 10);
  const scale = 0.85 + r() * 0.3;
  const home = { x: 0.35 + r() * 0.3, y: 0.55 + r() * 0.1 };
  const curlJ = spec.curls.map((c) => Math.min(1, Math.max(0, c + gauss(r) * 0.04))) as Curls;
  const frames: Frame[] = [];
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1);
    const off = spec.path ? spec.path(u) : { x: 0, y: 0 };
    const w = worldHand(curlJ.map((c) => c + gauss(r) * 0.02) as Curls, scale);
    const cx = home.x + off.x, cy = home.y + off.y;
    const k = 2.2;
    const image = w.map((p) => ({ x: cx + (p.x * k) / aspect + gauss(r) * 0.001, y: cy + p.y * k + gauss(r) * 0.001, z: p.z }));
    const fr: Frame = { t: i * 66, hands: [w], image: [image], sides: ["Right"] };
    if (spec.body) {
      const body = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.7, z: 0, visibility: 1 }));
      Object.assign(body[11], { x: 0.65, y: 0.45 });
      Object.assign(body[12], { x: 0.35, y: 0.45 });
      Object.assign(body[0], { x: 0.5, y: 0.25 });
      const wy = spec.body === "up" ? 0.2 : 0.75;
      Object.assign(body[16], { x: 0.3 + gauss(r) * 0.01, y: wy + gauss(r) * 0.01 });
      Object.assign(body[14], { x: 0.3, y: (wy + 0.45) / 2 });
      fr.body = body;
    }
    frames.push(fr);
  }
  return { schema: SCHEMA, id, signer, source: "synthetic", aspect, fps: 15, frames, ...extra, ...(spec.negative ? { negative: true } : { label: spec.label }) };
}

const sweep = (u: number) => ({ x: -0.25 + 0.5 * u, y: 0 });
const SIGNS: Record<string, Spec> = {
  FLAT: { curls: [0, 0, 0, 0, 0] },
  FIST: { curls: [0.8, 1, 1, 1, 1] },
  POINT: { curls: [0.8, 0, 1, 1, 1] },
  PEACE: { curls: [0.8, 0, 0, 1, 1], body: "up" },
};
/** Trained glosses plus held-out (never trained) shapes used as negatives. */
export function syntheticDataset(seed = 7, signers = 12, perSigner = 1): Clip[] {
  const clips: Clip[] = [];
  let n = 0;
  for (let s = 0; s < signers; s++)
    for (const [label, spec] of Object.entries(SIGNS))
      for (let k = 0; k < perSigner; k++)
        clips.push(makeClip({ ...spec, label }, `syn-${label}-${s}-${k}`, `S${s}`, seed + 977 * ++n));
  for (let s = 0; s < signers; s++) {
    clips.push(makeClip({ negative: true, curls: [0.3, 0.3, 0.3, 0.3, 0.3] }, `neg-relaxed-${s}`, `S${s}`, seed + 31 * ++n, { label: "OTHER_RELAXED" }));
    clips.push(makeClip({ negative: true, curls: [1, 0, 0, 0, 1] }, `neg-heldout-${s}`, `S${s}`, seed + 31 * ++n, { label: "OTHER_HELDOUT" }));
    clips.push(makeClip({ negative: true, curls: [0.1, 0.5, 0.5, 0.5, 0.5], path: (u) => ({ x: 0.1 * Math.sin(u * 20), y: 0.1 * Math.cos(u * 17) }) }, `neg-flail-${s}`, `S${s}`, seed + 31 * ++n));
    const idle = makeClip({ negative: true, curls: [0, 0, 0, 0, 0] }, `neg-empty-${s}`, `S${s}`, seed + 31 * ++n);
    idle.frames.forEach((f) => { f.hands = []; delete f.image; delete f.sides; });
    clips.push(idle);
  }
  return clips;
}
export { sweep };
