/** Optional macOS Gesture Studio demo. No audio writes without --apply. */
import { execFile } from "child_process";
import { promisify } from "util";
import { setTimeout as sleep } from "timers/promises";
import { HandsClient, HandsLive } from "./hands";

// Latch the starting position after a short hold. Never transfer a drag to a
// different hand or bridge a camera pause. Position controls level, not rate.
export function volumeDrag(pose: string, axis: "x" | "y", reverse: boolean) {
  let id: unknown,
    start = 0,
    last = 0,
    origin = 0;
  return (frame: HandsLive | null, now: number) => {
    const hand = frame?.hands.length === 1 ? frame.hands[0] : null;
    const value = hand?.position?.[axis];
    if (
      !hand ||
      hand.name !== pose ||
      !Number.isFinite(value) ||
      now - frame.timestamp > 300
    ) {
      id = undefined;
      return null;
    }
    if (id !== hand.id || !last || frame.timestamp - last > 300) {
      id = hand.id;
      start = frame.timestamp;
      origin = value;
    }
    last = frame.timestamp;
    if (last - start < 350) {
      origin = value;
      return null;
    }
    const delta =
      (value - origin) * (axis === "y" ? -1 : 1) * (reverse ? -1 : 1);
    return Math.abs(delta) < 0.025 ? 0 : Math.round(delta * 150);
  };
}

async function main() {
  const args = process.argv.slice(2),
    apply = args.includes("--apply");
  const pose =
    args.find((arg) => arg.startsWith("--pose="))?.slice(7) || "Pinch";
  const drag = volumeDrag(
    pose,
    args.includes("--horizontal") ? "x" : "y",
    args.includes("--reverse")
  );
  const client = new HandsClient();
  const {
    getHtmlOverlayService,
  } = require("@tyvm/knowhow-module-computer-use");
  const overlay = getHtmlOverlayService(),
    id = `volume-demo-${process.pid}`;
  const script = (code: string) =>
    promisify(execFile)("/usr/bin/osascript", ["-e", code], { timeout: 1000 });
  let stopped = false,
    base: number | undefined,
    displayed: number | undefined,
    preview = 50;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      stopped = true;
    });
  const hide = async () => {
    if (displayed !== undefined) await overlay.unmountLayer(id);
    base = displayed = undefined;
  };
  console.log(
    `${
      apply ? "System volume" : "Preview only"
    } · hold ${pose} with one hand, move, then release. Ctrl+C to exit.`
  );
  try {
    while (!stopped) {
      await sleep(75);
      const change = drag(await client.live({ timeoutMs: 250 }), Date.now());
      if (change === null) {
        await hide();
        continue;
      }
      if (base === undefined) {
        base = apply
          ? Number(
              (
                await script("output volume of (get volume settings)")
              ).stdout.trim()
            )
          : preview;
        if (!Number.isFinite(base))
          throw Error("Output device has no adjustable volume");
        preview = base;
      }
      const level = Math.max(0, Math.min(100, base + change));
      if (displayed === level || stopped) continue;
      await overlay.mountLayer({
        id,
        x: 48,
        y: 72,
        width: 288,
        height: 96,
        interactive: false,
        html: `<div style="background:#111927ee;color:white;border-radius:18px;padding:18px;font:600 16px system-ui"><span style="float:right">${level}%</span>${
          apply ? "Volume" : "Volume · preview"
        }<div style="margin-top:14px;background:#fff2;border-radius:8px"><div style="background:#62e6c1;border-radius:8px;height:10px;width:${level}%"></div></div></div>`,
      });
      displayed = level;
      if (apply && !stopped && level !== preview)
        await script(`set volume output volume ${level}`);
      preview = level;
    }
  } finally {
    await hide();
  }
}
if (require.main === module)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
