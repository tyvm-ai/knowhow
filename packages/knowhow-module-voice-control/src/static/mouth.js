// Mouth activity diagnostics + training practice. Polls GET /api/lips (Bearer auth). All fields optional:
// { ts, active, speaking, source, openness 0..1, activity 0..1, threshold, baseline, ratio, cameras }
const $ = (id) => document.getElementById(id);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const fmt = (v, d = 3) => (v === undefined ? "–" : v.toFixed(d));
const clamp01 = (v) => Math.max(0, Math.min(1, v ?? 0));
const history = [];
let last, lastOk = 0, sampler;
const rounds = {};

async function poll() {
  try {
    const res = await fetch("/api/lips", { headers: { authorization: "Bearer " + window.mouthToken } });
    if (res.status === 204) { last = undefined; lastOk = Date.now(); }
    else if (!res.ok) throw Error(String(res.status));
    else { last = await res.json(); lastOk = Date.now(); }
    const live = last?.running && last.present;
    $("conn").textContent = live ? "live" : last?.enabled === false ? "disabled" :
      last?.running ? "no face detected" : "waiting for native tracker";
    $("conn").className = "pill " + (live ? "on" : "bad");
  } catch (e) {
    last = undefined;
    $("conn").textContent = "disconnected";
    $("conn").className = "pill bad";
  }
  render();
}

function render() {
  const d = last || {};
  const openness = num(d.open), activity = num(d.activity), threshold = num(d.threshold);
  const active = d.present && d.active === true;
  $("state").textContent = active ? "mouth active" : "idle";
  $("state").className = "pill" + (active ? " on" : "");
  const ts = num(d.lastFrameAt);
  $("age").textContent = ts ? `${Math.max(0, Date.now() - ts)} ms old` : "";
  $("openV").textContent = fmt(openness);
  $("actV").textContent = fmt(activity);
  $("thrV").textContent = fmt(threshold);
  $("openBar").style.width = clamp01(openness) * 100 + "%";
  $("actBar").style.width = clamp01(activity) * 100 + "%";
  $("thrMark").style.left = clamp01(threshold) * 100 + "%";
  $("thrMark").style.display = threshold === undefined ? "none" : "block";
  const rows = Object.entries(d).filter(([, v]) => typeof v !== "object");
  $("diag").innerHTML = rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(String(v))}</td></tr>`).join("");
  if (d.running && d.present && activity !== undefined) {
    history.push({ t: Date.now(), a: activity, o: openness ?? 0, thr: threshold });
    while (history.length > 300) history.shift();
    if (sampler) sampler.push(activity);
  }
  plot();
}

function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function plot() {
  const c = $("plot"), g = c.getContext("2d"), w = c.width, h = c.height;
  g.clearRect(0, 0, w, h);
  const line = (key, color) => {
    g.beginPath();
    g.strokeStyle = color;
    history.forEach((p, i) => {
      const x = (i / 299) * w, y = h - clamp01(p[key]) * (h - 4) - 2;
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    });
    g.stroke();
  };
  line("o", "#4a6fa5");
  line("a", "#62e6c1");
  const thr = history.at(-1)?.thr;
  if (thr !== undefined) {
    g.strokeStyle = "#ff9d37";
    g.setLineDash([4, 4]);
    g.beginPath();
    const y = h - clamp01(thr) * (h - 4) - 2;
    g.moveTo(0, y);
    g.lineTo(w, y);
    g.stroke();
    g.setLineDash([]);
  }
}

export function summarize(values) {
  if (!values.length) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return { n: s.length, mean, p50: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], max: s[s.length - 1] };
}

function advise() {
  const q = rounds.silent, t = rounds.speak;
  if (!q || !t) return "Run both rounds for a threshold suggestion.";
  if (t.p50 <= q.p95) return "Silent and speaking levels overlap – improve lighting/camera angle and retry.";
  return `Suggested threshold ≈ ${((q.p95 + t.p50) / 2).toFixed(3)} (between silent p95 ${q.p95.toFixed(3)} and speaking median ${t.p50.toFixed(3)}).`;
}

function runRound(kind, text) {
  if (sampler) return;
  const buttons = ["bSilent", "bSpeak"].map($);
  buttons.forEach((b) => (b.disabled = true));
  sampler = [];
  const start = Date.now();
  const tick = setInterval(() => {
    const left = Math.max(0, 4 - (Date.now() - start) / 1000);
    $("prompt").textContent = `${text} (${left.toFixed(1)}s)`;
    if (left > 0) return;
    clearInterval(tick);
    rounds[kind] = summarize(sampler);
    sampler = undefined;
    buttons.forEach((b) => (b.disabled = false));
    $("prompt").textContent = rounds[kind] ? "Done." : "No samples – is the tracker running?";
    renderStats();
  }, 100);
}

function renderStats() {
  const row = (name, s) => s ? `<tr><th>${name}</th><td>n=${s.n}</td><td>mean ${s.mean.toFixed(3)}</td><td>p50 ${s.p50.toFixed(3)}</td><td>p95 ${s.p95.toFixed(3)}</td><td>max ${s.max.toFixed(3)}</td></tr>` : "";
  $("stats").innerHTML = row("Silent", rounds.silent) + row("Speaking", rounds.speak);
  $("advice").textContent = advise();
}

$("bSilent").onclick = () => runRound("silent", "Stay silent, mouth closed…");
$("bSpeak").onclick = () => runRound("speak", "Talk normally…");
$("bReset").onclick = () => {
  delete rounds.silent;
  delete rounds.speak;
  $("prompt").textContent = "Press a button to start.";
  renderStats();
};
setInterval(poll, 100);
poll();
