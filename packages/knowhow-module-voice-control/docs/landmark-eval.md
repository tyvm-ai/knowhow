# Offline landmark replay / evaluation

Replays recorded hand (+ optional body) landmark clips through
`handLibrary.frame`, trains custom gestures through the demo path
(`edit({type:"demo", ...})`) and scores **held-out** clips. Everything runs
offline. **The repo ships no dataset and downloads none.** ASL Citizen and WLASL
are restricted/licensed: obtain and license them yourself, then convert locally.

Files: `scripts/landmarkEval.ts` (CLI), `scripts/landmarkDataset.ts` (schema,
splits), `scripts/landmarkSynthetic.ts` (synthetic generator),
`scripts/landmarkConvert.py` (optional converter), tests in
`tests/landmarkEval.test.ts` and `tests/landmarkDataset.test.ts`.

## Run

```sh
cd packages/knowhow-module-voice-control
# built-in synthetic smoke dataset (NOT real data)
../../node_modules/.bin/ts-node --transpile-only scripts/landmarkEval.ts --synthetic --out report.json
# your converted data
../../node_modules/.bin/ts-node --transpile-only scripts/landmarkEval.ts --data clips.jsonl.gz --out report.json
```

Flags: `--data file.jsonl[.gz]` | `--synthetic` (exactly one), `--out report.json`,
`--test-fraction 0.3`, `--max-frames 40` (max 40), `--workdir dir` (keep the
trained `gestures.json`), `--min-recall x` (exit 1 if recall is lower).
Exit codes: 0 ok, 1 below `--min-recall`, 2 usage/schema/dataset error
(unreadable file, no valid clips, no held-out test clips, nothing trained).
Poor accuracy alone never fails the run. Malformed lines are skipped and listed.

## Schema `knowhow-landmark-clip/v1`

JSONL (or `.jsonl.gz`), one clip per line:

| field | notes |
|---|---|
| `schema` | must be `"knowhow-landmark-clip/v1"` |
| `id` | unique string (duplicates are skipped) |
| `label` | required unless `negative` |
| `negative` | `true`: must NOT trigger any trained gesture; label optional |
| `split` | `train` / `test`; if omitted, whole **signers** are held out (hash order, `--test-fraction`); without `signer`, the id is the unit. Negatives default to test |
| `signer`, `source` | free strings |
| `aspect` | width/height of the image (default 1), in (0,10] |
| `fps` | informational |
| `frames[]` | `t?` (ms, non-decreasing), `hands` (0–2 × 21 `{x,y,z}`), `image?` (same length, 21 normalized points per hand), `sides?` (`Left`/`Right`/`Unknown`, same length), `body?` (33 `{x,y,z,visibility}`, visibility in [0,1]) |

Conventions: nothing is mirrored. `hands` are 21 world landmarks (metres,
MediaPipe style); `image` is the normalized image-space landmarks of the same
hands; `body` is in the same normalized image space as `image`. If `image` is
absent, `hands` is used for it. Example (truncated):

```json
{"schema":"knowhow-landmark-clip/v1","id":"clip1","label":"book","signer":"P03","split":"test","source":"local","aspect":1.778,"fps":12,"frames":[{"t":0,"hands":[[{"x":0,"y":0,"z":0}, "... 21 points"]],"image":[["... 21"]],"sides":["Right"],"body":[{"x":0.5,"y":0.3,"z":0,"visibility":0.99}, "... 33"]}]}
```

## Converting licensed video (optional, local)

`scripts/landmarkConvert.py manifest.csv out.jsonl.gz --hand-model hand_landmarker.task [--pose-model pose_landmarker_lite.task] --fps 12`
needs `pip install mediapipe opencv-python` and model files you download
yourself. Manifest columns: `path,label[,signer][,split][,negative]`. It samples
at ~10–15 fps, never flips frames, and imports mediapipe/cv2 guarded with an
install hint. Mapping: ASL Citizen's split CSVs give video file, participant and
gloss; WLASL's `WLASL_v0.3.json` gives gloss, `signer_id`, `split`, `video_id`
(many WLASL videos are no longer retrievable). It is syntax-checked
(`python3 -m py_compile`) but **has not been executed**: mediapipe is not
installed here and no clips are available.

## How it works

* **Replay clock.** `frame()` stamps `Date.now()`, resets after >450 ms gaps and
  demos need 6–40 frames within 30 s. The evaluator therefore temporarily
  replaces `Date.now` with a controlled clock advancing 70 ms per frame (restored
  in `finally`) and resamples clips longer than `--max-frames` (≤40). Empty
  leading/trailing frames are trimmed.
* **Train.** For each non-negative train clip: replay through a library, then
  `edit({type:"demo", name:label, timestamps})` with the timestamps `frame()`
  returned. Repeat clips of one label are additional demos. Labels that collide
  with built-ins (`Fist`, `Pinch`, …) are prefixed `ASL `. Failures (too few
  frames, "Body library full", "Maximum ten examples per pose", name in use,
  caps of 256 shapes/32 recordings/32 body examples) are recorded under
  `training.failures`, never thrown.
* **Evaluate.** The saved `gestures.json` is reloaded into a fresh
  `handLibrary` per test clip (no leaked state). A clip "fires" a label if the
  custom label appears in `active` or `events` at any frame. Built-in gestures
  (Wave, Fist, …) are ignored.
  * Positive: correct if its own label fired (strict = it was the only one),
    confused if only other labels fired, missed if nothing fired.
  * Negative: false positive if any trained label fired.
* **Report** (`knowhow-landmark-eval/v1`): counts, signers, training
  details, positives (per-class recall + confusion matrix with a `none` column),
  negatives (FP rate, which labels fired), per-clip results.

## Actual result (SYNTHETIC data, `--synthetic`, seed 7)

Deterministic run, full JSON in `docs/landmark-eval.sample-report.json`:

```
clips 96: train 32, test 64 (16 positive, 48 negative); train failures 0
signers train=[S0,S1,S11,S3,S5,S6,S7,S8] held-out positives=[S10,S2,S4,S9]
POSITIVES: recall 14/16 = 87.5% (strict 87.5%); confused 0, missed 2, ambiguous 0, untrained-label 0
  FLAT: 4/4  FIST: 4/4  POINT: 4/4  PEACE: 2/4 (confusion {"none":2,"PEACE":2})
NEGATIVES: false positives 24/48 = 50.0% {"FLAT":24}
```

The 12 synthetic signers each have FLAT/FIST/POINT/PEACE clips (PEACE also
carries body landmarks and trains as a `body` gesture) plus four negatives:
relaxed hand, an untrained shape, a flailing hand, and empty frames. The 24
false positives are all the relaxed-hand and flailing-hand negatives firing the
loose open-hand `FLAT` template; the untrained-shape and empty-frame negatives
never fired. There are no confusions between trained classes and 2 PEACE
misses (cause not investigated; PEACE trains as a body gesture from 8 demos).

**These numbers are not an ASL Citizen / WLASL result.** No real run was
possible (restricted data absent), so no real-data accuracy claim is made.

## Limitations

* Synthetic results measure the pipeline, not real sign recognition.
* The engine is built for a few user-defined gestures (poses, short motions,
  body postures), not as a general sign-language recognizer; thousands of
  glosses will hit library caps (256 shapes, 32 recordings, 32 body examples,
  10 examples per pose).
* Demos use ≤40 frames per clip; longer signs are resampled and lose detail.
* The only hold-out is a signer-level split (no cross-validation, no
  confidence intervals; small test sets are noisy).
* The converter was not executed here (mediapipe/cv2 not installed).
* Replay correctness depends on the controlled clock (70 ms/frame; real fps
  differs) and on landmark conventions (unmirrored, same image space for `body`).
* Negatives are only as good as the ones you supply; "fires at any frame in a
  clip" is a lenient positive criterion and a strict negative one.
* Built-in gestures are ignored, so a clip is scored only against trained labels.
