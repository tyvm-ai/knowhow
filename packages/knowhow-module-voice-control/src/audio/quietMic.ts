import type { ContinuousAudioBackend, ContinuousTranscriptOptions, PcmFrame } from "./types";
import { pcmRms } from "./vad";

/**
 * Opt-in "quiet whisper" mic mode. Nothing here changes defaults: the caller
 * must explicitly wrap the backend with {@link GainAudioBackend} and/or merge
 * {@link quietWhisperVadOptions} into the ContinuousTranscriptOptions.
 *
 * Gain is applied BEFORE VAD and recognition, so `speechThreshold` and all
 * recognizer input are in post-gain units.
 */

export interface QuietMicOptions {
  /** Fixed linear gain applied to PCM. Default 6. */
  gain?: number;
  /** Adapt gain toward `targetRms` (bounded by minGain..maxGain). Default false. */
  autoGain?: boolean;
  /** Target speech RMS (0..1, post-gain) for auto gain. Default 0.06. */
  targetRms?: number;
  minGain?: number;
  /** Hard ceiling, also bounds noise amplification. Default 24. */
  maxGain?: number;
  /** Envelope decay per second for auto gain (0..1 retained per second). Default 0.5. */
  envelopeDecayPerSec?: number;
}

export const DEFAULT_QUIET_GAIN = 6;

/** Multiply 16-bit LE PCM by `gain`, hard-clipping to int16. Returns a new buffer. */
export function applyGainPcm(pcm: Buffer, gain: number): Buffer {
  if (!Number.isFinite(gain) || gain < 0) throw new Error("gain must be a finite number >= 0");
  const out = Buffer.alloc(pcm.length - (pcm.length % 2));
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    const scaled = Math.round(pcm.readInt16LE(offset) * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), offset);
  }
  return out;
}

/**
 * VAD options tuned for quiet whispered speech. `speechThreshold` is in
 * POST-gain units (default 0.015 ≈ 0.0025 raw at the default 6x gain).
 * Longer pre-roll keeps soft consonant onsets; slightly longer minSpeech
 * rejects clicks amplified by gain; long utterance cap is tightened.
 */
export function quietWhisperVadOptions(
  overrides: ContinuousTranscriptOptions = {},
): ContinuousTranscriptOptions {
  return {
    speechThreshold: 0.015,
    minSpeechMs: 120,
    silenceMs: 900,
    preRollMs: 300,
    maxUtteranceMs: 20_000,
    ...overrides,
  };
}

/**
 * Derive a post-gain speech threshold from observed ambient frame RMS values
 * (post-gain): a margin above the p90 noise level, bounded to sane limits.
 */
export function calibrateSpeechThreshold(
  postGainNoiseRms: readonly number[],
  opts: { multiplier?: number; min?: number; max?: number } = {},
): number {
  const { multiplier = 2, min = 0.008, max = 0.08 } = opts;
  if (!postGainNoiseRms.length) return min;
  const sorted = [...postGainNoiseRms].sort((a, b) => a - b);
  const p90 = sorted[Math.min(sorted.length - 1, Math.floor(0.9 * sorted.length))];
  return Math.max(min, Math.min(max, p90 * multiplier));
}

/** Wraps a backend, scaling every frame (fixed or slowly-adapting gain). */
export class GainAudioBackend implements ContinuousAudioBackend {
  private readonly o: Required<QuietMicOptions>;
  private envelope = 0;
  private lastTs = Number.NaN;
  private currentGain: number;

  constructor(
    private readonly inner: ContinuousAudioBackend,
    options: QuietMicOptions = {},
  ) {
    this.o = {
      gain: options.gain ?? DEFAULT_QUIET_GAIN,
      autoGain: options.autoGain ?? false,
      targetRms: options.targetRms ?? 0.06,
      minGain: options.minGain ?? 1,
      maxGain: options.maxGain ?? 24,
      envelopeDecayPerSec: options.envelopeDecayPerSec ?? 0.5,
    };
    if (!(this.o.gain >= 0) || !(this.o.minGain >= 0) || this.o.maxGain < this.o.minGain) {
      throw new Error("invalid gain configuration");
    }
    this.currentGain = Math.min(this.o.maxGain, Math.max(this.o.minGain, this.o.gain));
  }

  /** Gain applied to the most recent frame. */
  get gain(): number {
    return this.currentGain;
  }

  async *frames(signal: AbortSignal): AsyncIterable<PcmFrame> {
    for await (const frame of this.inner.frames(signal)) {
      yield { pcm: applyGainPcm(frame.pcm, this.nextGain(frame)), timestamp: frame.timestamp };
    }
  }

  close(): Promise<void> {
    return this.inner.close?.() ?? Promise.resolve();
  }

  private nextGain(frame: PcmFrame): number {
    if (!this.o.autoGain) return (this.currentGain = this.o.gain);
    const rms = pcmRms(frame.pcm);
    const dt = Number.isNaN(this.lastTs) ? 0 : Math.max(0, frame.timestamp - this.lastTs) / 1000;
    this.lastTs = frame.timestamp;
    // Fast attack, slow decay peak-envelope of RAW level.
    this.envelope = Math.max(rms, this.envelope * Math.pow(this.o.envelopeDecayPerSec, dt));
    const wanted = this.envelope > 1e-5 ? this.o.targetRms / this.envelope : this.o.maxGain;
    this.currentGain = Math.min(this.o.maxGain, Math.max(this.o.minGain, wanted));
    return this.currentGain;
  }
}
