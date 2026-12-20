# Live text copilot benchmarks

Build the workspace CLI and voice module first. Run from the repository root with the workspace `knowhow` on PATH. Live testing requires `--live` or `KNOWHOW_LIVE_BENCH=1`. The driver starts `knowhow voice-agent --copilot --text --vad-debug` and waits for the text harness before writing to stdin.

## Saved automation takeover (real browser input)

With permission to play the current game, leave a playable Cateno Standard board visible in Chrome at https://playcateno.com/. Start the CLI below in a separate terminal pane and send the literal line to its `you>` prompt **without taking focus from Chrome** (e.g. `tmux send-keys -t <pane> 'Hey knowhow can you beat this game' Enter`).

```sh
KNOWHOW_TEXT_AS_SPEECH=1 knowhow voice-agent --text --vad-debug --quiet-whisper
```

This exercises wake extraction and the real models, not microphone capture or transcription. Record the initial turn. Require engineer dry-test completion, a READY result for `catenoPlay`, then foreground `computerUseRunAutomation` and an increasing browser turn count during that call. Fail if the foreground plays moves or scrolls before launch. A dry run, a spoken claim, or a launch attempt alone does not pass. Verify the final board independently; winning is a separate metric.

Supervise throughout. Switch focus away to pause input if necessary and send `/stop` to end the session. Do not reset the board for a repeat without permission.

## Gameplay

This prompt authorizes real desktop input and replacing the current game. Do not run alongside another operator. Keep Chrome focused during play.

```sh
voice=packages/knowhow-module-voice-control
npx ts-node --project "$voice/tsconfig.json" "$voice/scripts/liveBench.ts" \
  --live --win2048 --json --timeout-ms 420000 \
  --prompt 'Open 2048 in Chrome at https://play2048.co/, start a new game and play it yourself until you beat it.' \
  > "bench2048-$(date +%s).json"
```

**Use `--win2048` for game results.** It replaces reply matching. The driver checks for a live runner result during a launch, positive move and action counts, positive elapsed time, `won`, a 2048 tile, a return to listening and clean exit. An assistant claim cannot pass. A non-winning runner result ends the trial. Independently check the fresh board and the final spoken report: the runner verifies its own gameplay, not setup or reply accuracy.

Tool and handoff events go to stderr and the JSON timeline (ms from prompt). Stage offsets are from spawn. Use `1000 * game.moves / game.elapsedMs` for moves/s and `verified win` for time to win, not `totalMs` which includes startup, reporting and cleanup. `taskCostUsd` is the latest operator cost when available, not a team total.

### Supervision and preflight

Run `node packages/knowhow-computer-core/test/stream.js` from the repository root using the same executable and terminal as the CLI. Require actual frames, not just a stream ID. A discovery timeout is distinct from explicit `-3801` permission denial. Neither proves a static board. Check the effective capture report; polling is a compatibility run, not a native benchmark.

The stepped play watchdog reports every 15 seconds, fails without takeover at 30 seconds and fails at the first check after 35 seconds without increasing observed move counts. This is a telemetry check, not visual verification. Review the board and logs at least every 30 seconds; never leave another desktop operator running. `play.manualKeyCalls` counts calls, not confirmed moves. `play.attempts[].launchMs` is prompt-relative tool start; `sample.progress.milestones` uses runner-relative times. Missing observations are unknown. Verify the final screen independently before accepting a win.

The default engineer is Patcher. `engineerModel` and `engineerProvider` override agent defaults. Check `--vad-debug` runtime logs rather than inferring the resolved configuration from the agent name.

### Timing attribution

In win2048 mode the result has `timing` for the final turn (ms from that turn's prompt), built from `[voice] latency <task|engineer> ...: tool.started|completed <tool>` events. Starts and completions are paired FIFO per source and tool, then merged as intervals, so nested or parallel tools (for example `task` and `engineer` both running `computerUseRunAutomation`) are never double counted.

- `leadMs`: prompt to first tool start (model/routing before any tool).
- `toolMs`: wall time with at least one tool running. `overlapMs`: summed tool durations minus `toolMs` (concurrent time).
- `gapMs`: idle time between tools, from first start to last end. `tailMs`: last completion to end of turn (report, return to listening).
- `handoffMs`: first `task` tool start to the first `engineer` event (delegation latency), when both exist.
- `perToolMs`: union wall time per tool. `unclosed` tools are closed at turn end; `orphanCompleted` completions with no start are ignored.

`leadMs + toolMs + gapMs + tailMs = totalMs`. It is separate from the `play` summary and does not affect the verdict or the watchdog.

## Stepped, human-gated gameplay

`--stepped` (implies `--win2048`) splits setup into separate turns on one real session and makes a human confirm each one. Run it in an interactive terminal: stdin is the operator gate, stdout stays JSON, and prompts go to stderr.

```sh
voice=packages/knowhow-module-voice-control
npx ts-node --project "$voice/tsconfig.json" "$voice/scripts/liveBench.ts" \
  --live --stepped --json > "bench2048-stepped-$(date +%s).json"
```

Turns, sent in order: `Open 2048.`, `Start a new game.`, `Now play it yourself until you beat it.` The child gets `KNOWHOW_TEXT_AS_SPEECH=1`, so each turn is handled as speech.

After a setup turn the driver waits for the assistant reply **and then a `[voice] listening` line** (the parked state local shortcuts need). It then prints what to check. Look at the screen yourself (Chrome showing 2048, then a fresh board with score 0) and type `yes`. Anything else, or EOF, aborts with `fail`. There is no auto-confirm. Child output is ignored while you decide. Operator think time is recorded and is not counted against deadlines.

The final turn is autonomous and uses the same `--win2048` checks as above (live runner result with a `won` stop and a 2048 tile, return to listening, clean exit). A `play2048` result during a setup turn fails the trial. A spoken claim never passes.

JSON adds `turns[]`: `index`, `prompt`, `sentOffsetMs` (since spawn), `firstToolMs`, `replyMs`, `verifiedWinMs` (final turn), `confirmMs` and `confirmed`. All `*Ms` values except `sentOffsetMs` and `confirmMs` are relative to that turn's prompt. Timeline entries carry `turn` and also include local `[voice] latency shortcut: ...` attempts (as `shortcut ...`, also on stderr). Setup turns are limited by `--step-timeout-ms` (default min(timeout, 120000) in the API); `--timeout-ms` bounds the final turn.

## Conversation smoke test

```sh
voice=packages/knowhow-module-voice-control
npx ts-node --project "$voice/tsconfig.json" "$voice/scripts/liveBench.ts" \
  --live --prompt 'Reply with only blue.' --follow-up 'Reply with only green.' --json
```

Without game mode each assistant reply triggers the next `--follow-up` in the same process. Optional `--expect` checks a substring on each reply. Use simple single-reply turns, not long-running tasks. The default deadline is 120 seconds (420 in game mode). Use `--ready-timeout-ms`, `--timeout-ms`, `--grace-ms` or `--bin` to override startup timeout, overall deadline, cleanup grace period or executable. Cleanup sends `/stop` and closes stdin, escalating to SIGTERM then SIGKILL. Only `pass` returns exit code 0.

Offline (no live runs; stepped mode is tested with fake CLIs and streams): run `npx jest --runInBand liveBench voiceTeamToolsPlay2048 automationHandoff` from the voice module.
