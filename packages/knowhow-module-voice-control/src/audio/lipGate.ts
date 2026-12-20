import type { TranscriptEvent, TranscriptSource } from "../types";
import type { RecognitionContext } from "../keyGate";

/**
 * Lip-activity gate. Speech only reaches the agent/actions if lip activity
 * (from the camera / lip HTTP service) recently overlapped the utterance.
 * FAILS CLOSED: provider error, timeout, missing/stale data, no overlap, or
 * malformed timing all reject. All times are epoch ms (same clock as
 * PcmFrame.timestamp / TranscriptEvent.spokenAt).
 *
 * Wiring contract (for the HTTP client): implement {@link LipActivityProvider}
 * (or feed a {@link LipActivityBuffer} via `push`/`pushSpan`).
 */

/** A contiguous interval where lips were moving. */
export interface LipSpan {
  startMs: number;
  endMs: number;
}

export interface LipActivitySnapshot {
  /** Lip-moving intervals (any order; may be open-ended recent span, endMs = latest sample). */
  spans: readonly LipSpan[];
  /** Time of the newest camera/lip observation (active OR inactive). Used to detect frozen/dead feeds. */
  lastObservedAtMs?: number;
}

export interface LipActivityProvider {
  /** Return lip activity covering [fromMs, toMs]. Must reject/throw on any failure. */
  getActivity(fromMs: number, toMs: number, signal?: AbortSignal): Promise<LipActivitySnapshot> | LipActivitySnapshot;
}

export interface LipGateOptions {
  /** Required overlap between speech and lip activity. Default 150. */
  minOverlapMs?: number;
  /** Lip evidence is padded around the speech window by this much (camera/audio latency). Default 400. */
  toleranceMs?: number;
  /** Overlapping lip activity must have ended no longer than this before `now`. Default 5000. */
  maxAgeMs?: number;
  /** Feed must have been observed within this long of `now`, else reject. Default 2000. */
  maxFeedStalenessMs?: number;
  /** Provider call timeout (reject on expiry). Default 750. */
  timeoutMs?: number;
  now?: () => number;
}

export type LipGateReason =
  | "ok"
  | "invalid-window"
  | "provider-error"
  | "provider-timeout"
  | "no-feed"
  | "stale-feed"
  | "no-activity"
  | "insufficient-overlap"
  | "stale-activity";

export interface LipGateVerdict {
  allowed: boolean;
  reason: LipGateReason;
  overlapMs: number;
  detail?: string;
}

const reject = (reason: LipGateReason, detail?: string, overlapMs = 0): LipGateVerdict => ({
  allowed: false,
  reason,
  overlapMs,
  ...(detail ? { detail } : {}),
});

export class LipActivityGate {
  private readonly o: Required<Omit<LipGateOptions, "now">>;
  private readonly now: () => number;

  constructor(
    private readonly provider: LipActivityProvider,
    options: LipGateOptions = {},
  ) {
    this.o = {
      minOverlapMs: options.minOverlapMs ?? 150,
      toleranceMs: options.toleranceMs ?? 400,
      maxAgeMs: options.maxAgeMs ?? 5_000,
      maxFeedStalenessMs: options.maxFeedStalenessMs ?? 2_000,
      timeoutMs: options.timeoutMs ?? 750,
    };
    this.now = options.now ?? (() => Date.now());
  }

  async check(speechStartMs: number | undefined, speechEndMs: number | undefined): Promise<LipGateVerdict> {
    try {
      return await this.checkInner(speechStartMs, speechEndMs);
    } catch (e) {
      return reject("provider-error", e instanceof Error ? e.message : String(e));
    }
  }

  private async checkInner(start: number | undefined, end: number | undefined): Promise<LipGateVerdict> {
    if (
      typeof start !== "number" || typeof end !== "number" ||
      !Number.isFinite(start) || !Number.isFinite(end) || end < start
    ) {
      return reject("invalid-window");
    }
    const now = this.now();
    const tol = this.o.toleranceMs;
    const from = start - tol;
    const to = end + tol;

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let snap: LipActivitySnapshot | "timeout";
    try {
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve("timeout");
        }, this.o.timeoutMs);
      });
      snap = await Promise.race([
        Promise.resolve(this.provider.getActivity(from, to, abort.signal)),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (snap === "timeout") return reject("provider-timeout");
    if (!snap || !Array.isArray(snap.spans)) return reject("provider-error", "malformed snapshot");

    if (typeof snap.lastObservedAtMs !== "number" || !Number.isFinite(snap.lastObservedAtMs)) {
      return reject("no-feed");
    }
    if (now - snap.lastObservedAtMs > this.o.maxFeedStalenessMs) {
      return reject("stale-feed", `last observed ${now - snap.lastObservedAtMs}ms ago`);
    }

    const spans = snap.spans.filter(
      (s) => s && Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs >= s.startMs,
    );
    if (!spans.length) return reject("no-activity");

    // Union overlap of lip spans with the padded speech window.
    const clipped = spans
      .map((s) => [Math.max(s.startMs, from), Math.min(s.endMs, to)] as const)
      .filter(([a, b]) => b > a)
      .sort((x, y) => x[0] - y[0]);
    let overlap = 0;
    let curStart = NaN;
    let curEnd = NaN;
    for (const [a, b] of clipped) {
      if (Number.isNaN(curStart)) { curStart = a; curEnd = b; }
      else if (a <= curEnd) curEnd = Math.max(curEnd, b);
      else { overlap += curEnd - curStart; curStart = a; curEnd = b; }
    }
    if (!Number.isNaN(curStart)) overlap += curEnd - curStart;
    if (overlap <= 0) return reject("no-activity");

    // Needed overlap can't exceed the speech itself (very short utterances).
    const needed = Math.min(this.o.minOverlapMs, Math.max(1, end - start));
    if (overlap < needed) return reject("insufficient-overlap", `${overlap}ms < ${needed}ms`, overlap);

    const latestOverlapEnd = Math.max(...clipped.map(([, b]) => b));
    if (now - latestOverlapEnd > this.o.maxAgeMs) return reject("stale-activity", undefined, overlap);

    return { allowed: true, reason: "ok", overlapMs: overlap };
  }
}

/** In-memory provider: the lip HTTP client pushes observations here. */
export class LipActivityBuffer implements LipActivityProvider {
  private spans: LipSpan[] = [];
  private lastObservedAtMs: number | undefined;

  constructor(private readonly retainMs = 60_000, private readonly now: () => number = () => Date.now()) {}

  /** Record one observation at `atMs`; consecutive active samples within `joinGapMs` merge into one span. */
  push(active: boolean, atMs: number = this.now(), joinGapMs = 250): void {
    if (!Number.isFinite(atMs)) return;
    this.lastObservedAtMs = Math.max(this.lastObservedAtMs ?? atMs, atMs);
    if (active) {
      const last = this.spans[this.spans.length - 1];
      if (last && atMs - last.endMs <= joinGapMs && atMs >= last.startMs) last.endMs = Math.max(last.endMs, atMs);
      else this.spans.push({ startMs: atMs, endMs: atMs });
    }
    const cutoff = this.now() - this.retainMs;
    while (this.spans.length && this.spans[0].endMs < cutoff) this.spans.shift();
  }

  /** Record an explicit span from a service that reports intervals. */
  pushSpan(span: LipSpan, observedAtMs: number = this.now()): void {
    if (!Number.isFinite(span.startMs) || !Number.isFinite(span.endMs) || span.endMs < span.startMs) return;
    this.spans.push({ ...span });
    this.lastObservedAtMs = Math.max(this.lastObservedAtMs ?? observedAtMs, observedAtMs);
  }

  /** Heartbeat: feed alive with no lip movement. */
  heartbeat(atMs: number = this.now()): void {
    this.push(false, atMs);
  }

  getActivity(fromMs: number, toMs: number): LipActivitySnapshot {
    return {
      spans: this.spans.filter((s) => s.endMs >= fromMs && s.startMs <= toMs).map((s) => ({ ...s })),
      ...(this.lastObservedAtMs !== undefined ? { lastObservedAtMs: this.lastObservedAtMs } : {}),
    };
  }
}

export interface LipGatedRejection {
  event: TranscriptEvent;
  verdict: LipGateVerdict;
}

export interface LipGatedSourceOptions {
  /** Called whenever an event is withheld (log it; never throws into the stream). */
  onReject?: (rejection: LipGatedRejection) => void;
  /** Pass transcript.partial through un-gated. Default false (fail closed). */
  passPartials?: boolean;
}

/**
 * Wraps a TranscriptSource so speech-bearing events (speech.started,
 * transcript.*, wake.activated, command.*) are only emitted when lip activity
 * overlaps the utterance. `wake.deactivated` always passes (safe direction).
 * Wake-word state in the inner source is unaffected.
 */
export class LipGatedTranscriptSource implements TranscriptSource {
  /** Finals taken from the inner source that are still awaiting this wrapper's lip verdict / hand-off. */
  private finalsInGate = 0;

  constructor(
    private readonly inner: TranscriptSource,
    private readonly gate: LipActivityGate,
    private readonly options: LipGatedSourceOptions = {},
  ) {
    const i = inner;
    if (i.renewActiveWindow) this.renewActiveWindow = () => i.renewActiveWindow!();
    if (i.deactivate) this.deactivate = () => i.deactivate!();
    if (i.setGateMode) this.setGateMode = (m) => i.setGateMode!(m);
    if (i.setCommandSilenceMs) this.setCommandSilenceMs = (ms) => i.setCommandSilenceMs!(ms);
    if (i.setManualSilenceProvider) this.setManualSilenceProvider = (p) => i.setManualSilenceProvider!(p);
    if (i.setPromptPhrases) this.setPromptPhrases = (p) => i.setPromptPhrases!(p);
    if (i.setRecognitionContext) this.setRecognitionContext = (p) => i.setRecognitionContext!(p);
    if (i.close) this.close = () => i.close!();
    // Speech-in-progress signal: the inner source's state PLUS finals this
    // wrapper has pulled but not yet verdicted/yielded (they have already left
    // the inner source's own pending window).
    if (i.isInputPending) this.isInputPending = () => this.finalsInGate > 0 || !!i.isInputPending!();
  }

  renewActiveWindow?(): void;
  deactivate?(): void;
  setGateMode?(mode: "command" | "agent"): void;
  setCommandSilenceMs?(ms: number): void;
  setManualSilenceProvider?(provider: (() => number | undefined) | undefined): void;
  setPromptPhrases?(phrases: string[]): void;
  setRecognitionContext?(provider: (() => RecognitionContext | undefined) | undefined): void;
  close?(): Promise<void>;
  isInputPending?(): boolean;

  async *events(signal: AbortSignal): AsyncIterable<TranscriptEvent> {
    const verdicts = new Map<string, LipGateVerdict>();
    let held = 0;
    try {
    for await (const event of this.inner.events(signal)) {
      if (event.type === "transcript.final") {
        held++;
        this.finalsInGate++;
      }
      const release = () => {
        if (event.type === "transcript.final" && held > 0) {
          held--;
          this.finalsInGate--;
        }
      };
      if (event.type === "wake.deactivated" || event.type === "mode.changed") {
        yield event;
        continue;
      }
      if (event.type === "transcript.partial" && this.options.passPartials) {
        yield event;
        continue;
      }
      let verdict: LipGateVerdict;
      try {
        verdict = await this.verdictFor(event, verdicts);
      } catch (e) {
        verdict = reject("provider-error", e instanceof Error ? e.message : String(e));
      }
      if (verdict.allowed) {
        release(); // handed to the consumer at the yield below
        yield event;
        if (event.type === "transcript.final") verdicts.delete(event.utteranceId);
      } else {
        release();
        try {
          this.options.onReject?.({ event, verdict });
        } catch {
          /* logging must not break the stream */
        }
        if (event.type === "transcript.final") verdicts.delete(event.utteranceId);
      }
    }
    } finally {
      // Abort / early exit / inner failure must not leave the signal stuck on.
      this.finalsInGate -= held;
      held = 0;
    }
  }

  private async verdictFor(event: TranscriptEvent, _cache: Map<string, LipGateVerdict>): Promise<LipGateVerdict> {
    if (event.type === "transcript.final") {
      const start = event.timing?.spokenAt ?? event.spokenAt;
      const end = event.timing?.speechEndAt ?? event.timestamp;
      return this.gate.check(start, end);
    }
    if (event.type === "speech.started") {
      // Onset only: speech has just begun, require lips active around onset.
      return this.gate.check(event.timestamp, event.timestamp);
    }
    // partial / wake.activated / command.*: timing unknown or detached -> check a trailing window ending at event time.
    // Fail closed if the event has no usable time.
    return this.gate.check(event.timestamp - 1_500, event.timestamp);
  }
}
