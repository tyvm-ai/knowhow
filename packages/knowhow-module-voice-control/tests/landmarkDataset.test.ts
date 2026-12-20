import { assignSplits, parseJsonl, resample, SCHEMA, trimEmpty, validateClip } from "../scripts/landmarkDataset";
import { makeClip } from "../scripts/landmarkSynthetic";

const good = () => makeClip({ label: "A", curls: [0, 0, 0, 0, 0], body: "up" }, "c1", "S1", 1);

test("accepts a valid clip and rejects schema violations", () => {
  expect(validateClip(good()).id).toBe("c1");
  const mut = (f: (c: any) => void) => {
    const c: any = JSON.parse(JSON.stringify(good()));
    f(c);
    return () => validateClip(c);
  };
  expect(mut((c) => (c.schema = "x"))).toThrow(/schema/);
  expect(mut((c) => delete c.label)).toThrow(/label/);
  expect(mut((c) => c.frames[0].hands[0].pop())).toThrow(/21/);
  expect(mut((c) => (c.frames[3].t = -5))).toThrow(/monotonic/);
  expect(mut((c) => (c.frames[0].body[2].visibility = 3))).toThrow(/body/);
  expect(mut((c) => (c.frames[0].sides = ["Left", "Right"]))).toThrow(/sides/);
  expect(mut((c) => (c.frames = []))).toThrow(/frames/);
  expect(mut((c) => (c.split = "val"))).toThrow(/split/);
});

test("negatives need no label; parseJsonl skips bad and duplicate lines without aborting", () => {
  const neg: any = { ...good(), negative: true, id: "n1" };
  delete neg.label;
  const text = [JSON.stringify(good()), "{not json", JSON.stringify(neg), JSON.stringify(good()), ""].join("\n");
  const { clips, errors } = parseJsonl(text, "f");
  expect(clips.map((c) => c.id)).toEqual(["c1", "n1"]);
  expect(errors).toHaveLength(2);
  expect(errors.join("|")).toMatch(/duplicate id c1/);
});

test("assignSplits holds out whole signers, respects explicit split, negatives default to test", () => {
  const clips = [...Array(10).keys()].flatMap((s) => [0, 1].map((k) => makeClip({ label: "A", curls: [0, 0, 0, 0, 0] }, `a${s}${k}`, `S${s}`, s * 2 + k + 1)));
  clips.push({ ...clips[0], id: "forced", split: "test", signer: "S0" });
  clips.push({ ...clips[0], id: "neg", negative: true });
  const out = assignSplits(clips, 0.3);
  const by = (sp: string) => new Set(out.filter((o) => o.split === sp && !o.clip.negative && o.clip.id !== "forced").map((o) => o.clip.signer));
  expect(by("test").size).toBe(3);
  expect([...by("test")].some((s) => by("train").has(s))).toBe(false);
  expect(out.find((o) => o.clip.id === "forced")!.split).toBe("test");
  expect(out.find((o) => o.clip.id === "neg")!.split).toBe("test");
  expect(assignSplits(clips, 0.3).map((o) => o.split)).toEqual(out.map((o) => o.split));
});

test("resample hits endpoints, handles short clips and n=1", () => {
  const a = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  expect(resample(a, 4)).toEqual([0, 3, 6, 9]);
  expect(resample([5], 3)).toEqual([5, 5, 5]);
  expect(resample(a, 1)).toHaveLength(1);
  expect(resample([], 3)).toEqual([]);
});

test("trimEmpty strips hand-less lead/tail frames", () => {
  const c = good();
  const f = c.frames;
  const e = { ...f[0], hands: [] as any };
  expect(trimEmpty([e, e, f[0], f[1], e]).length).toBe(2);
  expect(trimEmpty([e, e]).length).toBe(2);
  expect(SCHEMA).toBe("knowhow-landmark-clip/v1");
});
