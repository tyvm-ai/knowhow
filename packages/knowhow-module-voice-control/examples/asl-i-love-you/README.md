# ASL "I love you" recognizer (example automation)

An overlay-only computer-use automation. It watches the hand tracking from the voice-control module and recognizes the ASL **"I love you"** sign. It draws a small HUD in a screen corner with:

- a **target hand guide** (thumb out, index up, pinky up, middle and ring curled) to copy,
- **live per-finger feedback**: Thumb / Index / Middle / Ring / Pinky, each green (correct), red (wrong) or amber (borderline), with a ✓ / ✗ and "up" / "fold",
- your **live hand**: the full skeleton when the hub provides `hand.image` (21 mirrored points), otherwise just the mirrored wrist dot,
- a **hold-progress bar** and a **status line** ("Show the sign: thumb + index + pinky up", "Almost: fold your ring finger", "Hold it...", "I love you ✔").

It never clicks or types, and it doesn't register any gesture on the hub. The pose is the builtin `I love you` shape (mask `11001`: thumb, index and pinky extended; middle and ring folded).

## Files

| File | Purpose |
| --- | --- |
| `aslILoveYou.ts` | The automation (skill header, params, polling loop, overlay, celebration, cleanup). |
| `aslILoveYou.logic.ts` | Pure logic: `matchFingers`, `adviceFor`, `pickHand`, `createHoldTracker`, `guideHand`, `buildOverlay`, `hudBox`. No imports, no SDK, no clocks, so it is unit-tested directly. |
| `../../tests/aslILoveYou.test.ts` | Jest tests (logic, overlay validity, automation structure, headless fake run). |

## Prerequisites

1. `knowhow eye-tracking` is running (it hosts the hand tracking hub).
2. The Hand playground is open at <http://127.0.0.1:7465/hands> and the **camera is started**.
3. The computer-use module is installed (it provides `sdk.showOverlay` and `sdk.ext.hands`).

## Install

`.knowhow/` is gitignored, so the installed copy is never committed. This directory is the tracked source of truth. Copy **both** files, because the automation inlines its sibling:

```sh
mkdir -p .knowhow/automations
cp packages/knowhow-module-voice-control/examples/asl-i-love-you/aslILoveYou.ts \
   packages/knowhow-module-voice-control/examples/asl-i-love-you/aslILoveYou.logic.ts \
   .knowhow/automations/
```

(`aslILoveYou.logic.ts` is import-only. It is resolved by `import ... from './aslILoveYou.logic'` and never shows up as a runnable automation.)

## Run

```sh
knowhow computer run-automation aslILoveYou
```

or, from an agent, the `computerUseRunAutomation` tool with `name: "aslILoveYou"` and optional `params`. This draws a real overlay, but it doesn't drive the mouse or keyboard.

Dry run (perception only, overlays are suppressed): the `computerUseTestAutomation` tool with `name: "aslILoveYou"`.

## Params

| Param | Default | Meaning |
| --- | --- | --- |
| `holdMs` | `600` | How long the pose must be held continuously before it counts as recognized. |
| `corner` | `br` | HUD corner: `br`, `bl`, `tr` or `tl`. |
| `size` | `420` | HUD width in px (height is 0.8 × width). |
| `durationSec` | `120` | Stop automatically after this many seconds. |
| `once` | `false` | Stop after the first recognition (after the ~1.5 s celebration). |

Recognition logs `{ recognized: "I love you", count, hubConfirmations }` through `sdk.log`. `hubConfirmations` counts events from the hub's own `onGesture('I love you')`, which is used as a secondary signal only.

## How it works

- Polls `sdk.ext.hands.live()` every ~70 ms. A hub that is down (`null`) shows "Hand tracking offline: run `knowhow eye-tracking` and open /hands".
- `matchFingers` compares each finger's extension (`hand.fingers[]`, falling back to the `hand.mask` string) with the target mask. A finger is extended at ≥ `0.89`. Within 0.08 of that threshold it is shown amber.
- `createHoldTracker` requires `holdMs` of continuous match. A flicker shorter than 250 ms does not reset the hold, and frames older than 300 ms count as "no hand". The recognition edge fires once per hold and re-arms after you drop the sign.
- With two hands visible, the one named `I love you` is preferred, then the one with the most matching fingers.
- The overlay is cleared on exit (`sdk.onExit`).

## Reuse for other poses

Change the target mask (thumb, index, middle, ring, pinky; `1` = extended). For example, `matchFingers(hand, { target: "01001" })` is "Horns". `createHoldTracker({ match: { target: "01001", name: "Horns" } })` carries the same options to the tracker. The guide drawing (`guideHand`) is specific to I-love-you, so draw your own figure for other poses, or reuse the per-finger bars, which work with any mask.

## Troubleshooting

- **Offline message**: start `knowhow eye-tracking`, open `/hands` and start the camera.
- **Left/right confusion**: the feed is mirrored like the preview. Show the sign facing the camera as you would to another person. The thumb is expected on the outer side of your hand either way, because only extension values are compared.
- **Never reaches green**: improve lighting, keep the whole hand in frame, and spread the three extended fingers. Amber means a finger is close to the 0.89 threshold. The hub's `extension` is set by the Hand playground.
- **Recognized as something else**: thumb + pinky only is "Shaka", and index + pinky only is "Horns". The status line tells you which finger to change.
- **Flickers to 0 too easily or too slowly**: raise or lower `holdMs`.
- **Skeleton missing**: the hub didn't send `hand.image`. Only the wrist dot is drawn, and everything else still works.
- Nothing is committed from `.knowhow/automations/`. Re-copy the files after pulling updates.

## Tests

```sh
cd packages/knowhow-module-voice-control
npx jest tests/aslILoveYou.test.ts --runInBand
```

The headless automation tests use a fake SDK and a fake hand feed (no live run, no mouse or keyboard). They need `packages/knowhow-module-computer-use/ts_build` to exist, and are skipped if it doesn't. The copy-equality test is skipped when no installed copy exists.
