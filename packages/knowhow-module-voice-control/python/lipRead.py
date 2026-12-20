"""Local silent-command experiment. No audio, saved samples, network or actions."""
import argparse
import math
import time
from pathlib import Path


def shape(points, aspect):
    def distance(a, b):
        return math.hypot((points[a].x - points[b].x) * aspect, points[a].y - points[b].y)
    width = distance(234, 454)
    if not math.isfinite(width) or width < 0.05:
        return None
    pairs = [(61, 291), (13, 14), (0, 17), (82, 87), (312, 317), (78, 308)]
    values = tuple(distance(a, b) / width for a, b in pairs)
    return values if all(map(math.isfinite, values)) else None


def trim(frames):
    # Require visible articulation, not just a static face or a tracking glitch.
    if len(frames) < 12 or any(f is None for f in frames):
        return []
    baseline = tuple(sum(col) / 3 for col in zip(*frames[:3]))
    motion = [i for i, f in enumerate(frames) if math.dist(f, baseline) > 0.035]
    if len(motion) < 4:
        return []
    return frames[max(0, motion[0]-2):motion[-1]+3]


def dtw(a, b):
    """Dynamic time warping allows different articulation speeds."""
    prev = [0] + [math.inf] * len(b)
    for x in a:
        row = [math.inf]
        for j, y in enumerate(b):
            row.append(math.dist(x, y) + min(prev[j], prev[j+1], row[-1]))
        prev = row
    return prev[-1] / max(len(a), len(b))


def predict(samples, clip):
    # Experimental thresholds, not probabilities. Require two similar examples.
    if not clip:
        return None
    scores = sorted((sorted(dtw(clip, s) for s in group)[1], word)
                    for word, group in samples.items())
    best, label = scores[0]
    if best > 0.055 or best >= 0.8 * scores[1][0]:
        return None
    return label


def record(cam):
    deadline = time.monotonic() + 2
    frames = []
    cue = False
    while time.monotonic() < deadline:
        if not cam.process():
            time.sleep(0.003)
            continue
        if not cue and len(frames) == 3:
            print('Mouth it now!', flush=True)
            cue = True
        frames.append(cam.lip_shape)
    return trim(frames)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('words', nargs='*', default=['stop', 'go', 'open'])
    parser.add_argument('--camera', type=int, default=0)
    parser.add_argument('--model', default=str(Path.home() / '.cache/knowhow/eye-tracking/face_landmarker.task'))
    args = parser.parse_args()
    if len(set(args.words)) != len(args.words) or len(args.words) < 2:
        parser.error('Supply at least two distinct commands')
    from eyeTrackingWorker import Camera
    cam = Camera(args.camera, 1280, 720, args.model, eyes=False, lips=True)
    cam.lip_extractor = shape
    samples = {word: [] for word in args.words}
    try:
        print('Face the camera with relaxed lips. Wait for the cue, mouth once, then relax.')
        for word, group in samples.items():
            while len(group) < 3:
                input(f'Train {word!r} ({len(group)+1}/3). Press Enter when ready: ')
                clip = record(cam)
                if clip:
                    group.append(clip)
                else:
                    print('Tracking or motion insufficient. Retry.')
        while input('Test any command: Enter to start, q to quit: ').strip() != 'q':
            print('Prediction:', predict(samples, record(cam)) or 'unknown')
    finally:
        cam.close()


if __name__ == '__main__':
    main()
