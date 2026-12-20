import { request, ClientRequest } from "http";
import type { Duplex } from "stream";
import type { GazeSample } from "./eyeTracking";

// Keep one update in flight and replace queued coordinates rather than replaying a backlog.
export function gazeFeed(port: number) {
  const address = { hostname: "127.0.0.1", port };
  let socket: Duplex | undefined;
  let req: ClientRequest | undefined;
  let pending = "";
  let legacy = false;
  let retryAt = 0;
  let timer: NodeJS.Timeout | undefined;
  function reset() {
    clearTimeout(timer);
    timer = undefined;
    socket?.destroy();
    socket = undefined;
    req?.destroy();
    req = undefined;
    legacy = false;
    pending = "";
    retryAt = Date.now() + 2000;
  }
  function ready() {
    clearTimeout(timer);
    timer = undefined;
    req = undefined;
    flush();
  }
  function flush() {
    if (!pending || timer) return;
    timer = setTimeout(reset, 1000);
    if (socket) {
      socket.write(pending + "\n");
      pending = "";
      return;
    }
    // Older running daemons return 404 instead of upgrading. Keep their POST API working.
    const current = req = request(legacy ? {
      ...address, method: "POST", path: "/gaze", headers: { "Content-Type": "application/json" },
    } : {
      ...address, path: "/gaze-stream", headers: { Connection: "Upgrade", Upgrade: "knowhow-gaze" },
    });
    current.on("error", () => { if (req === current) reset(); });
    current.on("response", res => {
      res.resume();
      if (req !== current) return;
      if (!legacy && res.statusCode === 404) legacy = true;
      else if (!legacy || res.statusCode !== 200) return reset();
      ready();
    });
    current.on("upgrade", (_, stream) => {
      stream.on("error", () => stream.destroy());
      if (req !== current) return stream.destroy();
      socket = stream;
      stream.on("close", () => { if (socket === stream) reset(); });
      stream.on("data", () => { if (socket === stream) ready(); });
      ready();
    });
    current.end(legacy ? pending : undefined);
    if (legacy) pending = "";
  }
  return {
    send(sample: GazeSample) {
      if (sample.source === "page" || Date.now() < retryAt) return;
      pending = JSON.stringify({ x: sample.x, y: sample.y, snapped: !!sample.snapped, snappedElement: sample.snappedElement ?? null });
      flush();
    },
    close: reset,
  };
}

// evalJs runs on every display. The helper supplies screen-local CSS coordinates and
// one final outside event when gaze crosses to a different monitor.
export function markerScript(id: string) {
  const layer = {
    id, interactive: false, zIndex: 2147483647,
    html: '<div hidden style="position:absolute;left:0;top:0;width:80px;height:80px;box-sizing:border-box;border:4px solid #42ff79;border-radius:8px;pointer-events:none;will-change:transform"></div>',
    js: `
      const box = root.querySelector('[hidden]');
      let x, y, target, frame, expiry;
      function hide() {
        clearTimeout(expiry);
        cancelAnimationFrame(frame);
        frame = 0;
        box.hidden = true;
      }
      function draw() {
        frame = 0;
        const distance = Math.hypot(target.x - x, target.y - y);
        if (box.hidden || target.snapped || distance < 1 || distance > 48) {
          x = target.x; y = target.y;
        } else {
          x += (target.x - x) * 0.68;
          y += (target.y - y) * 0.68;
          frame = requestAnimationFrame(draw);
        }
        box.style.transform = 'translate3d(' + (x - 40) + 'px,' + (y - 40) + 'px,0)';
        box.hidden = false;
      }
      function update(event) {
        target = event.detail;
        if (!target.inside) return hide();
        clearTimeout(expiry);
        expiry = setTimeout(hide, 500);
        if (!frame) frame = requestAnimationFrame(draw);
      }
      window.addEventListener('knowhow:gaze', update);
      overlay.onCleanup(id, () => {
        window.removeEventListener('knowhow:gaze', update);
        hide();
      });`,
  };
  // Markers from earlier eye-tracking processes (dead PIDs) would keep drawing duplicate boxes; drop them first.
  const prefix = id.replace(/\d+$/, "");
  return `for (const stale of window.__knowhowOverlay.list()) {
    if (stale !== ${JSON.stringify(id)} && stale.startsWith(${JSON.stringify(prefix)}) && /^\\d+$/.test(stale.slice(${prefix.length}))) window.__knowhowOverlay.unmount(stale);
  }
  return await window.__knowhowOverlay.mount(${JSON.stringify(layer)});`;
}

export interface GestureEventInfo { name: string; id: number; timestamp: number }

// Pure: the overlay-page script that dispatches knowhow:gesture for each event
// (detail {name,id,timestamp,active}; also window.__knowhowGesture), like knowhow:gaze.
export function gestureScript(events: GestureEventInfo[], active: string[] = []): string {
  const details = events.map(e => ({ name: e.name, id: e.id, timestamp: e.timestamp, active }));
  return `for (const d of ${JSON.stringify(details)}) {
    window.__knowhowGesture = d;
    window.dispatchEvent(new CustomEvent('knowhow:gesture', { detail: d }));
  }`;
}

// Forwards NEW gesture events to every desktop overlay through the overlay daemon's /eval.
// One request in flight; events arriving meanwhile are batched (bounded). Failures back off like gazeFeed.
export function gestureFeed(port: number) {
  let queue: { events: GestureEventInfo[]; active: string[] }[] = [];
  let busy = false;
  let retryAt = 0;
  let closed = false;
  let req: ClientRequest | undefined;
  function pump() {
    if (busy || closed || !queue.length) return;
    const batch = queue.splice(0, 8);
    const events = batch.flatMap(b => b.events);
    const active = batch[batch.length - 1].active;
    const payload = JSON.stringify({ js: gestureScript(events, active) });
    busy = true;
    const done = (ok: boolean) => {
      if (!busy) return;
      busy = false;
      req = undefined;
      if (!ok) { retryAt = Date.now() + 2000; queue = []; }
      else pump();
    };
    const current = req = request({
      hostname: "127.0.0.1", port, method: "POST", path: "/eval", timeout: 2000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    });
    current.on("error", () => done(false));
    current.on("timeout", () => { current.destroy(); done(false); });
    current.on("response", res => { res.resume(); res.on("end", () => done(res.statusCode === 200)); });
    current.end(payload);
  }
  return {
    send(events: GestureEventInfo[], active: string[] = []) {
      if (closed || !events.length || Date.now() < retryAt) return;
      queue.push({ events, active });
      if (queue.length > 32) queue.shift();
      pump();
    },
    close() {
      closed = true;
      queue = [];
      req?.destroy();
    },
  };
}
