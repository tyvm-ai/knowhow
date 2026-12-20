/**
 * Dynamic shorter VAD endpointing during manual command bias only
 * (never dictation / agent mode), and explicit CLI flags are respected.
 */
import {
  ContinuousAudioBackend,
  ContinuousTranscriptSource,
  PcmFrame,
  UtteranceRecognizer,
} from "../src/audio";
import { LipGatedTranscriptSource } from "../src/audio/lipGate";
import { COPILOT_CAPTURE, COPILOT_COMMAND_SILENCE_MS, DEFAULT_MANUAL_COMMAND_SILENCE_MS, resolveManualCommandSilenceMs } from "../src/command";
import { VoiceSession } from "../src/VoiceSession";
import type { TranscriptEvent, TranscriptSource } from "../src/types";
import { createTestServices } from "./helpers/services";

const SAMPLE_RATE = 1_000;
const FRAME_MS = 20;
const SPEECH = 12_000;

function pcm(value: number): Buffer {
  const out = Buffer.alloc((SAMPLE_RATE * FRAME_MS * 2) / 1_000);
  for (let o = 0; o < out.length; o += 2) out.writeInt16LE(value, o);
  return out;
}

class Frames implements ContinuousAudioBackend {
  constructor(private readonly items: Array<{ value: number; at: number }>) {}
  async *frames(): AsyncIterable<PcmFrame> {
    for (const i of this.items) yield { pcm: pcm(i.value), timestamp: i.at };
  }
}

class Recognizer implements UtteranceRecognizer {
  async recognize(): Promise<string> { return "left"; }
}

function opts() {
  return { sampleRate: SAMPLE_RATE, channels: 1, speechThreshold: 0.05, minSpeechMs: FRAME_MS, silenceMs: 1_000, preRollMs: 0 };
}

/** One voiced frame then `silent` silent frames. */
function utterance(silent: number) {
  const frames = [{ value: SPEECH, at: 1_000 }];
  for (let i = 1; i <= silent; i++) frames.push({ value: 0, at: 1_000 + i * FRAME_MS });
  return frames;
}

async function finals(source: ContinuousTranscriptSource): Promise<TranscriptEvent[]> {
  const events: TranscriptEvent[] = [];
  for await (const e of source.events(new AbortController().signal)) events.push(e);
  return events.filter((e) => e.type === "transcript.final");
}

describe("ContinuousTranscriptSource manual silence provider", () => {
  test("copilot keeps a paused request and its quiet ending together past 2.4 seconds", async () => {
    // 1.8s prefix, 600ms pause, 400ms speech, 400ms quiet syllables, silence.
    const frames = Array.from({ length: 200 }, (_, i) => ({
      at: i * FRAME_MS,
      value: i < 90 || (i >= 120 && i < 140) ? SPEECH : i >= 140 && i < 160 ? 900 : 0,
    }));
    const source = new ContinuousTranscriptSource(new Frames(frames), new Recognizer(), {
      ...opts(), ...COPILOT_CAPTURE,
    });
    source.setGateMode("command");
    source.setCommandSilenceMs(COPILOT_COMMAND_SILENCE_MS);
    const out = await finals(source);
    expect(out).toMatchObject([{ timing: { audioMs: 3400, silenceMs: 1000 } }]);
  });

  test("shortens command-mode endpointing below commandSilenceMs when the provider returns a value", async () => {
    const source = new ContinuousTranscriptSource(new Frames(utterance(2)), new Recognizer(), opts());
    source.setGateMode("command");
    source.setCommandSilenceMs(300);
    source.setManualSilenceProvider(() => 40);
    expect(source.effectiveSilenceMs()).toBe(40);
    const out = (await finals(source)) as any[];
    expect(out).toHaveLength(1);
    expect(out[0].timing.silenceMs).toBe(40);
  });

  test("without the provider value, 2 silent frames do not endpoint at commandSilenceMs (flush happens at stream end)", async () => {
    const source = new ContinuousTranscriptSource(new Frames(utterance(2)), new Recognizer(), opts());
    source.setGateMode("command");
    source.setCommandSilenceMs(300);
    source.setManualSilenceProvider(() => undefined);
    expect(source.effectiveSilenceMs()).toBe(300);
    const out = (await finals(source)) as any[];
    // Stream end still flushes; the endpoint used is the regular command threshold.
    for (const f of out) expect(f.timing.silenceMs).toBe(300);
  });

  test("never lengthens the command threshold and ignores invalid values", () => {
    const source = new ContinuousTranscriptSource(new Frames([]), new Recognizer(), opts());
    source.setGateMode("command");
    source.setCommandSilenceMs(100);
    source.setManualSilenceProvider(() => 500);
    expect(source.effectiveSilenceMs()).toBe(100);
    source.setManualSilenceProvider(() => Number.NaN);
    expect(source.effectiveSilenceMs()).toBe(100);
    source.setManualSilenceProvider(() => -5);
    expect(source.effectiveSilenceMs()).toBe(100);
    source.setManualSilenceProvider(() => { throw new Error("boom"); });
    expect(source.effectiveSilenceMs()).toBe(100);
  });

  test("is ignored in agent mode", () => {
    const source = new ContinuousTranscriptSource(new Frames([]), new Recognizer(), opts());
    source.setGateMode("agent");
    source.setCommandSilenceMs(300);
    source.setManualSilenceProvider(() => 40);
    expect(source.effectiveSilenceMs()).toBe(1_000);
  });

  test("responds to bias changes mid-stream (re-evaluated per frame)", async () => {
    let bias = false;
    const items = [
      { value: SPEECH, at: 1_000 },
      { value: 0, at: 1_020 },
      { value: 0, at: 1_040 },
      { value: 0, at: 1_060 },
    ];
    const backend: ContinuousAudioBackend = {
      async *frames() {
        for (const i of items) {
          if (i.at === 1_040) bias = true; // manual bias begins while the utterance is open
          yield { pcm: pcm(i.value), timestamp: i.at };
        }
      },
    };
    const source = new ContinuousTranscriptSource(backend, new Recognizer(), opts());
    source.setGateMode("command");
    source.setCommandSilenceMs(300);
    source.setManualSilenceProvider(() => (bias ? 40 : undefined));
    const out = (await finals(source)) as any[];
    expect(out).toHaveLength(1);
    expect(out[0].timing.silenceMs).toBe(40);
  });

  test("LipGatedTranscriptSource forwards the provider to the inner source", () => {
    const inner = new ContinuousTranscriptSource(new Frames([]), new Recognizer(), opts());
    inner.setGateMode("command");
    inner.setCommandSilenceMs(300);
    const gated = new LipGatedTranscriptSource(inner, { check: async () => ({ ok: true }) } as any);
    expect(typeof gated.setManualSilenceProvider).toBe("function");
    gated.setManualSilenceProvider!(() => 50);
    expect(inner.effectiveSilenceMs()).toBe(50);
  });
});

describe("resolveManualCommandSilenceMs (explicit flags)", () => {
  test("defaults on when neither flag is given", () => {
    expect(resolveManualCommandSilenceMs(undefined, undefined)).toBe(DEFAULT_MANUAL_COMMAND_SILENCE_MS);
  });
  test("an explicit --command-silence-ms alone disables the dynamic shortening", () => {
    expect(resolveManualCommandSilenceMs("350", undefined)).toBeUndefined();
  });
  test("an explicit --manual-command-silence-ms wins; 0 disables", () => {
    expect(resolveManualCommandSilenceMs("350", "120")).toBe(120);
    expect(resolveManualCommandSilenceMs(undefined, "90")).toBe(90);
    expect(resolveManualCommandSilenceMs(undefined, "0")).toBeUndefined();
  });
  test("rejects negative values", () => {
    expect(() => resolveManualCommandSilenceMs(undefined, "-1")).toThrow(/--manual-command-silence-ms/);
  });
});

describe("VoiceSession.manualEndpointSilenceMs", () => {
  function commandEvent(text: string, id: string): TranscriptEvent {
    return { type: "transcript.final", utteranceId: id, text, timestamp: Date.now(), activation: "push-to-talk" };
  }

  async function harness(manualCommandSilenceMs: number | undefined) {
    let provider: (() => number | undefined) | undefined;
    const pushed: TranscriptEvent[] = [];
    const waiters: Array<() => void> = [];
    const source: TranscriptSource = {
      setManualSilenceProvider: (p) => { provider = p; },
      async *events(signal: AbortSignal) {
        let i = 0;
        while (!signal.aborted) {
          if (i < pushed.length) { yield pushed[i++]; continue; }
          await new Promise<void>((r) => waiters.push(r));
        }
      },
    };
    const push = async (e: TranscriptEvent) => {
      pushed.push(e);
      waiters.splice(0).forEach((w) => w());
      for (let n = 0; n < 20; n++) await new Promise<void>((r) => setImmediate(r));
    };
    const services = createTestServices();
    const controller = new AbortController();
    const session = new VoiceSession({ start: jest.fn() } as any, source, undefined, {
      services,
      agent: "Developer",
      manualCommandSilenceMs,
    });
    const running = session.run(controller.signal);
    for (let n = 0; n < 10; n++) await new Promise<void>((r) => setImmediate(r));
    const done = async () => {
      controller.abort();
      waiters.splice(0).forEach((w) => w());
      await session.stop();
      await running.catch(() => undefined);
    };
    return { session, services, push, getProvider: () => provider, done };
  }

  test("registers a provider; undefined until manual command bias begins", async () => {
    const h = await harness(200);
    try {
      expect(h.getProvider()).toBeDefined();
      expect(h.session.manualEndpointSilenceMs).toBeUndefined();
      expect(h.getProvider()!()).toBeUndefined();
      await h.push(commandEvent("follow my instructions", "u1"));
      expect(h.session.manualEndpointSilenceMs).toBe(200);
      expect(h.getProvider()!()).toBe(200);
    } finally {
      await h.done();
    }
  });

  test("dictation suppresses the shorter endpoint", async () => {
    const h = await harness(200);
    try {
      await h.push(commandEvent("follow my instructions", "u1"));
      expect(h.session.manualEndpointSilenceMs).toBe(200);
      h.services.typing.dictation = true;
      expect(h.session.manualEndpointSilenceMs).toBeUndefined();
      h.services.typing.dictation = false;
      expect(h.session.manualEndpointSilenceMs).toBe(200);
    } finally {
      await h.done();
    }
  });

  test("agent mode ends the shorter endpoint", async () => {
    const h = await harness(200);
    try {
      await h.push(commandEvent("follow my instructions", "u1"));
      expect(h.session.manualEndpointSilenceMs).toBe(200);
      await h.push(commandEvent("agent mode", "u2"));
      expect(h.session.manualEndpointSilenceMs).toBeUndefined();
    } finally {
      await h.done();
    }
  });

  test("disabled when the option is unset or 0 (explicit flags respected)", async () => {
    for (const ms of [undefined, 0]) {
      const h = await harness(ms);
      try {
        await h.push(commandEvent("follow my instructions", "u1"));
        expect(h.session.manualEndpointSilenceMs).toBeUndefined();
      } finally {
        await h.done();
      }
    }
  });
});
