// Optional experiment: capture test clips independently of the live library.
// Nothing is persisted until Download. Avoid caching camera pixels or tokens.
const panel = document.createElement("details");
panel.innerHTML = `<summary>Offline benchmark</summary>
  <p>Capture a separate training or test example without teaching the live tracker. Only numeric landmarks and labels are exported. Keep these files private.</p>
  <div class="row">
    <input aria-label="Clip label" maxlength="48" placeholder="Gesture label" />
    <select aria-label="Benchmark split"><option value="train">Training</option><option value="test">Held-out test</option><option value="negative">Negative test</option></select>
  </div>
  <div class="row"><button>Capture clip</button><button disabled>Download JSONL</button><button disabled>Discard clips</button></div>
  <output aria-live="polite"></output>`;
document.querySelector("main section:last-child").append(panel);
const label = panel.querySelector("input");
const split = panel.querySelector("select");
const [capture, save, clear] = panel.querySelectorAll("button");
const status = panel.querySelector("output");
const clips = [];
let recording;
function finish() {
  const clip = recording;
  recording = undefined;
  const ok = clip.frames.length >= 6;
  if (ok) clips.push(clip);
  capture.disabled = clips.length >= 100;
  clear.disabled = save.disabled = !clips.length;
  status.textContent = `${
    ok ? "Captured." : "Not enough samples. Start the camera and retry."
  } ${clips.length}/100 clips in this tab.`;
}
capture.onclick = () => {
  const negative = split.value === "negative";
  if (!negative && !label.value.trim()) {
    status.textContent = "Enter a label first.";
    return;
  }
  capture.disabled = clear.disabled = save.disabled = true;
  const clip = {
    schema: "knowhow-landmark-clip/v1",
    id: crypto.randomUUID(),
    source: "studio",
    split: negative ? "test" : split.value,
    negative,
    label: label.value.trim() || "idle",
    frames: [],
  };
  status.textContent = "Ready in 1 second…";
  setTimeout(() => {
    recording = clip;
    status.textContent = "Demonstrate now (2 seconds)…";
    setTimeout(finish, 2000);
  }, 1000);
};
let start;
document.addEventListener(
  "studio:frame",
  ({ detail: { timestamp, input } }) => {
    if (!recording || recording.frames.length >= 40) return;
    const { hands, image, sides, body, aspect } = input;
    if (!recording.frames.length) {
      start = timestamp;
      recording.aspect = aspect;
    } else if (timestamp - start - recording.frames.at(-1).t < 50) return;
    recording.frames.push({ t: timestamp - start, hands, image, sides, body });
  }
);
save.onclick = () => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob(
      clips.map((clip) => JSON.stringify(clip) + "\n"),
      { type: "application/x-ndjson" }
    )
  );
  link.download = `gestures-${Date.now()}.jsonl`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
};
clear.onclick = () => {
  clips.length = 0;
  capture.disabled = false;
  save.disabled = clear.disabled = true;
  status.textContent = "Clips discarded.";
};
