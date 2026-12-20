import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "fs";
import { dirname } from "path";
import { definition, engine, gestures, Shape } from "./gestures";
import { inferDemo } from "./demonstration";
import { BodyFrame, BodyPoint, validateBody } from "./bodyGesture";

// Finger masks run thumb to little finger. * ignores that finger.
export const builtins = [
  ["Open palm", "11111"],
  ["Fist", "00000"],
  ["Point", "01000"],
  ["L shape", "11000"],
  ["Victory", "01100"],
  ["Three", "01110"],
  ["Four", "01111"],
  ["Thumb only", "10000"],
  ["Shaka", "10001"],
  ["Horns", "01001"],
  ["I love you", "11001"],
  ["Pinky", "00001"],
].map(([name, mask]) => ({ name, mask }));
type Point = { x: number; y: number; z: number };
const distance = (a: Point, b: Point) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export function describeHand(points: Point[], extension: number) {
  if (
    !Array.isArray(points) ||
    points.length !== 21 ||
    !points.every(
      (p) =>
        p && [p.x, p.y, p.z].every((v) => Number.isFinite(v) && Math.abs(v) < 2)
    )
  )
    throw Error("Expected 21 world landmarks");
  const d = (i: number, j: number) => distance(points[i], points[j]);
  const scale = (d(0, 9) + d(5, 17)) / 2;
  if (scale < 0.001) throw Error("Invalid palm size");
  // Straightness = chord / articulated length. Folded thumbs also lie near the index base.
  const fingers = [4, 8, 12, 16, 20].map((i) => {
    const ratio =
      d(i - 3, i) / (d(i - 3, i - 2) + d(i - 2, i - 1) + d(i - 1, i));
    if (!Number.isFinite(ratio)) throw Error("Invalid finger");
    // Local bend plus overall extension; an abducted thumb needn't point straight up.
    const joint = d(i - 3, i - 1) / (d(i - 3, i - 2) + d(i - 2, i - 1) || 1);
    const straight = 0.75 * ratio + 0.25 * joint;
    return Math.min(
      straight,
      i === 4 ? (d(4, 5) / scale) * 1.22 : d(i, 0) / (d(i - 3, 0) || scale)
    );
  });
  // Palm-relative pairwise distances are invariant to camera rotation, size and mirroring.
  const anchors = [0, 5, 9, 17, 3, 4, 6, 8, 10, 12, 14, 16, 18, 20];
  const template = anchors.flatMap((a, i) =>
    anchors.slice(0, i).map((b) => d(a, b) / scale)
  );
  return {
    extension,
    template,
    orientation:
      Math.abs(points[9].y - points[0].y) > Math.abs(points[9].x - points[0].x)
        ? points[9].y < points[0].y
          ? "up"
          : "down"
        : points[9].x < points[0].x
        ? "right"
        : "left",
    thumbY: (points[2].y - points[4].y) / scale,
    fingers,
    mask: fingers.map((v) => (v >= extension ? "1" : "0")).join(""),
    pinch: d(4, 8) / scale,
  };
}

const matches = (mask: string, bits: string) =>
  [...mask].every((v, i) => v === "*" || v === bits[i]);
function classify(
  hand: ReturnType<typeof describeHand>,
  shapes: Shape[],
  tolerance: number,
  pinch: number
) {
  let error = Infinity,
    closest: string | undefined;
  for (const { name, template: first, examples } of shapes) {
    for (const template of first ? [first, ...(examples ?? [])] : []) {
      const rms = Math.sqrt(
        template.reduce((sum, v, i) => sum + (hand.template[i] - v) ** 2, 0) /
          template.length
      );
      if (rms < error) {
        closest = name;
        error = rms;
      }
    }
  }
  const rule = shapes.find((s) => s.mask && matches(s.mask, hand.mask));
  const fallback =
    hand.pinch < pinch
      ? "Pinch"
      : hand.mask === "10000" && Math.abs(hand.thumbY) > 0.48
      ? hand.thumbY > 0
        ? "Thumbs up"
        : "Thumbs down"
      : builtins.find((s) => matches(s.mask, hand.mask))?.name;
  return {
    ...hand,
    confidence:
      error <= tolerance
        ? 1 - (0.5 * error) / tolerance
        : !rule && !fallback
        ? 0
        : Math.min(
            1,
            0.5 +
              Math.min(
                ...hand.fingers.map((v) => Math.abs(v - hand.extension))
              ) *
                4
          ),
    name: error <= tolerance ? closest : rule?.name ?? fallback ?? "Unknown",
    closest,
    error: closest ? error : null,
  };
}

export function handLibrary(file: string) {
  let shapes: Shape[] = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : [];
  const tracker = engine();
  let latest: ReturnType<typeof tracker.frame>["hands"] = [],
    active: string[] = [];
  let latestBody: BodyPoint[] | undefined;
  const samples: {
    timestamp: number;
    hands: typeof latest;
    posture?: BodyFrame;
    active: string[];
  }[] = [];
  let timestamp = 0;
  const current = () => (Date.now() - timestamp < 1000 ? latest : []);
  function save(next: Shape[]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(next), { mode: 0o600 });
    renameSync(file + ".tmp", file);
    shapes = next;
    tracker.reset();
    active = [];
  }
  function library() {
    return {
      builtins: [
        ...builtins,
        { name: "Pinch", mask: "tip distance" },
        { name: "Thumbs up" },
        { name: "Thumbs down" },
        ...gestures,
      ],
      custom: shapes,
    };
  }
  return {
    library,
    history: () => samples.filter((s) => Date.now() - s.timestamp < 30000),
    live: () => ({
      timestamp,
      hands: current(),
      body: Date.now() - timestamp < 1000 ? latestBody : undefined,
      active: Date.now() - timestamp < 1000 ? active : [],
      events: tracker.events(),
    }),
    frame({
      hands,
      image = hands,
      body = undefined,
      sides = [],
      aspect = 1,
      extension = 0.89,
      tolerance = 0.13,
      pinch = 0.32,
    }) {
      if (
        !Array.isArray(hands) ||
        !Array.isArray(image) ||
        image.length !== hands.length ||
        !image.every(
          (p) =>
            Array.isArray(p) &&
            p.length === 21 &&
            p.every(
              (v) =>
                v &&
                [v.x, v.y].every((n) => Number.isFinite(n) && Math.abs(n) < 3)
            )
        ) ||
        !Array.isArray(sides) ||
        sides.length > 2 ||
        !sides.every((s) => ["Left", "Right", "Unknown"].includes(s)) ||
        !Number.isFinite(aspect) ||
        aspect <= 0 ||
        aspect > 10 ||
        hands.length > 2 ||
        ![extension, tolerance, pinch].every(
          (n) => Number.isFinite(n) && n > 0 && n <= 1
        )
      )
        throw Error("Invalid frame or thresholds");
      const inputs = hands.map((points) =>
        classify(describeHand(points, extension), shapes, tolerance, pinch)
      );
      const now = Date.now();
      const points = validateBody(body);
      const result = tracker.frame(
        inputs,
        image,
        sides,
        aspect,
        shapes,
        now,
        points
      );
      latestBody = points;
      timestamp = now;
      latest = result.hands;
      active = result.active;
      samples.push({
        timestamp,
        active,
        posture: result.posture,
        hands: latest.map(
          ({ id, name, position, template, feature, location }) => ({
            id,
            name,
            location,
            position,
            template,
            feature,
          })
        ),
      });
      while (samples.length > 450 || samples[0].timestamp < now - 30000)
        samples.shift();
      return { timestamp, body: points, ...result };
    },
    edit(data, remove: boolean) {
      let { name, mask, hand, template, type } = data;
      if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 48 ||
        /[\x00-\x1f]/.test(name)
      )
        throw Error("Enter a name (1–48 characters)");
      name = name.trim();
      if (!remove && type === 'demo' && /^swipe (left|right)$/i.test(name))
        name = `My ${name}`;
      const same = (s: Shape) => s.name.toLowerCase() === name.toLowerCase();
      const existing = shapes.find(same);
      if (remove) {
        if (!existing) throw Error("No such custom shape");
        if (
          shapes.some((s) =>
            [...(s.steps ?? []), ...(s.hands ?? []), s.pose].includes(
              existing.name
            )
          )
        )
          throw Error("Delete dependent gestures first");
        save(shapes.filter((s) => !same(s)));
      } else {
        const known = [...library().builtins, ...shapes] as Shape[];
        const demo = type === "demo";
        if (type === "demo") {
          const times = data.timestamps;
          if (
            !Array.isArray(times) ||
            times.length > 40 ||
            !times.every(Number.isFinite)
          )
            throw Error("Invalid demonstration");
          const selected = new Set(times);
          const rows = samples.filter(
            (s) => selected.has(s.timestamp) && Date.now() - s.timestamp < 30000
          );
          if (rows.length !== times.length)
            throw Error("Recording expired. Try again.");
          // A direction alias is already independent of hand and location.
          // Reconfirm it without overwriting it with an incidental pose.
          if (existing?.type === 'motion' && !existing.pose && existing.motion?.startsWith('Swipe ')) {
            const confirmed = inferDemo(name, rows, known.filter(s => s !== existing));
            if (confirmed.motion !== existing.motion) throw Error(`Try ${existing.motion} again, or use a new name.`);
            return library();
          }
          data = inferDemo(name, rows, known);
          type = data.type;
          template = data.template;
        }
        if (
          [...library().builtins, { name: "Unknown" }].some(same) ||
          (existing &&
            !(type === "body"
              ? existing.bodyExamples
              : type === "recording"
              ? existing.frames
              : !type && !mask && existing.template))
        )
          throw Error("Name already in use");
        if (!existing && shapes.length >= 256) throw Error("Library full");
        if (type === "body" && demo) {
          if (
            shapes.reduce((n, s) => n + (s.bodyExamples?.length ?? 0), 0) >= 32
          )
            throw Error("Body library full");
          if (existing) {
            if (
              existing.bodyExamples[0][0].hands.length !==
              data.bodyExamples[0][0].hands.length
            )
              throw Error("Hand count changed");
            save(
              shapes.map((s) =>
                s === existing
                  ? {
                      ...s,
                      bodyExamples: [...s.bodyExamples, ...data.bodyExamples],
                    }
                  : s
              )
            );
          } else save([data, ...shapes]);
          return library();
        }
        if (type) {
          const local = known
            .filter((s) => !s.type || s.type === "motion")
            .map((s) => s.name);
          const rule = definition({ ...data, name }, known, local);
          if (
            rule.frames &&
            shapes.reduce(
              (n, s) => n + (s.frames ? 1 + (s.recordings?.length ?? 0) : 0),
              0
            ) >= 32
          )
            throw Error("Recording library full");
          if (existing) {
            if (existing.frames[0].length !== rule.frames[0].length)
              throw Error("Hand count changed");
            save(
              shapes.map((s) =>
                s === existing
                  ? { ...s, recordings: [...(s.recordings ?? []), rule.frames] }
                  : s
              )
            );
          } else save([rule, ...shapes]);
          return library();
        }
        if ([mask, hand, template].filter((v) => v !== undefined).length !== 1)
          throw Error("Supply one of mask, hand or template");
        if (mask !== undefined) {
          if (typeof mask !== "string" || !/^(?!\*{5})[01*]{5}$/.test(mask))
            throw Error(
              "Expected five 0, 1 or * characters, not all wildcards"
            );
        } else {
          if (hand !== undefined)
            template = Number.isInteger(hand)
              ? current()[hand]?.template
              : undefined;
          if (
            !Array.isArray(template) ||
            template.length !== 91 ||
            !template.every((n) => Number.isFinite(n) && n >= 0 && n < 20)
          )
            throw Error("Capture a live hand or supply a valid template");
        }
        if (existing) {
          if ((existing.examples?.length ?? 0) >= 9)
            throw Error("Maximum ten examples per pose");
          save(
            shapes.map((s) =>
              s === existing
                ? { ...s, examples: [...(s.examples ?? []), template] }
                : s
            )
          );
        } else save([{ name, mask, template }, ...shapes]);
      }
      return library();
    },
  };
}
