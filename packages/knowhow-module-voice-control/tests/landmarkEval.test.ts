import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gzipSync } from "zlib";
import { evaluate, main, trainedName } from "../scripts/landmarkEval";
import { makeClip, syntheticDataset } from "../scripts/landmarkSynthetic";

// NOTE: all data here is SYNTHETIC. Thresholds come from observed runs of the
// deterministic generator and say nothing about real ASL Citizen/WLASL data.
let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "lm-eval-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const jsonl = (cs: any[]) => cs.map((c) => JSON.stringify(c)).join("\n") + "\n";

test("trainedName avoids built-in names", () => {
  expect(trainedName("Fist")).toBe("ASL Fist");
  expect(trainedName("  book ")).toBe("book");
  expect(trainedName("")).toBe("unnamed");
});

test("synthetic end-to-end: signer-level split, demo training, structured report", () => {
  const r: any = evaluate({ clips: syntheticDataset() });
  expect(r.counts.clips).toBe(96);
  expect(r.counts.trainFailures).toBe(0);
  expect(r.counts.trainedLabels).toBe(4);
  // Positive signers are disjoint from training signers.
  const posTest = r.clips.filter((c: any) => !c.negative).map((c: any) => c.signer);
  expect(posTest.some((s: string) => r.signers.train.includes(s))).toBe(false);
  expect(r.training.demoTypes.PEACE[0]).toBe("body");
  expect(r.positives.total).toBeGreaterThan(8);
  expect(r.positives.recall).toBeGreaterThan(0.25); // chance is 1/4 per clip
  expect(r.positives.recall).toBeGreaterThanOrEqual(0.75); // observed 0.875
  expect(Object.keys(r.positives.confusion).sort()).toEqual(["FIST", "FLAT", "PEACE", "POINT"]);
  expect(r.negatives.total).toBe(r.clips.filter((c: any) => c.negative).length);
  // Observed: a loose open-hand template also fires on relaxed/flailing negatives.
  expect(r.negatives.fpRate).toBeLessThan(0.75);
  // Empty-frame and clearly different pose negatives must not fire.
  expect(r.clips.filter((c: any) => c.id.startsWith("neg-empty") && c.fired.length)).toEqual([]);
  expect(r.clips.filter((c: any) => c.id.startsWith("neg-heldout") && c.fired.length)).toEqual([]);
}, 120000);

test("deterministic and leaves no state on Date.now", () => {
  const real = Date.now;
  const a = evaluate({ clips: syntheticDataset(7, 6) });
  expect(Date.now).toBe(real);
  const b = evaluate({ clips: syntheticDataset(7, 6) });
  expect(b.positives).toEqual(a.positives);
  expect(b.negatives).toEqual(a.negatives);
}, 120000);

test("training failures are reported, not thrown", () => {
  const clips = [...Array(4).keys()].map((s) => makeClip({ label: "Fist", curls: [1, 1, 1, 1, 1] }, `f${s}`, `S${s}`, s + 1));
  const bad = { ...makeClip({ label: "Y", curls: [0, 0, 0, 0, 0] }, "short", "S8", 4), split: "train" as const };
  bad.frames = bad.frames.slice(0, 3);
  const r: any = evaluate({ clips: [...clips.slice(0, 4), bad] });
  expect(r.training.failures.map((f: any) => f.id)).toContain("short");
  expect(r.training.failures[0].error).toMatch(/Too few frames/);
});

test("CLI: jsonl and gz, report file, bad lines skipped", () => {
  const clips = syntheticDataset(7, 6);
  const f = join(dir, "d.jsonl"), g = join(dir, "d.jsonl.gz"), out = join(dir, "r.json");
  writeFileSync(f, jsonl(clips) + "{broken\n");
  writeFileSync(g, gzipSync(jsonl(clips)));
  const lines: string[] = [];
  expect(main(["--data", f, "--out", out], (s) => lines.push(s))).toBe(0);
  expect(lines.join("\n")).toMatch(/skipped: .*:\d+/);
  expect(lines.join("\n")).toMatch(/POSITIVES: recall/);
  const rep = JSON.parse(readFileSync(out, "utf8"));
  expect(rep.schema).toBe("knowhow-landmark-eval/v1");
  const l2: string[] = [];
  expect(main(["--data", g], (s) => l2.push(s))).toBe(0);
  expect(main(["--data", g, "--min-recall", "1.01"], () => {})).toBe(1);
}, 180000);

test("CLI: usage and dataset errors exit 2 with a clear message", () => {
  const say = (a: string[]) => {
    const l: string[] = [];
    return { code: main(a, (s) => l.push(s)), text: l.join("\n") };
  };
  expect(say([]).code).toBe(2);
  expect(say(["--data", join(dir, "missing.jsonl")]).text).toMatch(/cannot read dataset/);
  const empty = join(dir, "e.jsonl");
  writeFileSync(empty, "");
  expect(say(["--data", empty]).text).toMatch(/no valid clips/);
  const one = join(dir, "one.jsonl");
  writeFileSync(one, jsonl([makeClip({ label: "A", curls: [0, 0, 0, 0, 0] }, "a", "S1", 1)]));
  const r = say(["--data", one]);
  expect(r.code).toBe(2);
  expect(r.text).toMatch(/no held-out test clips/);
  expect(say(["--synthetic", "--test-fraction", "2"]).code).toBe(2);
});
