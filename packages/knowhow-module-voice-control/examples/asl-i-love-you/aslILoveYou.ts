/**
 * @description Recognizes the ASL "I love you" hand sign (thumb, index and pinky up; middle and ring folded) from the camera hand tracking, and draws a corner HUD with a target hand guide, live per-finger green/red feedback, a hold-progress bar and a status line. Overlay only: it never clicks or types.
 * @window any (focus-independent: it only reads the hand-tracking hub and draws a click-through overlay)
 * @useWhen you want a demo or a template for hand-pose recognition with overlay feedback, and `knowhow eye-tracking` is running with the Hand playground open (http://127.0.0.1:7465/hands) and the camera started.
 * @startState the hand tracking hub is running and the camera is on; the hand may or may not be in view.
 * @endState the overlay is cleared. The run ends after durationSec seconds, after the first recognition when once=true, or when stopped.
 * @notes params: holdMs (600), corner ('br'|'bl'|'tr'|'tl', default 'br'), size (HUD width px, 420), durationSec (120), once (false). Uses hand.image (21 mirrored points) for the live skeleton when the hub provides it, else the wrist dot. Logic lives in ./aslILoveYou.logic (copy both files into .knowhow/automations/).
 */
import { sdk } from '@tyvm/knowhow-module-computer-use';
import {
  ILY_NAME,
  createHoldTracker,
  buildOverlay,
  hudBox,
} from './aslILoveYou.logic';

const params: any = (sdk as any).params || {};
const holdMs = Number(params.holdMs) > 0 ? Number(params.holdMs) : 600;
const corner = String(params.corner || 'br');
const size = Number(params.size) > 0 ? Number(params.size) : 420;
const durationSec = Number(params.durationSec) > 0 ? Number(params.durationSec) : 120;
const once = params.once === true || params.once === 'true';
const CELEBRATE_MS = 1500;

const screen = await sdk.screenSize();
const box = hudBox(screen, corner, size);
const tracker = createHoldTracker({ holdMs, releaseMs: 250, staleMs: 300 });

let celebrateUntil = 0;
let recognizedCount = 0;
let gestureEvents = 0;
const startedAt = Date.now();

const hands: any = (sdk as any).ext && (sdk as any).ext.hands;
let unsubscribe: any = null;
if (hands && typeof hands.onGesture === 'function') {
  // Secondary confirmation from the hub's own gesture engine (never required).
  try {
    unsubscribe = hands.onGesture(ILY_NAME, () => {
      gestureEvents++;
    });
  } catch (e) {
    sdk.log({ warn: 'onGesture unavailable', error: String(e) });
  }
}

sdk.onExit(async () => {
  try {
    if (typeof unsubscribe === 'function') unsubscribe();
  } catch {
    /* ignore */
  }
  await sdk.clearOverlay();
});

async function tick() {
  const now = Date.now();
  if (now - startedAt > durationSec * 1000) {
    sdk.ctl.stop();
    return;
  }
  let live: any = null;
  try {
    live = hands ? await hands.live() : null;
  } catch {
    live = null;
  }
  const hold = tracker.update(live, now);
  if (hold.justRecognized) {
    recognizedCount++;
    celebrateUntil = now + CELEBRATE_MS;
    sdk.log({ recognized: ILY_NAME, count: recognizedCount, hubConfirmations: gestureEvents });
  }
  const celebrate = now < celebrateUntil;
  await sdk.showOverlay(
    buildOverlay({
      box,
      screen,
      match: hold.match,
      hold,
      hand: hold.hand,
      offline: hold.offline,
      celebrate,
    }),
  );
  if (once && recognizedCount > 0 && !celebrate) sdk.ctl.stop();
}

await sdk.runEvery(tick, 70);
