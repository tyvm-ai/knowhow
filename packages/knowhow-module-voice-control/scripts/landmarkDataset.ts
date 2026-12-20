/**
 * Landmark clip dataset: schema `knowhow-landmark-clip/v1` (JSONL / JSONL.gz,
 * one clip per line). See docs/landmark-eval.md. Pure helpers, no network.
 */
import { readFileSync } from "fs";
import { gunzipSync } from "zlib";

export const SCHEMA = "knowhow-landmark-clip/v1";
export type P3 = { x: number; y: number; z?: number };
export type Frame = {
  t?: number;
  hands: P3[][];
  image?: P3[][];
  sides?: string[];
  body?: { x: number; y: number; z: number; visibility: number }[];
};
export type Clip = {
  schema: string;
  id: string;
  label?: string;
  negative?: boolean;
  split?: "train" | "test";
  signer?: string;
  source?: string;
  aspect?: number;
  fps?: number;
  frames: Frame[];
};

const fin = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const pts = (a: unknown, n: number) =>
  Array.isArray(a) && a.length === n && a.every((p) => p && fin(p.x) && fin(p.y));

/** Throws a descriptive Error when a clip violates the schema. */
export function validateClip(c: any, where = "clip"): Clip {
  const bad = (m: string) => {
    throw new Error(`${where}: ${m}`);
  };
  if (!c || typeof c !== "object") bad("not an object");
  if (c.schema !== SCHEMA) bad(`schema must be ${SCHEMA}`);
  if (typeof c.id !== "string" || !c.id) bad("id required");
  where = `clip ${c.id}`;
  if (!c.negative && (typeof c.label !== "string" || !c.label.trim()))
    bad("label required for non-negative clips");
  if (c.split !== undefined && c.split !== "train" && c.split !== "test")
    bad("split must be train|test");
  if (c.aspect !== undefined && !(fin(c.aspect) && c.aspect > 0 && c.aspect <= 10))
    bad("aspect must be in (0,10]");
  if (!Array.isArray(c.frames) || !c.frames.length) bad("frames required");
  let last = -Infinity;
  c.frames.forEach((f: any, i: number) => {
    if (!f || !Array.isArray(f.hands) || f.hands.length > 2) bad(`frame ${i}: hands must be an array of <=2`);
    if (!f.hands.every((h: any) => pts(h, 21))) bad(`frame ${i}: each hand needs 21 {x,y,z} points`);
    if (f.image !== undefined && !(Array.isArray(f.image) && f.image.length === f.hands.length && f.image.every((h: any) => pts(h, 21))))
      bad(`frame ${i}: image must match hands (21 points each)`);
    if (f.sides !== undefined && !(Array.isArray(f.sides) && f.sides.length === f.hands.length && f.sides.every((s: string) => ["Left", "Right", "Unknown"].includes(s))))
      bad(`frame ${i}: sides must match hands`);
    if (f.body !== undefined && !(pts(f.body, 33) && f.body.every((p: any) => fin(p.z) && fin(p.visibility) && p.visibility >= 0 && p.visibility <= 1)))
      bad(`frame ${i}: body needs 33 {x,y,z,visibility}`);
    if (f.t !== undefined) {
      if (!fin(f.t) || f.t < last) bad(`frame ${i}: t must be monotonic`);
      last = f.t;
    }
  });
  return c as Clip;
}

/** Parse JSONL text; returns clips and per-line errors (bad lines never abort the load). */
export function parseJsonl(text: string, name = "input") {
  const clips: Clip[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    try {
      clips.push(validateClip(JSON.parse(line), `${name}:${i + 1}`));
    } catch (e: any) {
      errors.push(e.message.startsWith(`${name}:${i + 1}`) || /^clip /.test(e.message) ? e.message : `${name}:${i + 1}: ${e.message}`);
    }
  });
  const seen = new Set<string>();
  return {
    clips: clips.filter((c) => (seen.has(c.id) ? (errors.push(`duplicate id ${c.id}`), false) : (seen.add(c.id), true))),
    errors,
  };
}

export function loadClips(file: string) {
  const raw = readFileSync(file);
  const text = (file.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
  return parseJsonl(text, file);
}

function hash(s: string) {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  // Final avalanche so short, similar ids (S0, S1...) spread across [0,1).
  h = Math.imul(h ^ (h >>> 16), 2246822507) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Assign each clip a split. Explicit `split` wins. Otherwise whole signers (or
 * the clip id when `signer` is absent) are ranked by hash and the first
 * round(fraction * count), at least 1 and leaving at least 1 train unit when
 * there are 2+, are held out. Negatives without a split default to test.
 */
export function assignSplits(clips: Clip[], testFraction = 0.3) {
  const unit = (c: Clip) => c.signer ?? c.id;
  const units = [...new Set(clips.filter((c) => !c.split && !c.negative).map(unit))].sort(
    (a, b) => hash(a) - hash(b) || (a < b ? -1 : 1)
  );
  const k = units.length < 2 ? 0 : Math.min(units.length - 1, Math.max(1, Math.round(units.length * testFraction)));
  const held = new Set(units.slice(0, k));
  return clips.map((c) => ({
    clip: c,
    split: (c.split ?? (c.negative || held.has(unit(c)) ? "test" : "train")) as "train" | "test",
  }));
}

/** Uniformly resample to n frames (nearest neighbour) so speed/fps do not matter. */
export function resample<T>(frames: T[], n: number): T[] {
  if (!frames.length || n < 1) return [];
  if (n === 1) return [frames[Math.floor(frames.length / 2)]];
  if (frames.length === 1) return Array.from({ length: n }, () => frames[0]);
  return Array.from({ length: n }, (_, i) => frames[Math.round((i * (frames.length - 1)) / (n - 1))]);
}

/** Drop leading/trailing frames that show neither hands nor body (keeps all if none do). */
export function trimEmpty(frames: Frame[]): Frame[] {
  const has = (f: Frame) => f.hands.length > 0;
  const a = frames.findIndex(has);
  if (a < 0) return frames;
  let b = frames.length - 1;
  while (!has(frames[b])) b--;
  return frames.slice(a, b + 1);
}
