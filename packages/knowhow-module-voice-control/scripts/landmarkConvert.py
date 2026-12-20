#!/usr/bin/env python3
"""Convert YOUR OWN licensed sign videos into knowhow-landmark-clip/v1 JSONL.

This script downloads nothing. Obtain ASL Citizen / WLASL (or any other)
videos yourself and accept their licences/terms first. It was NOT executed in
the repository's CI environment (mediapipe/opencv are not installed there).

    pip install mediapipe opencv-python
    # download hand_landmarker.task and pose_landmarker_*.task from the
    # MediaPipe model page yourself, then:
    python3 landmarkConvert.py manifest.csv out.jsonl.gz \
        --hand-model hand_landmarker.task --pose-model pose_landmarker_lite.task \
        --source asl-citizen --fps 12

manifest.csv columns: path,label[,signer][,split][,negative]
  path     video file (relative to --root, default: manifest directory)
  label    gloss / sign name (may be empty when negative=1)
  signer   participant id (used for signer-level held-out splits)
  split    train|test (optional; omit to let the evaluator split by signer)
  negative 1/true for clips that must NOT trigger any trained gesture

Mapping notes (do this yourself from the dataset's own metadata files):
  ASL Citizen: its split CSVs list video file, participant id and gloss ->
               path=video, signer=participant, label=gloss, split=train/test
               (val may be mapped to train or dropped).
  WLASL:       WLASL_v0.3.json lists gloss, signer_id, split and video_id ->
               path=<video_id>.mp4, label=gloss, signer=signer_id, split.
               Many WLASL videos are no longer available; convert what you have.

Conventions: landmarks are NOT mirrored. `hands` are MediaPipe world
landmarks, `image` the normalized image landmarks of the same hands, `sides`
the MediaPipe handedness labels as reported for the unmirrored image,
`body` the 33 normalized pose landmarks with visibility, `aspect` = width/height.
"""
import argparse
import csv
import gzip
import json
import os
import sys

SCHEMA = "knowhow-landmark-clip/v1"

try:
    import cv2  # type: ignore
    import mediapipe as mp  # type: ignore
    from mediapipe.tasks import python as mp_python  # type: ignore
    from mediapipe.tasks.python import vision  # type: ignore
    MISSING = None
except ImportError as e:  # pragma: no cover - depends on the user's environment
    cv2 = mp = mp_python = vision = None
    MISSING = e


def pt(p, with_vis=False):
    d = {"x": round(float(p.x), 5), "y": round(float(p.y), 5), "z": round(float(p.z), 5)}
    if with_vis:
        v = getattr(p, "visibility", None)
        d["visibility"] = round(min(1.0, max(0.0, float(v if v is not None else 1.0))), 4)
    return d


def convert_video(path, hands_lm, pose_lm, fps_out):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise RuntimeError("cannot open video")
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    w = cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 1
    h = cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 1
    step = max(1, round(fps / fps_out))
    frames, i = [], 0
    while True:
        ok, bgr = cap.read()
        if not ok:
            break
        if i % step == 0:
            t_ms = int(1000 * i / fps)
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)  # no flip: unmirrored
            img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            hr = hands_lm.detect_for_video(img, t_ms)
            frame = {"t": t_ms, "hands": [], "image": [], "sides": []}
            for k, world in enumerate(hr.hand_world_landmarks[:2]):
                frame["hands"].append([pt(p) for p in world])
                frame["image"].append([pt(p) for p in hr.hand_landmarks[k]])
                frame["sides"].append(hr.handedness[k][0].category_name
                                      if hr.handedness[k][0].category_name in ("Left", "Right") else "Unknown")
            if pose_lm is not None:
                pr = pose_lm.detect_for_video(img, t_ms)
                if pr.pose_landmarks:
                    frame["body"] = [pt(p, True) for p in pr.pose_landmarks[0]]
            if not frame["hands"]:
                del frame["image"], frame["sides"]
            frames.append(frame)
        i += 1
    cap.release()
    return frames, w / h, fps_out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("manifest")
    ap.add_argument("out", help="output .jsonl or .jsonl.gz")
    ap.add_argument("--hand-model", required=True)
    ap.add_argument("--pose-model", help="omit to skip body landmarks")
    ap.add_argument("--root", help="directory that manifest paths are relative to")
    ap.add_argument("--source", default="local-conversion")
    ap.add_argument("--fps", type=float, default=12.0, help="target sampling rate (10-15 recommended)")
    args = ap.parse_args()
    if MISSING is not None:
        sys.exit(f"missing dependency ({MISSING}). Install with: pip install mediapipe opencv-python")
    root = args.root or os.path.dirname(os.path.abspath(args.manifest))
    out = gzip.open(args.out, "wt") if args.out.endswith(".gz") else open(args.out, "w")
    done = failed = 0
    with open(args.manifest, newline="") as fh, out:
        for n, row in enumerate(csv.DictReader(fh)):
            vid = os.path.join(root, row["path"])
            neg = str(row.get("negative", "")).strip().lower() in ("1", "true", "yes")
            # Fresh landmarkers per clip: VIDEO mode keeps temporal state.
            try:
                hands = vision.HandLandmarker.create_from_options(vision.HandLandmarkerOptions(
                    base_options=mp_python.BaseOptions(model_asset_path=args.hand_model),
                    running_mode=vision.RunningMode.VIDEO, num_hands=2))
                pose = vision.PoseLandmarker.create_from_options(vision.PoseLandmarkerOptions(
                    base_options=mp_python.BaseOptions(model_asset_path=args.pose_model),
                    running_mode=vision.RunningMode.VIDEO)) if args.pose_model else None
                frames, aspect, fps = convert_video(vid, hands, pose, args.fps)
                if not frames:
                    raise RuntimeError("no frames")
                clip = {"schema": SCHEMA, "id": f"{os.path.splitext(row['path'])[0]}#{n}",
                        "source": args.source, "aspect": round(aspect, 4), "fps": fps, "frames": frames}
                if row.get("label"):
                    clip["label"] = row["label"].strip()
                if neg:
                    clip["negative"] = True
                if row.get("signer"):
                    clip["signer"] = row["signer"].strip()
                if row.get("split") in ("train", "test"):
                    clip["split"] = row["split"]
                if not neg and "label" not in clip:
                    raise RuntimeError("label required unless negative")
                out.write(json.dumps(clip, separators=(",", ":")) + "\n")
                done += 1
            except Exception as e:  # keep going; report at the end
                failed += 1
                print(f"skip {row.get('path')}: {e}", file=sys.stderr)
    print(f"converted {done}, failed {failed} -> {args.out}")


if __name__ == "__main__":
    main()
