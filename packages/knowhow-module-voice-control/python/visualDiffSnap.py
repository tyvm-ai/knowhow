#!/usr/bin/env python3
"""
Visual-Diff Gaze Snapper & Online Drift Correlator.

Captures a fast ROI around the live gaze position, detects localized UI changes
(typing, cursor movement/blink, hover highlights, streaming text), filters out
large redraws/scrolls/videos, and correlates those UI changes with the eye
tracker's gaze stream to:
  1. Snap gaze to the active UI change centroid when within snap radius.
  2. Estimate live posture/drift bias (median residual between gaze and UI changes)
     and optionally feed high-confidence corrections to POST /api/correct.
"""

from __future__ import annotations

import argparse
import collections
import json
import math
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, asdict
from typing import Deque, Dict, List, Optional, Tuple

import cv2
import numpy as np


@dataclass
class UiChange:
    x: float          # desktop x of centroid
    y: float          # desktop y of centroid
    w: int            # bounding box width
    h: int            # bounding box height
    area: int         # bounding box area (w * h)
    changed_px: int   # number of changed pixels inside contour
    timestamp: float  # time.time()


@dataclass
class SnapResult:
    raw_x: float
    raw_y: float
    snapped: bool
    snap_x: float
    snap_y: float
    dist_px: float
    score: float
    change: Optional[UiChange]
    drift_dx: Optional[float] = None
    drift_dy: Optional[float] = None
    drift_spread: Optional[float] = None
    drift_samples: int = 0


def fetch_auth_token(base_url: str) -> Optional[str]:
    try:
        with urllib.request.urlopen(f"{base_url}/", timeout=1.5) as resp:
            html = resp.read().decode("utf-8", errors="ignore")
        m = re.search(r"\b([0-9a-f]{64})\b", html)
        return m.group(1) if m else None
    except Exception:
        return None


def fetch_gaze(base_url: str, token: Optional[str]) -> Optional[dict]:
    req = urllib.request.Request(f"{base_url}/api/gaze")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=0.5) as resp:
            if resp.status != 200:
                return None
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def post_correction(base_url: str, token: Optional[str], x: float, y: float) -> Optional[dict]:
    payload = json.dumps({"x": round(x), "y": round(y)}).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/api/correct",
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=0.5) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def capture_roi(x: int, y: int, w: int, h: int, tmp_path: str) -> Optional[np.ndarray]:
    """Capture a desktop rectangle via macOS screencapture (-t bmp is fast and lossless)."""
    if w <= 10 or h <= 10:
        return None
    cmd = ["screencapture", "-x", "-t", "bmp", "-R", f"{x},{y},{w},{h}", tmp_path]
    res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if res.returncode != 0:
        return None
    img = cv2.imread(tmp_path, cv2.IMREAD_GRAYSCALE)
    return img


def detect_ui_changes(
    prev_gray: np.ndarray,
    prev_rect: Tuple[int, int, int, int],
    curr_gray: np.ndarray,
    curr_rect: Tuple[int, int, int, int],
    diff_thresh: int = 18,
    min_area: int = 16,
    max_w: int = 450,
    max_h: int = 250,
    max_area: int = 45000,
    max_contours: int = 12,
    max_changed_frac: float = 0.15,
    now: Optional[float] = None,
) -> List[UiChange]:
    """
    Compute localized UI changes in the screen-space intersection of prev_rect and curr_rect.
    Rects are (x, y, w, h) in desktop pixels.
    Note: macOS Retina displays may capture 2x pixels; we scale coordinates back to desktop px.
    """
    px, py, pw, ph = prev_rect
    cx, cy, cw, ch = curr_rect
    ix1 = max(px, cx)
    iy1 = max(py, cy)
    ix2 = min(px + pw, cx + cw)
    iy2 = min(py + ph, cy + ch)
    iw, ih = ix2 - ix1, iy2 - iy1
    if iw < 32 or ih < 32:
        return []

    # Account for HiDPI / Retina scale factor if captured image is 2x desktop pixels
    psx = prev_gray.shape[1] / float(pw)
    psy = prev_gray.shape[0] / float(ph)
    csx = curr_gray.shape[1] / float(cw)
    csy = curr_gray.shape[0] / float(ch)

    p_crop = prev_gray[
        int(round((iy1 - py) * psy)):int(round((iy2 - py) * psy)),
        int(round((ix1 - px) * psx)):int(round((ix2 - px) * psx)),
    ]
    c_crop = curr_gray[
        int(round((iy1 - cy) * csy)):int(round((iy2 - cy) * csy)),
        int(round((ix1 - cx) * csx)):int(round((ix2 - cx) * csx)),
    ]
    if p_crop.size == 0 or c_crop.size == 0:
        return []
    if p_crop.shape != c_crop.shape:
        h_min = min(p_crop.shape[0], c_crop.shape[0])
        w_min = min(p_crop.shape[1], c_crop.shape[1])
        p_crop = p_crop[:h_min, :w_min]
        c_crop = c_crop[:h_min, :w_min]

    diff = cv2.absdiff(p_crop, c_crop)
    _, mask = cv2.threshold(diff, diff_thresh, 255, cv2.THRESH_BINARY)

    changed_frac = float(np.count_nonzero(mask)) / float(mask.size)
    if changed_frac == 0.0 or changed_frac > max_changed_frac:
        return []

    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5))
    dilated = cv2.dilate(mask, kernel, iterations=2)
    contours, _ = cv2.findContours(dilated, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours or len(contours) > max_contours:
        return []

    ts = now if now is not None else time.time()
    inv_sx = iw / float(p_crop.shape[1])
    inv_sy = ih / float(p_crop.shape[0])

    changes: List[UiChange] = []
    for cnt in contours:
        bx, by, bw, bh = cv2.boundingRect(cnt)
        # Convert to desktop pixels
        dw = int(round(bw * inv_sx))
        dh = int(round(bh * inv_sy))
        area = dw * dh
        if area < min_area or max(dw, dh) < 4:
            continue
        if dw > max_w or dh > max_h or area > max_area:
            continue
        changed_px = int(np.count_nonzero(mask[by:by + bh, bx:bx + bw]))
        desktop_cx = ix1 + (bx + bw * 0.5) * inv_sx
        desktop_cy = iy1 + (by + bh * 0.5) * inv_sy
        changes.append(
            UiChange(
                x=desktop_cx,
                y=desktop_cy,
                w=dw,
                h=dh,
                area=area,
                changed_px=changed_px,
                timestamp=ts,
            )
        )
    return changes


class VisualDiffSnapper:
    def __init__(
        self,
        snap_radius: float = 350.0,
        ttl_s: float = 2.0,
        min_score: float = 0.15,
        drift_window_s: float = 30.0,
        min_drift_samples: int = 5,
    ):
        self.snap_radius = snap_radius
        self.ttl_s = ttl_s
        self.min_score = min_score
        self.drift_window_s = drift_window_s
        self.min_drift_samples = min_drift_samples
        self.changes: Deque[UiChange] = collections.deque(maxlen=200)
        # (timestamp, dx, dy)
        self.residuals: Deque[Tuple[float, float, float]] = collections.deque(maxlen=100)

    def add_changes(self, new_changes: List[UiChange], gaze_x: float, gaze_y: float) -> None:
        now = time.time()
        for ch in new_changes:
            self.changes.append(ch)
            dist = math.hypot(ch.x - gaze_x, ch.y - gaze_y)
            # Record residual for crisp, localized changes within snap radius
            if dist <= self.snap_radius and ch.area <= 15000:
                self.residuals.append((ch.timestamp, ch.x - gaze_x, ch.y - gaze_y))
        self._prune(now)

    def _prune(self, now: float) -> None:
        while self.changes and now - self.changes[0].timestamp > self.ttl_s:
            self.changes.popleft()
        while self.residuals and now - self.residuals[0][0] > self.drift_window_s:
            self.residuals.popleft()

    def estimate_drift(self) -> Tuple[Optional[float], Optional[float], Optional[float], int]:
        n = len(self.residuals)
        if n < self.min_drift_samples:
            return None, None, None, n
        dxs = np.array([r[1] for r in self.residuals], dtype=np.float64)
        dys = np.array([r[2] for r in self.residuals], dtype=np.float64)
        med_dx = float(np.median(dxs))
        med_dy = float(np.median(dys))
        spread = float(np.median(np.hypot(dxs - med_dx, dys - med_dy)))
        return med_dx, med_dy, spread, n

    def snap(self, gaze_x: float, gaze_y: float, now: Optional[float] = None) -> SnapResult:
        ts = now if now is not None else time.time()
        self._prune(ts)
        drift_dx, drift_dy, drift_spread, drift_n = self.estimate_drift()

        best_change: Optional[UiChange] = None
        best_score = 0.0
        best_dist = float("inf")

        for ch in self.changes:
            dist = math.hypot(ch.x - gaze_x, ch.y - gaze_y)
            if dist > self.snap_radius:
                continue
            age = max(0.0, ts - ch.timestamp)
            dist_score = math.exp(-dist / 180.0)
            recency_score = math.exp(-age / 1.0)
            compactness = 1.0 if ch.area <= 2500 else (0.8 if ch.area <= 15000 else 0.5)
            score = dist_score * recency_score * compactness
            if score > best_score:
                best_score = score
                best_change = ch
                best_dist = dist

        if best_change is not None and best_score >= self.min_score:
            return SnapResult(
                raw_x=gaze_x,
                raw_y=gaze_y,
                snapped=True,
                snap_x=best_change.x,
                snap_y=best_change.y,
                dist_px=best_dist,
                score=best_score,
                change=best_change,
                drift_dx=drift_dx,
                drift_dy=drift_dy,
                drift_spread=drift_spread,
                drift_samples=drift_n,
            )
        return SnapResult(
            raw_x=gaze_x,
            raw_y=gaze_y,
            snapped=False,
            snap_x=gaze_x,
            snap_y=gaze_y,
            dist_px=0.0,
            score=0.0,
            change=None,
            drift_dx=drift_dx,
            drift_dy=drift_dy,
            drift_spread=drift_spread,
            drift_samples=drift_n,
        )


def run_live(
    url: str,
    duration_s: float,
    roi_size: int,
    snap_radius: float,
    apply_drift: bool,
    fps: float,
) -> None:
    token = os.environ.get("KNOWHOW_EYE_TOKEN") or fetch_auth_token(url)
    snapper = VisualDiffSnapper(snap_radius=snap_radius)
    prev_gray: Optional[np.ndarray] = None
    prev_rect: Optional[Tuple[int, int, int, int]] = None
    last_correct_at = 0.0

    t_start = time.time()
    frames = 0
    total_changes = 0
    snapped_frames = 0
    interval = 1.0 / max(1.0, fps)

    with tempfile.NamedTemporaryFile(suffix=".bmp", delete=True) as tmp:
        while duration_s <= 0 or (time.time() - t_start) < duration_s:
            loop_t0 = time.time()
            gaze = fetch_gaze(url, token)
            if not gaze or "x" not in gaze or "y" not in gaze:
                time.sleep(0.1)
                continue

            gx, gy = float(gaze["x"]), float(gaze["y"])
            mon = gaze.get("monitor") or {"x": 0, "y": 0, "width": 3840, "height": 2160}
            mx, my, mw, mh = int(mon["x"]), int(mon["y"]), int(mon["width"]), int(mon["height"])

            half = roi_size // 2
            rx = max(mx, min(mx + mw - roi_size, int(round(gx - half))))
            ry = max(my, min(my + mh - roi_size, int(round(gy - half))))
            rw = min(roi_size, mx + mw - rx)
            rh = min(roi_size, my + mh - ry)
            curr_rect = (rx, ry, rw, rh)

            curr_gray = capture_roi(rx, ry, rw, rh, tmp.name)
            if curr_gray is None:
                time.sleep(0.05)
                continue

            frames += 1
            if prev_gray is not None and prev_rect is not None:
                changes = detect_ui_changes(prev_gray, prev_rect, curr_gray, curr_rect)
                if changes:
                    total_changes += len(changes)
                    snapper.add_changes(changes, gx, gy)

            res = snapper.snap(gx, gy)
            if res.snapped:
                snapped_frames += 1
                print(
                    f"[SNAP] gaze=({gx:.0f},{gy:.0f}) -> ui=({res.snap_x:.0f},{res.snap_y:.0f}) "
                    f"dist={res.dist_px:.0f}px score={res.score:.2f} "
                    f"box={res.change.w}x{res.change.h}"
                    + (
                        f" | drift=({res.drift_dx:+.0f},{res.drift_dy:+.0f}) spread={res.drift_spread:.0f}px n={res.drift_samples}"
                        if res.drift_dx is not None
                        else ""
                    ),
                    flush=True,
                )

            if (
                apply_drift
                and res.snapped
                and res.drift_dx is not None
                and res.drift_spread is not None
                and res.drift_spread < 80.0
                and (time.time() - last_correct_at) > 2.0
            ):
                post_correction(url, token, res.snap_x, res.snap_y)
                last_correct_at = time.time()

            prev_gray = curr_gray
            prev_rect = curr_rect

            elapsed = time.time() - loop_t0
            if elapsed < interval:
                time.sleep(interval - elapsed)

    drift_dx, drift_dy, drift_spread, drift_n = snapper.estimate_drift()
    summary = {
        "frames": frames,
        "elapsed_s": round(time.time() - t_start, 2),
        "effective_fps": round(frames / max(0.01, time.time() - t_start), 2),
        "total_ui_changes": total_changes,
        "snapped_frames": snapped_frames,
        "drift_estimate": (
            {"dx": round(drift_dx, 1), "dy": round(drift_dy, 1), "spread_px": round(drift_spread, 1), "samples": drift_n}
            if drift_dx is not None
            else None
        ),
    }
    print("SUMMARY:", json.dumps(summary), flush=True)


def main() -> None:
    p = argparse.ArgumentParser(description="Visual-diff gaze snapper and online drift correlator")
    p.add_argument("--url", default="http://127.0.0.1:7465", help="Eye-tracking server base URL")
    p.add_argument("--duration", type=float, default=10.0, help="Run duration in seconds (0 = forever)")
    p.add_argument("--roi", type=int, default=800, help="ROI capture size in desktop pixels")
    p.add_argument("--radius", type=float, default=350.0, help="Snap radius in desktop pixels")
    p.add_argument("--fps", type=float, default=8.0, help="Target capture rate")
    p.add_argument("--apply-drift", action="store_true", help="Push high-confidence drift corrections to /api/correct")
    args = p.parse_args()
    run_live(args.url, args.duration, args.roi, args.radius, args.apply_drift, args.fps)


if __name__ == "__main__":
    main()
