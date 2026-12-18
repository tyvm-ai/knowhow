/**
 * Pure helpers for terminal voice mode's streaming (chunked) transcription.
 *
 * Deliberately free of heavy imports (no services/clients/readline) so the
 * text-handling logic can be unit-tested in isolation. The recording and
 * input-line wiring lives in microphone.ts.
 */

/** Prompt shown before recording starts. */
export const VOICE_START_PROMPT =
  "Press Enter to start recording (enter /voice to exit): ";
/** Prompt shown while recording with live (streaming) transcription. */
export const VOICE_STREAMING_PROMPT =
  "🎤 Recording - text appears as you speak. Press Enter to send (enter /voice to exit): ";
/** Prompt shown while recording with the legacy transcribe-at-the-end fallback. */
export const VOICE_LEGACY_STOP_PROMPT =
  "Press Enter to stop recording (enter /voice to exit): ";

/** Seconds of audio per streamed chunk. */
export const DEFAULT_SEGMENT_SECONDS = 5;

/** The file the default/legacy recording command writes to. */
export const LEGACY_RECORDING_PATH = "/tmp/knowhow.wav";

/** Whisper emits these for silence/noise; they must never reach the input. */
const NOISE_MARKER = /^[\[(]\s*(blank[_ ]audio|silence|music|noise|inaudible)\s*[\])]$/i;

/** Normalise one transcribed chunk: collapse whitespace and drop noise markers. */
export function cleanChunk(raw: string | undefined | null): string {
  if (!raw) return "";
  const collapsed = String(raw).replace(/\s+/g, " ").trim();
  if (!collapsed || NOISE_MARKER.test(collapsed)) return "";
  return collapsed;
}

/**
 * Append a transcribed chunk to the text already in the input, joining with a
 * single space. Existing text (including user edits) is preserved verbatim.
 */
export function appendTranscript(existing: string, chunk: string): string {
  const clean = cleanChunk(chunk);
  if (!clean) return existing;
  if (!existing || !existing.trim()) return clean;
  return /\s$/.test(existing) ? existing + clean : `${existing} ${clean}`;
}

/** Last `maxChars` characters of the transcript, used as Whisper's continuity prompt. */
export function promptTail(text: string, maxChars = 200): string {
  if (text.length <= maxChars) return text;
  const tail = text.slice(-maxChars);
  // Avoid starting mid-word when possible.
  const firstSpace = tail.indexOf(" ");
  return firstSpace > 0 && firstSpace < 40 ? tail.slice(firstSpace + 1) : tail;
}

/** True when the submitted text is a slash command (e.g. /voice) rather than speech. */
export function isCommandInput(text: string): boolean {
  return text.trim().startsWith("/");
}

/**
 * Combine what was in the input when Enter was pressed with text transcribed
 * from audio that was still in flight at that moment.
 */
export function combineSubmitted(submitted: string, tail: string): string {
  if (isCommandInput(submitted)) return submitted;
  return appendTranscript(submitted, tail).trim();
}

/**
 * Which audio segment files are safe to transcribe. sox writes
 * seg001.wav, seg002.wav, ... so while recording the highest-numbered file is
 * still being written; once recording has finished all of them are complete.
 */
export function completedSegments(files: string[], finished: boolean): string[] {
  const wavs = files.filter((f) => f.toLowerCase().endsWith(".wav")).sort();
  return finished ? wavs : wavs.slice(0, -1);
}

/**
 * Turn the configured sox record command into one that writes fixed-length
 * segments. Returns null (=> use the legacy single-file flow) unless the
 * command is a plain `sox ... /tmp/knowhow.wav` invocation we can safely extend.
 */
export function buildSegmentCommand(
  recordCommand: string,
  segmentDir: string,
  segmentSeconds: number = DEFAULT_SEGMENT_SECONDS
): string | null {
  const trimmed = recordCommand.trim();
  if (!/^sox\s/.test(trimmed)) return null;
  if (!trimmed.endsWith(` ${LEGACY_RECORDING_PATH}`)) return null;
  if (/[`$"\\\n\r]/.test(segmentDir)) return null;
  const head = trimmed.slice(0, trimmed.length - LEGACY_RECORDING_PATH.length);
  return `${head}"${segmentDir}/seg.wav" trim 0 ${segmentSeconds} : newfile : restart`;
}

/** Streaming is on unless disabled via KNOWHOW_VOICE_STREAMING=0/false/off or there is no TTY. */
export function isStreamingEnabled(
  env: Record<string, string | undefined>,
  isTTY: boolean | undefined
): boolean {
  const flag = (env.KNOWHOW_VOICE_STREAMING || "").trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(flag)) return false;
  return !!isTTY;
}

export type TranscribeFn = (file: string, prompt: string) => Promise<string>;

/**
 * Transcribes audio chunks strictly in order (one at a time), accumulating the
 * text and reporting each cleaned chunk via `onText`. Failures are recorded and
 * skipped so one bad chunk never stalls the live transcript.
 */
export class ChunkTranscriptionQueue {
  private chain: Promise<void> = Promise.resolve();
  private seen = new Set<string>();
  public text = "";
  public errors: unknown[] = [];

  constructor(
    private transcribe: TranscribeFn,
    private onText: (chunkText: string) => void
  ) {}

  push(file: string): void {
    if (this.seen.has(file)) return;
    this.seen.add(file);
    this.chain = this.chain.then(async () => {
      try {
        const raw = await this.transcribe(file, promptTail(this.text));
        const clean = cleanChunk(raw);
        if (!clean) return;
        this.text = appendTranscript(this.text, clean);
        this.onText(clean);
      } catch (e) {
        this.errors.push(e);
      }
    });
  }

  /** Resolves once every pushed chunk has been transcribed (or failed). */
  drain(): Promise<void> {
    return this.chain;
  }
}
