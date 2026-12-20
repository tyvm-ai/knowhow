/**
 * Offline landmark-clip replay/evaluation CLI. Trains custom gestures through
 * handLibrary.frame + edit({type:"demo"}) and scores held-out clips.
 * Usage: see docs/landmark-eval.md. Never downloads data.
 */
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { handLibrary } from "../src/handShapes";
import { assignSplits, Clip, loadClips, resample, trimEmpty } from "./landmarkDataset";
import { syntheticDataset } from "./landmarkSynthetic";

export interface Options {
  clips: Clip[];
  testFraction?: number;
  maxFrames?: number;
  stepMs?: number;
  workdir?: string;
}
const STEP = 70;
type Lib = ReturnType<typeof handLibrary>;

/** Replays one clip under a controlled clock; restores Date.now afterwards. */
function replay(lib: Lib, clip: Clip, clock: { now: number }, maxFrames: number, stepMs: number) {
  const frames = trimEmpty(clip.frames);
  const use = frames.length > maxFrames ? resample(frames, maxFrames) : frames;
  const real = Date.now;
  const timestamps: number[] = [];
  const fired = new Set<string>();
  try {
    Date.now = () => clock.now;
    for (const f of use) {
      clock.now += stepMs;
      const r: any = lib.frame({
        hands: f.hands as any,
        image: (f.image ?? f.hands) as any,
        sides: (f.sides ?? []) as any,
        body: f.body as any,
        aspect: clip.aspect ?? 1,
      });
      timestamps.push(r.timestamp);
      for (const n of r.active ?? []) fired.add(String(n));
      for (const e of r.events ?? []) fired.add(String(typeof e === "string" ? e : e.name));
    }
  } finally {
    Date.now = real;
  }
  return { timestamps, fired, frames: use.length };
}

/** Avoid colliding with built-in/reserved gesture names. */
export function trainedName(label: string) {
  const n = label.replace(/[\x00-\x1f]/g, " ").trim().slice(0, 44) || "unnamed";
  return /^(swipe (left|right)|unknown|fist|pinch|wave|thumbs (up|down)|open|point|peace|ok)\b/i.test(n) || n.length < 1
    ? `ASL ${n}`
    : n;
}
const lc = (s: string) => s.toLowerCase();

export function evaluate(o: Options) {
  const maxFrames = Math.min(40, o.maxFrames ?? 40), stepMs = o.stepMs ?? STEP;
  const dir = o.workdir ?? mkdtempSync(join(tmpdir(), "landmark-eval-"));
  const file = join(dir, "gestures.json");
  const split = assignSplits(o.clips, o.testFraction ?? 0.3);
  const train = split.filter((s) => s.split === "train" && !s.clip.negative).map((s) => s.clip);
  const test = split.filter((s) => s.split === "test").map((s) => s.clip);
  const clock = { now: Date.now() };
  const names: Record<string, string> = {};
  const failures: { id: string; label: string; error: string }[] = [];
  const types: Record<string, string[]> = {};
  const demos: Record<string, number> = {};
  const lib = handLibrary(file);
  for (const clip of train) {
    const name = trainedName(clip.label!);
    try {
      const r = replay(lib, clip, clock, maxFrames, stepMs);
      if (r.timestamps.length < 6) throw Error(`Too few frames (${r.timestamps.length} < 6)`);
      const out = lib.edit({ type: "demo", name, timestamps: r.timestamps }, false);
      const mine = out.custom.find((s: any) => lc(s.name) === lc(name))!;
      names[clip.label!] = mine.name;
      demos[clip.label!] = (demos[clip.label!] ?? 0) + 1;
      (types[clip.label!] ??= []).push(mine.type ?? "template");
    } catch (e: any) {
      failures.push({ id: clip.id, label: clip.label!, error: e.message });
    }
    clock.now += 2000;
  }
  // Fresh library from the saved file: proves persistence, no replay state leaks.
  const trained = handLibrary(file).library().custom.map((s: any) => s.name as string);
  const trainedSet = new Set(trained.map(lc));
  const labelOf = new Map(Object.entries(names).map(([l, n]) => [lc(n), l]));
  const pos: any = { total: 0, correct: 0, strict: 0, confused: 0, missed: 0, ambiguous: 0, untrained: 0, perClass: {}, confusion: {} };
  const neg: any = { total: 0, falsePositives: 0, fpRate: 0, fired: {}, byClip: [] };
  const unseen: any = { total: 0, fired: 0 };
  const clipResults: any[] = [];
  for (const clip of test) {
    const ev = handLibrary(file);
    const r = replay(ev, clip, clock, maxFrames, stepMs);
    clock.now += 2000;
    const set = [...r.fired].filter((n) => trainedSet.has(lc(n))).map((n) => labelOf.get(lc(n)) ?? n);
    const fired = [...new Set(set)].sort();
    clipResults.push({ id: clip.id, label: clip.label, negative: !!clip.negative, signer: clip.signer, fired });
    if (clip.negative) {
      neg.total++;
      if (fired.length) {
        neg.falsePositives++;
        neg.byClip.push({ id: clip.id, fired });
        for (const f of fired) neg.fired[f] = (neg.fired[f] ?? 0) + 1;
      }
      continue;
    }
    const label = clip.label!;
    if (!names[label]) {
      // Label never trained (only in test split, or all demos failed): cannot be recalled.
      unseen.total++;
      if (fired.length) unseen.fired++;
      pos.untrained++;
      continue;
    }
    const pc = (pos.perClass[label] ??= { n: 0, correct: 0, confused: 0, missed: 0, recall: 0 });
    const row = (pos.confusion[label] ??= {});
    pos.total++;
    pc.n++;
    const pred = fired.includes(label) ? label : fired.length === 1 ? fired[0] : fired.length ? "multiple" : "none";
    row[pred] = (row[pred] ?? 0) + 1;
    if (fired.includes(label)) {
      pos.correct++;
      pc.correct++;
      if (fired.length === 1) pos.strict++;
      else pos.ambiguous++;
    } else if (fired.length) {
      pos.confused++;
      pc.confused++;
    } else {
      pos.missed++;
      pc.missed++;
    }
  }
  for (const pc of Object.values<any>(pos.perClass)) pc.recall = pc.n ? pc.correct / pc.n : 0;
  pos.recall = pos.total ? pos.correct / pos.total : 0;
  pos.strictRecall = pos.total ? pos.strict / pos.total : 0;
  neg.fpRate = neg.total ? neg.falsePositives / neg.total : 0;
  const signers = (c: Clip[]) => [...new Set(c.map((x) => x.signer ?? "?"))].sort();
  const report = {
    schema: "knowhow-landmark-eval/v1",
    config: { testFraction: o.testFraction ?? 0.3, maxFrames, stepMs },
    counts: { clips: o.clips.length, train: train.length, test: test.length, trainedLabels: trained.length, trainFailures: failures.length, testNegatives: neg.total, testPositives: pos.total + pos.untrained },
    signers: { train: signers(train), test: signers(test.filter((c) => !c.negative)), negatives: signers(test.filter((c) => c.negative)) },
    training: { trained, demosPerLabel: demos, demoTypes: types, failures },
    positives: pos,
    negatives: neg,
    unseenLabelTests: unseen,
    clips: clipResults,
  };
  if (!o.workdir) rmSync(dir, { recursive: true, force: true });
  return report;
}

export function summarize(r: ReturnType<typeof evaluate>, note = "") {
  const pct = (x: number) => (100 * x).toFixed(1) + "%";
  const L = [`Landmark evaluation${note ? ` (${note})` : ""}`];
  L.push(`clips ${r.counts.clips}: train ${r.counts.train}, test ${r.counts.test} (${r.counts.testPositives} positive, ${r.counts.testNegatives} negative); train failures ${r.counts.trainFailures}`);
  L.push(`signers train=[${r.signers.train}] held-out positives=[${r.signers.test}]`);
  const p = r.positives;
  L.push(`POSITIVES: recall ${p.correct}/${p.total} = ${pct(p.recall)} (strict ${pct(p.strictRecall)}); confused ${p.confused}, missed ${p.missed}, ambiguous ${p.ambiguous}, untrained-label ${p.untrained}`);
  for (const [l, c] of Object.entries<any>(p.perClass)) L.push(`  ${l}: ${c.correct}/${c.n} (${pct(c.recall)}) confusion ${JSON.stringify(r.positives.confusion[l])}`);
  L.push(`NEGATIVES: false positives ${r.negatives.falsePositives}/${r.negatives.total} = ${pct(r.negatives.fpRate)} ${JSON.stringify(r.negatives.fired)}`);
  for (const f of r.training.failures.slice(0, 10)) L.push(`  train failure ${f.id}: ${f.error}`);
  return L.join("\n");
}

function arg(a: string[], k: string) {
  const i = a.indexOf(k);
  return i < 0 ? undefined : a[i + 1];
}
export function main(argv: string[], out = console.log): number {
  const err = (m: string) => (out(`error: ${m}\nusage: landmarkEval (--data file.jsonl[.gz] | --synthetic) [--out report.json] [--test-fraction 0.3] [--max-frames 40] [--workdir dir] [--min-recall x]`), 2);
  const data = arg(argv, "--data"), synthetic = argv.includes("--synthetic");
  if (!data === !synthetic) return err("give exactly one of --data or --synthetic");
  const num = (k: string, d: number) => {
    const v = arg(argv, k);
    return v === undefined ? d : Number(v);
  };
  const tf = num("--test-fraction", 0.3), mf = num("--max-frames", 40), minRecall = num("--min-recall", NaN);
  if (!(tf > 0 && tf < 1) || !(mf >= 6)) return err("--test-fraction in (0,1), --max-frames >= 6");
  let clips: Clip[];
  try {
    const l = data ? loadClips(data) : { clips: syntheticDataset(), errors: [] as string[] };
    l.errors.slice(0, 20).forEach((e) => out(`skipped: ${e}`));
    clips = l.clips;
  } catch (e: any) {
    return err(`cannot read dataset: ${e.message}`);
  }
  if (!clips.length) return err("no valid clips");
  let report;
  try {
    report = evaluate({ clips, testFraction: tf, maxFrames: mf, workdir: arg(argv, "--workdir") });
  } catch (e: any) {
    return err(e.message);
  }
  if (!report.counts.test) return err("no held-out test clips: add signers or set \"split\":\"test\"");
  if (!report.counts.trainedLabels) return err("no training clip succeeded; see failures: " + JSON.stringify(report.training.failures.slice(0, 3)));
  const o = arg(argv, "--out");
  const full = { ...report, synthetic, data: data ?? "synthetic", note: synthetic ? "SYNTHETIC data: not evidence of real-world accuracy" : undefined };
  if (o) writeFileSync(o, JSON.stringify(full, null, 2));
  out(summarize(report, synthetic ? "SYNTHETIC data" : data));
  return Number.isFinite(minRecall) && report.positives.recall < minRecall ? 1 : 0;
}
if (require.main === module) process.exit(main(process.argv.slice(2)));
