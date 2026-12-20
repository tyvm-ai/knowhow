import {
  ContinuousTranscriptSource,
  GainAudioBackend,
  LipActivityBuffer,
  LipActivityGate,
  LipActivityProvider,
  LipGatedTranscriptSource,
  PcmFrame,
  applyGainPcm,
  calibrateSpeechThreshold,
  pcmRms,
  quietWhisperVadOptions,
} from "../src/audio";
import type { TranscriptEvent, TranscriptSource } from "../src/types";

function pcm(value: number, samples = 20): Buffer {
  const b = Buffer.alloc(samples * 2);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(value, i);
  return b;
}

describe("quiet mic gain", () => {
  it("scales and clips", () => {
    expect(applyGainPcm(pcm(100), 6).readInt16LE(0)).toBe(600);
    expect(applyGainPcm(pcm(30000), 6).readInt16LE(0)).toBe(32767);
    expect(applyGainPcm(pcm(-30000), 6).readInt16LE(0)).toBe(-32768);
    expect(() => applyGainPcm(pcm(1), NaN)).toThrow();
  });

  it("amplifies low-amplitude frames so VAD threshold is reachable", async () => {
    const inner = {
      async *frames(): AsyncIterable<PcmFrame> {
        yield { pcm: pcm(80), timestamp: 0 };
      },
    };
    const backend = new GainAudioBackend(inner, { gain: 8 });
    const out: PcmFrame[] = [];
    for await (const f of backend.frames(new AbortController().signal)) out.push(f);
    const opts = quietWhisperVadOptions();
    expect(pcmRms(pcm(80))).toBeLessThan(opts.speechThreshold!);
    expect(pcmRms(out[0].pcm)).toBeGreaterThanOrEqual(opts.speechThreshold!);
  });

  it("auto gain is bounded by maxGain", async () => {
    const inner = {
      async *frames(): AsyncIterable<PcmFrame> {
        yield { pcm: pcm(1), timestamp: 0 };
        yield { pcm: pcm(1), timestamp: 20 };
      },
    };
    const b = new GainAudioBackend(inner, { autoGain: true, maxGain: 10 });
    for await (const _ of b.frames(new AbortController().signal)) void _;
    expect(b.gain).toBe(10);
  });

  it("vad options are overridable and threshold calibrates within bounds", () => {
    expect(quietWhisperVadOptions({ silenceMs: 500 }).silenceMs).toBe(500);
    expect(calibrateSpeechThreshold([])).toBe(0.008);
    expect(calibrateSpeechThreshold([0.5, 0.5])).toBe(0.08);
    expect(calibrateSpeechThreshold(Array(10).fill(0.01))).toBeCloseTo(0.02);
  });
});

describe("lip activity gate", () => {
  const NOW = 100_000;
  const mk = (provider: LipActivityProvider, o = {}) =>
    new LipActivityGate(provider, { now: () => NOW, timeoutMs: 50, ...o });
  const snap = (spans: Array<[number, number]>, observed: number | undefined = NOW) => ({
    spans: spans.map(([startMs, endMs]) => ({ startMs, endMs })),
    lastObservedAtMs: observed,
  });

  it("allows overlapping recent activity", async () => {
    const v = await mk({ getActivity: () => snap([[99_000, 99_800]]) }).check(99_100, 99_700);
    expect(v).toMatchObject({ allowed: true, reason: "ok" });
  });

  it("fails closed on provider error, timeout, malformed, no feed", async () => {
    expect((await mk({ getActivity: () => { throw new Error("down"); } }).check(1, 2)).reason).toBe("provider-error");
    expect((await mk({ getActivity: () => Promise.reject(new Error("503")) }).check(99_000, 99_500)).allowed).toBe(false);
    expect(
      (await mk({ getActivity: () => new Promise(() => undefined) }).check(99_000, 99_500)).reason,
    ).toBe("provider-timeout");
    expect((await mk({ getActivity: () => ({} as any) }).check(99_000, 99_500)).allowed).toBe(false);
    expect((await mk({ getActivity: () => ({ spans: [{ startMs: 99_000, endMs: 99_500 }] } as any) }).check(99_000, 99_500)).reason).toBe("no-feed");
  });

  it("rejects stale feed, no activity, no overlap, short overlap, stale activity, bad window", async () => {
    expect((await mk({ getActivity: () => snap([[99_000, 99_500]], NOW - 5_000) }).check(99_000, 99_500)).reason).toBe("stale-feed");
    expect((await mk({ getActivity: () => snap([]) }).check(99_000, 99_500)).reason).toBe("no-activity");
    expect((await mk({ getActivity: () => snap([[90_000, 91_000]]) }).check(99_000, 99_500)).reason).toBe("no-activity");
    expect((await mk({ getActivity: () => snap([[99_000, 99_010]]) }).check(99_000, 99_500)).reason).toBe("insufficient-overlap");
    expect((await mk({ getActivity: () => snap([[90_000, 91_000]]) }, { maxAgeMs: 1_000 }).check(90_100, 90_900)).reason).toBe("stale-activity");
    expect((await mk({ getActivity: () => snap([[1, 2]]) }).check(undefined, 5)).reason).toBe("invalid-window");
    expect((await mk({ getActivity: () => snap([[1, 2]]) }).check(10, 5)).reason).toBe("invalid-window");
  });

  it("buffer provider merges samples and reports heartbeat", async () => {
    let t = NOW;
    const buf = new LipActivityBuffer(60_000, () => t);
    expect(buf.getActivity(0, NOW).lastObservedAtMs).toBeUndefined();
    for (let at = 99_000; at <= 99_600; at += 100) buf.push(true, at);
    buf.heartbeat(99_900);
    expect(buf.getActivity(0, NOW).spans).toEqual([{ startMs: 99_000, endMs: 99_600 }]);
    t = NOW;
    const gate = new LipActivityGate(buf, { now: () => 100_000 });
    expect((await gate.check(99_100, 99_500)).allowed).toBe(true);
  });
});

describe("LipGatedTranscriptSource", () => {
  const final = (id: string, spokenAt: number, end: number): TranscriptEvent => ({
    type: "transcript.final", utteranceId: id, text: "open the door", timestamp: end + 500,
    activation: "programmatic", spokenAt,
    timing: { spokenAt, speechEndAt: end } as any,
  });
  const source = (events: TranscriptEvent[]): TranscriptSource => ({
    async *events() { for (const e of events) yield e; },
    close: async () => undefined,
  });
  const collect = async (s: TranscriptSource) => {
    const out: TranscriptEvent[] = [];
    for await (const e of s.events(new AbortController().signal)) out.push(e);
    return out;
  };

  it("passes only lip-corroborated transcripts and reports rejections", async () => {
    const buf = new LipActivityBuffer(60_000, () => 100_000);
    for (let at = 99_000; at <= 99_600; at += 100) buf.push(true, at);
    buf.heartbeat(99_900);
    const gate = new LipActivityGate(buf, { now: () => 100_000 });
    const rejected: string[] = [];
    const gated = new LipGatedTranscriptSource(
      source([
        { type: "transcript.partial", utteranceId: "a", text: "x", timestamp: 99_700 },
        final("a", 99_100, 99_500),
        final("b", 80_000, 80_500),
        { type: "wake.deactivated", utteranceId: "c", timestamp: 1, reason: "voice-command" },
      ]),
      gate,
      { onReject: (r) => rejected.push(`${r.event.type}:${r.verdict.reason}`) },
    );
    const out = await collect(gated);
    expect(out.map((e) => e.type)).toEqual(["transcript.partial", "transcript.final", "wake.deactivated"]);
    expect(out[1]).toMatchObject({ utteranceId: "a" });
    expect(rejected).toEqual(["transcript.final:no-activity"]);
    expect(typeof gated.close).toBe("function");
    expect(gated.setGateMode).toBeUndefined();
  });

  it("drops everything when the provider is down", async () => {
    const gate = new LipActivityGate({ getActivity: () => { throw new Error("x"); } }, { now: () => 100_000 });
    const out = await collect(new LipGatedTranscriptSource(source([final("a", 99_100, 99_500)]), gate));
    expect(out).toEqual([]);
  });
});

describe("ContinuousTranscriptSource lipGate option (before STT)", () => {
  const frames = (at0: number) => ({
    async *frames(): AsyncIterable<PcmFrame> {
      yield { pcm: Buffer.alloc(40, 0).fill(Buffer.from([0xe0, 0x2e]), 0), timestamp: at0 };
      yield { pcm: Buffer.alloc(40), timestamp: at0 + 20 };
    },
  });
  const opts = (lipGate: LipActivityGate) => ({
    sampleRate: 1000, channels: 1, speechThreshold: 0.05, minSpeechMs: 20, silenceMs: 20, preRollMs: 0, lipGate,
  });
  const run = async (provider: LipActivityProvider) => {
    const calls: number[] = [];
    const recognizer = { recognize: async () => { calls.push(1); return "open the door"; } };
    const gate = new LipActivityGate(provider, { now: () => 1_000, timeoutMs: 50 });
    const src = new ContinuousTranscriptSource(frames(0) as any, recognizer, opts(gate));
    const events: TranscriptEvent[] = [];
    for await (const e of src.events(new AbortController().signal)) events.push(e);
    return { events, calls };
  };

  it("sends speech to STT when lips overlap", async () => {
    const { events, calls } = await run({
      getActivity: () => ({ spans: [{ startMs: 0, endMs: 40 }], lastObservedAtMs: 1_000 }),
    });
    expect(calls).toHaveLength(1);
    expect(events.map((e) => e.type)).toContain("transcript.final");
  });

  it("drops before STT with no overlap or provider failure", async () => {
    for (const provider of [
      { getActivity: () => ({ spans: [], lastObservedAtMs: 1_000 }) },
      { getActivity: () => { throw new Error("down"); } },
    ] as LipActivityProvider[]) {
      const { events, calls } = await run(provider);
      expect(calls).toHaveLength(0);
      expect(events).toEqual([]);
    }
  });
});
