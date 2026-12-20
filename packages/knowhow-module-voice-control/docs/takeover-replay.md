# Voice takeover replay — 2026-12-20

From this package run `npx jest --runInBand playthroughReplay contextualWhisperGate shortUpPressUp`. The session replay advances Date.now using the original command decision offsets; it does not sleep or manipulate the desktop. The first to last direction span is 26.348 s. The terminal supplied utterance order; missing timestamps, the dropped direction's duration and confidence, and some setup/stop timings are estimates. The replay assumes a successful engineer handoff. Separate fake HTTP Whisper tests exercise prompted/unprompted confidence handling.

| Routing | Original | Simulated |
| --- | --- | --- |
| Directional attempts dispatched | 11/13 | 13/13 |
| First natural stop interrupts | no | yes |
| Preparation begins | after takeover | manual activation, one worker |

These are attempt counts; retries now also execute. They don't imply identical board state. Original foreground takeover cost: 12 tools including launch, excluding background preparation.

## Cateno conversation

Run `npx jest --runInBand playthroughReplay copilot.test` for the no-lip-gate regression. The replay uses the terminal wording and voiced/audio durations for the five missed turns, with simulated offsets and a mock operator waiting for input. Before the fix, the restart reply and all four engineer questions failed to reach `send`. The test checks each delivery by utterance ID and text (including both identical questions), a status question after idle, and an unrelated statement that should stay local.

While a copilot is active, ordinary unmatched speech that passes the audio gates can reach the model as a possible follow-up within 8 seconds of a conversation turn. That can include nearby speech. Questions and quick repetitions also qualify during the rest of the follow-up window (default 30 seconds). The score measures conversational relevance heuristically, not speaker identity or recognition accuracy. These observations don't renew the window, interrupt tools or grant permission. The replay checks repetition increases confidence and an observation near expiry does not extend listening.

The live-tool test separately verifies that a status question doesn't interrupt play, whereas a combined stop and question interrupts with the full transcript. These tests check routing, not microphone recognition, model replies or game performance.

## Decision probe

`npx ts-node --transpile-only scripts/takeoverProbe.ts --model gpt-4.1-mini` uses OPENAI_API_KEY and incurs API costs. Real operator model, VoiceSession prompt/context and launch-parameter validation; synthetic setup replies, narrow tool schemas, immediate engineer reports, simulated desktop results. It does not run scripts or test timing, model reliability on real screenshots, engineer completion, or wins. Each iteration has two warm trials per title. Counts include the proposed launch.

| Iteration | 2048 | River Puzzle (synthetic) | Observation |
| --- | --- | --- | --- |
| Generic READY priority | 1,1 | 1,1 | Stale-state risk: skipped visual recheck |
| Add screenshot advice to opening instructions | 1,1 | 1,1 | No improvement |
| Put recheck beside READY after local inputs | 2,2 | 2,3 | Screenshot before launch, one extra focus |
| Repeat | 2,2 | 2,2 | Screenshot then validated launch |

Cold controls returned READY immediately on voiceEngineer, so cost two calls in every trial. No measured warm-vs-cold reduction in this fixture. The live baseline is not an A/B control. Verify with a real interactive session before inferring latency or total tool savings; keep the URL, focus and geometry checks. Jest passed 1,389 tests across 99 suites with a worker shutdown warning.
