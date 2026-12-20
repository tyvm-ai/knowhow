import {
  HandLandmarker,
  PoseLandmarker,
  FilesetResolver,
  DrawingUtils,
} from "/vendor/vision_bundle.mjs";
const $ = (id) => document.getElementById(id);
const video = document.querySelector("video"),
  canvas = document.querySelector("canvas"),
  ctx = canvas.getContext("2d"),
  draw = new DrawingUtils(ctx);
const notice = (text) => ($("notice").textContent = text);
const settings = {};
for (const input of document.querySelectorAll("input[type=range]")) {
  const key = "hands." + input.id;
  input.value = localStorage.getItem(key) ?? input.value;
  input.oninput = () => {
    settings[input.id] = +input.value;
    input.nextElementSibling.value = input.value;
    localStorage.setItem(key, input.value);
  };
  input.oninput();
}
async function api(path, method = "GET", data) {
  const res = await fetch("/api/" + path, {
    method,
    headers: {
      authorization: "Bearer " + window.handToken,
      "content-type": "application/json",
    },
    body: JSON.stringify(data),
  });
  const result = await res.json();
  if (!res.ok) throw Error(result.error);
  return result;
}
function describeShape({
  type,
  mask,
  steps,
  hands,
  frames,
  motion,
  pose,
  bodyExamples,
}) {
  if (type === "sequence" && Array.isArray(steps)) return steps.join(" → ");
  if (type === "compound" && Array.isArray(hands)) return hands.join(" + ");
  if (type === "motion") return pose ? `${pose} + ${motion}` : motion || "motion";
  if (type === "body")
    return `body · ${bodyExamples?.length ?? 1} example${
      (bodyExamples?.length ?? 1) === 1 ? "" : "s"
    }`;
  if (type === "recording")
    return Array.isArray(frames) ? `${frames.length} frames` : "movement";
  return mask || "pose";
}
const handLocal = ({ type }) =>
  !["sequence", "compound", "recording"].includes(type);
function shapeNames(result) {
  const names = new Set();
  for (const group of ["custom", "builtins"])
    for (const item of result[group] || [])
      if (handLocal(item)) names.add(item.name);
  $("shapeNames").replaceChildren(
    ...[...names].map((name) =>
      Object.assign(new Option(name), { value: name })
    )
  );
}
async function library(method, data) {
  try {
    const result = await api("hand-shapes", method, data);
    $("library").replaceChildren();
    for (const group of ["custom", "builtins"]) {
      const title = document.createElement("p");
      title.textContent =
        group === "custom" ? `Custom (${result.custom.length})` : "Built-in";
      $("library").append(title);
      for (const item of result[group]) {
        const { name, mask } = item;
        const tag = document.createElement("span"),
          code = document.createElement("code");
        code.textContent = describeShape(item);
        tag.append(name + " ", code);
        if (item.type && !mask) {
          const kind = document.createElement("span");
          kind.className = "kind";
          kind.textContent = item.type;
          tag.append(" ", kind);
        }
        if (group === "custom") {
          const remove = document.createElement("button");
          remove.textContent = "×";
          remove.title = "Delete " + name;
          remove.onclick = () => {
            if (confirm("Delete " + name + " (including all examples)?"))
              library("DELETE", { name });
          };
          tag.append(" ", remove);
        }
        $("library").append(tag);
      }
    }
    shapeNames(result);
    if (data?.type === "demo") {
      const want = data.name.toLowerCase();
      // The server renames reserved demos ("Swipe left" -> "My Swipe left").
      const saved =
        result.custom.find((s) => s.name.toLowerCase() === want) ||
        result.custom.find((s) => s.name.toLowerCase() === "my " + want);
      if (!saved) notice("Saved " + data.name);
      else {
        const kind =
          saved.type === "motion"
            ? `motion ${saved.motion}`
            : saved.type === "body"
            ? `body · ${saved.bodyExamples?.length ?? 1} example(s)`
            : saved.frames
            ? `${saved.frames[0].length / 21}-hand movement` +
              (saved.recordings?.length
                ? ` · ${saved.recordings.length + 1} examples`
                : "")
            : describeShape(saved);
        const extra =
          saved.type !== "body" && saved.bodyExamples?.length
            ? ` · ${saved.bodyExamples.length} body example(s)`
            : "";
        notice(`Saved ${saved.name} · ${kind}${extra}`);
      }
    } else if (data)
      notice((method === "DELETE" ? "Deleted " : "Saved ") + data.name);
    return true;
  } catch (e) {
    notice(e.message);
    return false;
  }
}
$("refresh").onclick = () => library();
library();
let template, latest, countdown;
function resetCapture() {
  clearInterval(countdown);
  template = undefined;
  $("mask").disabled = false;
  $("snapshot").textContent = "";
  $("capture").disabled = false;
  $("save").querySelector("button").disabled = false;
}
$("rule").onclick = () => {
  resetCapture();
  notice("");
  $("mask").focus();
};
$("capture").onclick = () => {
  resetCapture();
  notice("");
  let seconds = 3;
  $("capture").disabled = true;
  $("save").querySelector("button").disabled = true;
  const tick = () => {
    if (seconds) {
      $("snapshot").textContent = `Show one hand · ${seconds--}`;
      return;
    }
    resetCapture();
    if (
      !latest ||
      performance.now() - latest.time > 450 ||
      latest.hands.length !== 1
    ) {
      notice("Show exactly one hand in a running preview and try again.");
      return;
    }
    const hand = latest.hands[0];
    template = hand.template;
    $("mask").disabled = true;
    $("snapshot").textContent = `Captured ${hand.mask} (${hand.name})`;
    $("name").focus();
  };
  tick();
  countdown = setInterval(tick, 1000);
};
$("save").onsubmit = async (event) => {
  event.preventDefault();
  const name = $("name").value;
  if (
    await library(
      "POST",
      template ? { name, template } : { name, mask: $("mask").value }
    )
  ) {
    resetCapture();
    $("save").reset();
  }
};
async function submitShape(form, payload) {
  if (await library("POST", payload)) {
    form.reset();
    return true;
  }
  return false;
}
$("sequence").onsubmit = (event) => {
  event.preventDefault();
  const steps = $("seqSteps")
    .value.split(/\s*(?:,|→|->)\s*/)
    .map((v) => v.trim())
    .filter(Boolean);
  const withinMs = Number($("seqWithin").value);
  if (steps.length < 2) return notice("A sequence needs at least two steps.");
  if (!Number.isFinite(withinMs) || withinMs <= 0)
    return notice("Enter a positive time limit in milliseconds.");
  submitShape(event.target, {
    name: $("seqName").value,
    type: "sequence",
    steps,
    withinMs,
  }).then(() => ($("seqWithin").value = 1500));
};
$("compound").onsubmit = (event) => {
  event.preventDefault();
  const pair = [$("cmpA").value.trim(), $("cmpB").value.trim()];
  if (!pair[0] || !pair[1]) return notice("Enter two hand shape names.");
  submitShape(event.target, {
    name: $("cmpName").value,
    type: "compound",
    hands: pair,
  });
};

// Movement recording: each frame is the concatenated hand.feature of 1 or 2
// hands, ordered by stable hand ID. Hand IDs are locked at the first frame.
// "Teach a gesture" records automatically: it waits for movement (a hand
// appearing, a wrist/fingertip moving, or a body joint moving), keeps a short
// pre-roll so the start is not cut off, and stops after a quiet grace period.
const MIN_FRAMES = 6,
  MAX_FRAMES = 40;
const PRE_ROLL = 8, // frames kept from before the onset
  ONSET_MOVE = 0.03, // normalized travel between frames that starts recording
  STILL_MOVE = 0.012, // below this a frame counts as still (hysteresis)
  GRACE_MS = 700, // stillness/no hands needed before the recording ends
  START_TIMEOUT_MS = 10000,
  MAX_RECORD_MS = 8000,
  STALL_MS = 1500; // no frames arriving (camera or tracking lost)
const TRACK_HAND_POINTS = [0, 4, 8, 12, 20],
  TRACK_BODY_POINTS = [0, 11, 12, 13, 14, 15, 16, 23, 24];
let demo;
function demoDescriptor(timestamp, input, time) {
  const pts = {};
  input.image.forEach((hand, i) => {
    for (const k of TRACK_HAND_POINTS)
      if (hand[k]) pts[`h${i}_${k}`] = hand[k];
  });
  if (input.body)
    for (const k of TRACK_BODY_POINTS) {
      const p = input.body[k];
      if (p && p.visibility >= 0.5) pts[`b${k}`] = p;
    }
  return {
    timestamp,
    time,
    pts,
    n: input.hands.length,
    content: input.hands.length > 0 || !!input.body,
    active: false,
  };
}
function frameMove(prev, cur) {
  if (!prev) return 0;
  if (cur.n > prev.n) return 1; // a hand appeared
  let max = 0;
  for (const key in cur.pts) {
    const a = prev.pts[key],
      b = cur.pts[key];
    if (a) max = Math.max(max, Math.hypot(a.x - b.x, a.y - b.y));
  }
  return max;
}
function setDemoStatus(text) {
  $("demoStatus").textContent = text;
}
function clearDemo() {
  clearInterval(demo?.timer);
  demo = null;
  $("demoName").disabled = false;
  $("demoRecord").disabled = false;
  $("demoRecord").textContent = "Record";
  setDemoStatus("");
}
async function finishDemo() {
  if (!demo || demo.saving) return;
  const { name, items } = demo;
  clearInterval(demo.timer);
  demo.saving = true;
  const last = items.map((i) => i.active).lastIndexOf(true);
  const timestamps = items
    .slice(0, Math.max(MIN_FRAMES, last + MIN_FRAMES))
    .slice(-MAX_FRAMES)
    .map((i) => i.timestamp);
  if (timestamps.length < MIN_FRAMES) {
    clearDemo();
    return notice("Too short — keep moving a little longer and try again.");
  }
  $("demoRecord").disabled = true;
  setDemoStatus("Identifying gesture…");
  if (await library("POST", { name, timestamps, type: "demo" }))
    $("notice").textContent +=
      " · Record again with the same name to add examples.";
  clearDemo();
}
// Called for every frame the server accepted (see the frame loop).
function onDemoFrame(timestamp, input, time) {
  if (!demo || demo.saving) return;
  const cur = demoDescriptor(timestamp, input, time);
  const move = frameMove(demo.prev, cur);
  demo.prev = cur;
  demo.lastFrame = time;
  if (demo.phase === "waiting") {
    const held = demo.pre.length >= MIN_FRAMES &&
      time - demo.began >= 1400 && demo.pre.every(f => f.n === cur.n);
    if ((move >= ONSET_MOVE || held) && cur.content) {
      demo.phase = "recording";
      demo.recStart = demo.lastActive = time;
      cur.active = true;
      // Exclude body-only lead-in when a hand enters the frame.
      demo.items = [...demo.pre.filter(f => f.n === cur.n), cur];
      setDemoStatus("Recording… keep going, it stops when you pause");
    } else if (cur.content) {
      demo.pre.push(cur);
      if (demo.pre.length > PRE_ROLL) demo.pre.shift();
    }
    return;
  }
  if (cur.content) {
    cur.active = move >= STILL_MOVE;
    if (cur.active) demo.lastActive = time;
    demo.items.push(cur);
    if (demo.items.length > MAX_FRAMES) demo.items.shift(); // keep the latest
  } // a dropout (no hands, no body) is skipped rather than recorded
  if (
    (time - demo.lastActive >= GRACE_MS && demo.items.length >= MIN_FRAMES) ||
    time - demo.recStart > MAX_RECORD_MS
  )
    finishDemo();
}
function demoTick() {
  if (!demo || demo.saving) return;
  const now = performance.now();
  if (demo.phase === "waiting") {
    if (now - demo.began > START_TIMEOUT_MS) {
      clearDemo();
      return notice("No movement detected — press Record and try again.");
    }
    setDemoStatus(
      `Waiting for movement · ${Math.ceil(
        (START_TIMEOUT_MS - (now - demo.began)) / 1000
      )}s`
    );
  } else if (now - demo.lastFrame > STALL_MS) {
    if (demo.items.length >= MIN_FRAMES) finishDemo();
    else {
      clearDemo();
      notice("Lost tracking — keep yourself in view and try again.");
    }
  }
}
$("demo").onsubmit = (event) => {
  event.preventDefault();
  if (demo) return demo.saving ? undefined : clearDemo();
  if (!latest || performance.now() - latest.time > 1000)
    return notice("Start the camera first.");
  const name = $("demoName").value.trim();
  if (!name) return notice("Enter a gesture name.");
  notice("");
  $("demoName").disabled = true;
  $("demoRecord").textContent = "Cancel";
  demo = {
    name,
    phase: "waiting",
    began: performance.now(),
    lastFrame: performance.now(),
    pre: [],
    items: [],
    prev: null,
    timer: setInterval(demoTick, 200),
  };
  demoTick();
};

let recording = null,
  recorded = [],
  recordTimer;
function recStatus(text) {
  $("recStatus").textContent = text;
}
function recUi(running) {
  $("recStart").disabled = running;
  $("recStop").disabled = !running;
  $("recSave").disabled = running || recorded.length < MIN_FRAMES;
}
function endRecording() {
  clearInterval(recordTimer);
  const was = recording;
  recording = null;
  recUi(false);
  if (was?.active)
    recStatus(
      recorded.length >= MIN_FRAMES
        ? `Recorded ${recorded.length} frames — save it, or record again.`
        : `Only ${
            recorded.length
          } frames (need ${MIN_FRAMES}–${MAX_FRAMES}). Keep the hand${
            was.count > 1 ? "s" : ""
          } visible and try again.`
    );
}
function cancelRecording(message = "No recording") {
  clearInterval(recordTimer);
  recording = null;
  recorded = [];
  recUi(false);
  recStatus(message);
}
$("recStart").onclick = () => {
  cancelRecording();
  if (!latest) return recStatus("Start the camera first.");
  const count = +$("recHands").value;
  let seconds = 3;
  recording = { active: false, count, ids: null };
  recUi(true);
  const tick = () => {
    if (!recording) return;
    if (seconds) {
      recStatus(
        `Get ready (${count} hand${count > 1 ? "s" : ""}) · ${seconds--}`
      );
      return;
    }
    clearInterval(recordTimer);
    recording.active = true;
    recStatus("Recording… 0 frames");
  };
  tick();
  recordTimer = setInterval(tick, 1000);
};
$("recStop").onclick = endRecording;
function recordFrame(hands) {
  if (!recording?.active) return;
  const picked = [...hands].sort((a, b) => a.id - b.id);
  if (picked.length !== recording.count) return;
  const key = picked.map((h) => h.id).join(",");
  recording.ids ??= key;
  if (key !== recording.ids) return; // a hand was lost or replaced; skip frame
  const features = picked.map((h) => h.feature);
  if (!features.every((f) => Array.isArray(f) && f.every(Number.isFinite)))
    return;
  recorded.push(features.flat());
  recStatus(`Recording… ${recorded.length} frames`);
  if (recorded.length >= MAX_FRAMES) endRecording();
}
$("recording").onsubmit = async (event) => {
  event.preventDefault();
  if (recorded.length < MIN_FRAMES || recorded.length > MAX_FRAMES)
    return recStatus(`Record ${MIN_FRAMES}–${MAX_FRAMES} frames first.`);
  const name = $("recName").value;
  if (await library("POST", { name, type: "recording", frames: recorded })) {
    recorded = [];
    recUi(false);
    recStatus(
      "Saved. Record another example with the same name to improve it."
    );
  }
};

// Event log and trails
const events = [];
let gestures = { active: [], hands: [], time: 0 };
const palette = ["#62e6c1", "#ffca82", "#8ab4ff", "#ff8fa3", "#c79bff"];
const colorFor = (id) => palette[Math.abs(id | 0) % palette.length];
$("trails").checked = localStorage.getItem("hands.trails") !== "0";
$("trails").onchange = () =>
  localStorage.setItem("hands.trails", $("trails").checked ? "1" : "0");
$("clearEvents").onclick = () => {
  events.length = 0;
  renderEvents();
};
function renderEvents() {
  $("events").replaceChildren(
    ...events.map((e) => {
      const li = document.createElement("li"),
        time = document.createElement("time"),
        d = new Date(e.timestamp);
      time.textContent =
        d.toLocaleTimeString([], { hour12: false }) +
        "." +
        String(d.getMilliseconds()).padStart(3, "0");
      li.append(time, `${e.name} · hand ${e.id}`);
      return li;
    })
  );
}
function renderActive(active) {
  $("active").replaceChildren(
    ...(active || []).map((name) => {
      const tag = document.createElement("span");
      tag.textContent = name;
      return tag;
    })
  );
}
function pushEvents(list) {
  if (!Array.isArray(list) || !list.length) return;
  events.unshift(...[...list].reverse());
  events.length = Math.min(events.length, 100);
  renderEvents();
}
// Called inside the mirrored canvas transform; trail points are normalized and
// unmirrored, so they map straight to canvas pixels.
function drawTrails() {
  if (!$("trails").checked || performance.now() - gestures.time > 600) return;
  ctx.lineCap = ctx.lineJoin = "round";
  for (const { id, trail } of gestures.hands) {
    if (!Array.isArray(trail) || trail.length < 2) continue;
    ctx.strokeStyle = colorFor(id);
    for (let i = 1; i < trail.length; i++) {
      ctx.globalAlpha = 0.15 + (0.85 * i) / trail.length;
      ctx.lineWidth = 2 + (4 * i) / trail.length;
      ctx.beginPath();
      ctx.moveTo(trail[i - 1].x * canvas.width, trail[i - 1].y * canvas.height);
      ctx.lineTo(trail[i].x * canvas.width, trail[i].y * canvas.height);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}
function drawLabels() {
  if (performance.now() - gestures.time > 600) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.font = "bold 16px system-ui";
  ctx.textBaseline = "bottom";
  for (const h of gestures.hands) {
    const pt = h.trail?.[h.trail.length - 1];
    if (!pt) continue;
    ctx.fillStyle = colorFor(h.id);
    ctx.fillText(
      `#${h.id} ${h.side}`,
      (1 - pt.x) * canvas.width + 10,
      pt.y * canvas.height - 10
    );
  }
  ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
}

async function cameras() {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "videoinput" && d.deviceId
  );
  const selected =
    video.srcObject?.getVideoTracks()[0]?.getSettings().deviceId ||
    $("camera").value;
  $("camera").replaceChildren(
    new Option("Default camera", ""),
    ...devices.map(
      (d, i) => new Option(d.label || `Camera ${i + 1}`, d.deviceId)
    )
  );
  $("camera").value = selected;
}
cameras().catch((e) => notice(e.message));
let tracker,
  animation,
  generation = 0,
  delegate;
async function createTracker() {
  const files = await FilesetResolver.forVisionTasks("/vendor/wasm");
  const make = () =>
    HandLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: "/model/hand_landmarker.task", delegate },
      runningMode: "VIDEO",
      numHands: 2,
    });
  delegate = "GPU";
  try {
    return await make();
  } catch (e) {
    console.warn(e);
    delegate = "CPU";
    return make();
  }
}
let poser;
async function createPose() {
  const files = await FilesetResolver.forVisionTasks("/vendor/wasm");
  const make = (d) =>
    PoseLandmarker.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: "/model/pose_landmarker_lite.task",
        delegate: d,
      },
      runningMode: "VIDEO",
      numPoses: 1,
    });
  try {
    return await make("GPU");
  } catch (e) {
    console.warn(e);
    return make("CPU");
  }
}
// Exactly 33 normalized, unmirrored {x,y,z,visibility} points, or undefined.
function toBody(points) {
  if (!Array.isArray(points) || points.length !== 33) return undefined;
  const body = [];
  for (const p of points) {
    const x = +p?.x,
      y = +p?.y,
      z = +(p?.z ?? 0),
      v = +(p?.visibility ?? 0);
    if (![x, y, z, v].every(Number.isFinite)) return undefined;
    body.push({ x, y, z, visibility: Math.min(1, Math.max(0, v)) });
  }
  return body;
}
function stop(message = "Camera off") {
  generation++;
  cancelAnimationFrame(animation);
  latest = null;
  gestures = { active: [], hands: [], time: 0 };
  cancelRecording();
  if (!demo?.saving) clearDemo();
  renderActive([]);
  video.srcObject?.getTracks().forEach((track) => track.stop());
  video.srcObject = null;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  $("live").textContent = "";
  $("status").textContent = message;
  $("camera").disabled = $("start").disabled = false;
  $("stop").disabled = true;
}
$("stop").onclick = () => stop();
window.addEventListener("pagehide", () => stop());
$("start").onclick = async () => {
  const session = ++generation;
  $("start").disabled = $("camera").disabled = true;
  $("stop").disabled = false;
  try {
    $("status").textContent = "Requesting camera…";
    const id = $("camera").value;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: id ? { exact: id } : undefined,
        width: { ideal: 960 },
        height: { ideal: 540 },
      },
      audio: false,
    });
    if (session !== generation) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    video.srcObject = stream;
    stream.getVideoTracks()[0].onended = () => {
      if (session === generation) stop("Camera disconnected");
    };
    await video.play();
    await cameras();
    if (session !== generation) return;
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    $("status").textContent = "Loading hand and body models…";
    tracker ??= createTracker().catch((e) => {
      tracker = null;
      throw e;
    });
    // The body model is optional: if it fails we continue with hands only.
    poser ??= createPose().catch((e) => {
      console.warn("Pose model unavailable, continuing hands only", e);
      return null;
    });
    const [model, pose] = await Promise.all([tracker, poser]);
    if (session !== generation) return;
    let poseFailures = 0,
      poseOn = !!pose;
    const bodyNote = () =>
      $("bodyStatus") &&
      ($("bodyStatus").textContent = poseOn
        ? ""
        : "Body model off — hands only");
    bodyNote();
    let last = -1,
      sent = -Infinity,
      pending = false,
      frames = 0,
      start = performance.now(),
      fps = "–";
    function frame() {
      if (session !== generation) return;
      try {
        animation = requestAnimationFrame(frame);
        if (video.currentTime === last || video.readyState < 2) return;
        last = video.currentTime;
        const time = performance.now();
        const result = model.detectForVideo(video, time);
        let poseResult = null;
        if (poseOn) {
          try {
            poseResult = pose.detectForVideo(video, time);
            poseFailures = 0;
          } catch (e) {
            console.warn(e);
            if (++poseFailures >= 5) {
              poseOn = false;
              bodyNote();
            }
          }
        }
        const body = toBody(poseResult?.landmarks?.[0]);
        ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
        ctx.drawImage(video, 0, 0);
        if (poseResult?.landmarks?.[0])
          draw.drawConnectors(poseResult.landmarks[0], PoseLandmarker.POSE_CONNECTIONS, {
            color: "#8ab4ff",
            lineWidth: 3,
          });
        result.landmarks.forEach((points, i) => {
          const color = i ? "#ffca82" : "#62e6c1";
          draw.drawConnectors(points, HandLandmarker.HAND_CONNECTIONS, {
            color,
            lineWidth: 4,
          });
          draw.drawLandmarks(points, {
            color,
            fillColor: "#13223a",
            radius: 4,
            lineWidth: 2,
          });
        });
        drawTrails();
        drawLabels();
        frames++;
        if (time - start >= 1000) {
          fps = Math.round((frames * 1000) / (time - start));
          frames = 0;
          start = time;
        }
        $(
          "status"
        ).textContent = `${delegate} · ${fps} FPS · ${result.landmarks.length} hands${
          poseOn ? ` · body ${body ? "seen" : "not seen"}` : ""
        }`;
        if (pending || time - sent < 75) return;
        pending = true;
        sent = time;
        // MediaPipe assumes a mirrored (selfie) image; we feed the unmirrored
        // video, so swap its labels to get the user's actual hand side.
        const sides = result.landmarks.map((_, i) => {
          const name = (result.handedness ?? result.handednesses)?.[i]?.[0]
            ?.categoryName;
          return name === "Left" ? "Right" : "Left";
        });
        // One object is both the POST body and the studio:frame input.
        const input = {
          hands: result.worldLandmarks,
          image: result.landmarks,
          sides,
          ...(body ? { body } : {}),
          aspect: canvas.width / canvas.height,
          ...settings,
        };
        api("hands", "POST", input)
          .then(({ timestamp, hands, active, events: fresh }) => {
            if (session !== generation) return;
            latest = { hands, time };
            gestures = { active: active || [], hands, time: performance.now() };
            renderActive(active);
            pushEvents(fresh);
            recordFrame(hands);
            onDemoFrame(timestamp, input, time);
            document.dispatchEvent(
              new CustomEvent("studio:frame", { detail: { timestamp, input } })
            );
            const bodyLine = !poseOn
              ? "Body: model off (hands only)"
              : !body
              ? "Body: not visible"
              : body[11].visibility >= 0.6 && body[12].visibility >= 0.6
              ? "Body: visible"
              : "Body: visible, shoulders needed";
            $("live").textContent =
              bodyLine +
              (hands.length ? "\n" : "") +
              hands
              .map(
                (h, i) =>
                  `${i ? "Gold" : "Mint"} · #${h.id} ${h.side}${
                    h.location ? ` · near ${h.location}` : ""
                  } (${(
                    (h.confidence ?? 0) * 100
                  ).toFixed(0)}%) · ${h.name} · ${h.mask} · ${
                    h.orientation ?? ""
                  } · v ${(h.velocity?.x ?? 0).toFixed(2)},${(
                    h.velocity?.y ?? 0
                  ).toFixed(2)} · pinch ${h.pinch.toFixed(
                    2
                  )}\nFingers ${h.fingers.map((v) => v.toFixed(2)).join("  ")}${
                    h.closest
                      ? ` · nearest ${h.closest} (${h.error.toFixed(3)})`
                      : ""
                  }`
              )
              .join("\n");
          })
          .catch((e) => {
            if (session === generation) {
              latest = null;
              $("live").textContent = e.message;
            }
          })
          .finally(() => (pending = false));
      } catch (e) {
        stop(e.message);
      }
    }
    frame();
  } catch (e) {
    if (session === generation) stop(e.message);
  }
};
