import { existsSync, mkdtempSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { archiveDir, archiveSamples, listArchive, readArchiveSession, removeArchiveSession, restorableSamples, runOfGroup, summarizeArchive } from "../src/eyeTrainingArchive";

const mon = { x: 0, y: 0, width: 1000, height: 800 };
const cams = [{ label: "Cam A" }, { label: "Cam B" }];
const s = (g: string, x = 1, y = 2) => ({ c: [Array(13).fill(0.1), null] as (number[] | null)[], x, y, g });
const dir = () => mkdtempSync(join(tmpdir(), "knowhow-eye-archive-"));
const base = { monitorKey: "0,0,1000x800", monitor: mon, cameras: cams };

describe("eye training archive", () => {
  test("runOfGroup parses runs and falls back to legacy", () => {
    expect(runOfGroup("0,0,1000x800#abc:3")).toBe("abc");
    expect(runOfGroup("dot-1")).toBe("legacy");
    expect(runOfGroup(undefined)).toBe("legacy");
  });

  test("saving is idempotent and merges dot groups across saves of the same run", () => {
    const d = dir();
    archiveSamples(d, { ...base, samples: [s("k#r1:0"), s("k#r1:0"), s("k#r1:1")] });
    archiveSamples(d, { ...base, samples: [s("k#r1:0"), s("k#r1:1")] });
    let [meta] = listArchive(d);
    expect(listArchive(d)).toHaveLength(1);
    expect(meta).toMatchObject({ run: "r1", dots: 2, rows: 2 });
    archiveSamples(d, { ...base, samples: [s("k#r1:2")] });
    [meta] = listArchive(d);
    expect(meta).toMatchObject({ dots: 3, rows: 3 });
    expect(readArchiveSession(d, meta.id)?.samples).toHaveLength(3);
  });

  test("separates runs and stores metadata", () => {
    const d = dir();
    archiveSamples(d, { ...base, samples: [s("k#a:0"), s("k#b:0")], session: { quality: { keptFramePct: 80 } }, displayIdentity: [1, 2, 3] });
    const metas = listArchive(d);
    expect(metas.map((m) => m.run).sort()).toEqual(["a", "b"]);
    expect(metas[0]).toMatchObject({ cameraSignature: "Cam A | Cam B", displayIdentity: [1, 2, 3], quality: { keptFramePct: 80 } });
    expect(summarizeArchive(metas)).toEqual([expect.objectContaining({ sessions: 2, dots: 2, rows: 2 })]);
  });

  test("remove moves files to removed/ and rejects unsafe ids", () => {
    const d = dir();
    archiveSamples(d, { ...base, samples: [s("k#a:0")] });
    const [meta] = listArchive(d);
    expect(removeArchiveSession(d, "../evil")).toBe(false);
    expect(readArchiveSession(d, "../calibration")).toBeUndefined();
    expect(removeArchiveSession(d, meta.id)).toBe(true);
    expect(listArchive(d)).toHaveLength(0);
    expect(readdirSync(join(archiveDir(d), "removed")).length).toBe(2);
    expect(removeArchiveSession(d, meta.id)).toBe(false);
  });

  test("restorableSamples filters by camera setup and by dots already in the working set", () => {
    const d = dir();
    archiveSamples(d, { ...base, samples: [s("k#a:0"), s("k#a:1")] });
    archiveSamples(d, { ...base, monitorKey: "other", samples: [s("o#a:0")] });
    const all = restorableSamples(d, base.monitorKey, cams, new Set());
    expect(all.samples).toHaveLength(2);
    expect(restorableSamples(d, base.monitorKey, cams, new Set(["k#a:0"])).samples.map((x) => x.g)).toEqual(["k#a:1"]);
    expect(restorableSamples(d, base.monitorKey, [{ label: "Different" }], new Set()).samples).toHaveLength(0);
    expect(restorableSamples(d, base.monitorKey, cams, new Set(["k#a:0", "k#a:1"])).sessions).toEqual([]);
    expect(existsSync(archiveDir(d))).toBe(true);
  });
});
