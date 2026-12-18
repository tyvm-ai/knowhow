# Terminal voice mode: streaming transcription

`/voice` toggles voice mode in the terminal chat. While it is on, input comes
from the microphone instead of the keyboard.

## Behaviour

1. `/voice` enables voice mode: "Voice mode enabled - speak, press Enter to send, enter /voice to exit".
2. The next prompt starts recording immediately. There is no "press Enter to start" step.
3. Roughly every 5 seconds a finished chunk of audio is transcribed and its text is
   appended to the input line, so you see the text appear while you speak.
4. You can edit the line (fix a word, delete something) while recording. Later
   chunks are appended to whatever is on the line at that moment.
5. **Enter** stops recording, transcribes the audio that was still pending, and sends
   everything shown.
6. Typing `/voice` and pressing Enter sends the command, which turns voice mode off.

## Design

This is **chunked** transcription, not true streaming. It reuses the backend the CLI
already uses for audio (`Clients.createAudioTranscription("openai", { model: "whisper-1" })`,
the same call `MediaProcessorService` makes).

| Piece | File | Notes |
| --- | --- | --- |
| Text handling (pure, unit tested) | `src/voiceStreaming.ts` | cleaning chunks, joining text, serial transcription queue, segment selection, command rewriting, feature flag |
| Recording, polling, wiring | `src/microphone.ts` | `voiceToText()` (streaming with fallback), `voiceToTextBatch()` (legacy) |
| Live input line | `src/utils/InputQueueManager.ts` | new `getLiveLine()` / `setLiveLine()`, exported from `src/utils` as `getLiveInput` / `setLiveInput` |
| Messages | `src/chat/modules/VoiceModule.ts` | enable message and hint |

- **Segmenting.** The configured mic command (default `sox -t coreaudio "$1" ... /tmp/knowhow.wav`)
  is rewritten to `... "<tmpdir>/seg.wav" trim 0 5 : newfile : restart`. sox then writes
  `seg001.wav`, `seg002.wav`, ... into a private temp directory.
- **Polling.** Once a second the directory is listed. The newest file is still being
  written, so only older files are transcribed. After recording stops, all files are.
- **Ordering.** `ChunkTranscriptionQueue` runs one transcription at a time in file order, so
  a slow request cannot reorder text. A chunk that fails is skipped and earlier text is kept.
  The text so far (last ~200 characters) is passed as Whisper's `prompt` for continuity.
- **Cost bound.** Each audio second is transcribed once. Chunks are never re-sent.
- **Cleanup.** The temp directory is removed when the prompt returns.

## Fallback

The previous record-then-transcribe-once flow is kept as `voiceToTextBatch()`
(still using `/tmp/knowhow.wav` and `convertAudioToText`). It is used when:

- `KNOWHOW_VOICE_STREAMING` is `0`, `false`, `off` or `no`;
- stdout is not a TTY;
- the configured mic command is not a plain `sox ... /tmp/knowhow.wav` command that can be
  segmented (e.g. a custom ffmpeg command);
- streaming setup throws.

The fallback uses the new wording too: "Press Enter to start recording (enter /voice to exit)".

## Limitations

- Latency is about one chunk (5s) plus the Whisper round trip, and text appears in
  bursts, not word by word.
- A word spoken across a chunk boundary can be split or mis-transcribed. There is no overlap
  dedupe because chunks do not overlap.
- Each chunk is a separate paid Whisper request.
- Only sox-based mic commands stream. Other recorders use the batch fallback.
- When Enter is pressed, the last chunk is transcribed after the text is sent off the
  prompt, so there can be a short pause before the message goes out.

## Not verified

Developed on a machine with no microphone and no `sox`, and without a Whisper key.
The recorder process, sox `newfile : restart` behaviour, live Whisper calls and the real
terminal redraw were **not exercised end to end**. The unit tests cover the text logic and
the live-line API against a fake readline.

## Future work

- A real streaming speech-to-text API (websocket or realtime) with partial hypotheses
  that are replaced as they firm up.
- ffmpeg segmenting (`-f segment`) for platforms without sox.
- Overlapping windows with word-level dedupe to fix boundary splits.
