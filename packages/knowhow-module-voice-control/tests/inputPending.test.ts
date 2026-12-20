import {
  ContinuousClock,
  ContinuousTranscriptSource,
  LipActivityGate,
  LipGatedTranscriptSource,
  PcmFrame,
} from "../src/audio";
import type { TranscriptEvent, TranscriptSource } from "../src/types";

const RATE = 1_000;
const FRAME_MS = 20;

function pcm(value: number): Buffer {
  const b = Buffer.alloc((RATE * FRAME_MS * 2) / 1_000);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(value, i);
  return b;
}

/** Audio backend the test feeds one frame at a time. */
class Feed {
  private queue: Array<PcmFrame | null> = [];
  private waiter?: () => void;
  closed = false;
  at = 0;

  push(value: number): void {
    this.queue.push({ pcm: pcm(value), timestamp: this.at });
    this.at += FRAME_MS;
    this.waiter?.();
  }
  end(): void {
    this.queue.push(null);
    this.waiter?.();
  }
  async *frames(signal: AbortSignal): AsyncIterable<PcmFrame> {
    const onAbort = () => this.waiter?.();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal.aborted) {
        if (!this.queue.length) await new Promise<void>((r) => (this.waiter = r));
        const next = this.queue.shift();
        if (next === null) return;
        if (next) yield next;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    this.waiter?.();
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 5));
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const opts = (extra: Record<string, unknown> = {}) => ({
  sampleRate: RATE,
  channels: 1,
  speechThreshold: 0.05,
  minSpeechMs: FRAME_MS,
  silenceMs: FRAME_MS,
  preRollMs: 0,
  noiseFloorIntervalMs: 0,
  ...extra,
});

/** Pulls events in the background so tests control exactly when the consumer receives each one. */
function consume(source: TranscriptSource, signal = new AbortController().signal) {
  const events: TranscriptEvent[] = [];
  const it = source.events(signal)[Symbol.asyncIterator]();
  let done = false;
  const finished = (async () => {
    try {
      for (;;) {
        const r = await it.next();
        if (r.done) break;
        events.push(r.value);
      }
    } catch {
      /* aborted */
    } finally {
      done = true;
    }
  })();
  return { events, finished, isDone: () => done };
}

describe("ContinuousTranscriptSource.isInputPending", () => {
  test("is false before and after streaming with no speech", async () => {
    const feed = new Feed();
    const source = new ContinuousTranscriptSource(feed, { recognize: async () => "x" }, opts());
    expect(source.isInputPending()).toBe(false);
    const run = consume(source);
    feed.push(0);
    await tick();
    expect(source.isInputPending()).toBe(false);
    feed.end();
    await run.finished;
    expect(source.isInputPending()).toBe(false);
  });

  test("covers VAD onset, pending STT, and clears only once the final is delivered", async () => {
    const feed = new Feed();
    const stt = deferred<string>();
    const recognizer = { recognize: () => stt.promise };
    const source = new ContinuousTranscriptSource(feed, recognizer, opts({ silenceMs: 60 }));
    const run = consume(source);

    feed.push(12_000);
    await until(() => source.isInputPending(), "VAD onset");
    feed.push(12_000);
    await tick();
    expect(source.isInputPending()).toBe(true); // mid-utterance

    feed.push(0);
    feed.push(0);
    feed.push(0); // endpoint -> finalize -> STT pending
    await until(() => source.isInputPending() && !run.events.some((e) => e.type !== "speech.started"), "pending");
    await tick();
    expect(source.isInputPending()).toBe(true);

    stt.resolve("open the door now");
    await until(() => run.events.some((e) => e.type === "transcript.final"), "final");
    await until(() => !source.isInputPending(), "cleared after delivery");

    feed.end();
    await run.finished;
    expect(source.isInputPending()).toBe(false);
  });

  test("stays pending while a final sits undelivered in the queue, clears when pulled", async () => {
    const feed = new Feed();
    const source = new ContinuousTranscriptSource(feed, { recognize: async () => "go to sleep now" }, opts());
    const it = source.events(new AbortController().signal)[Symbol.asyncIterator]();
    const first = it.next(); // starts the producer
    feed.push(12_000);
    feed.push(0);
    const r = await first; // speech.started
    expect(r.value?.type).toBe("speech.started");
    // Let STT finish and queue partial+final without pulling them.
    await until(() => (source as any).pendingState.inFlight === 0, "stt done");
    expect(source.isInputPending()).toBe(true); // final queued, not yet delivered
    expect((await it.next()).value.type).toBe("transcript.partial");
    expect(source.isInputPending()).toBe(true);
    expect((await it.next()).value.type).toBe("transcript.final");
    expect(source.isInputPending()).toBe(false);
    feed.end();
    await it.return?.();
  });

  test("deferred speech.started (lip gate): pending from VAD onset, before any event exists", async () => {
    const feed = new Feed();
    const provider = { getActivity: () => ({ spans: [{ startMs: 0, endMs: 1_000 }], lastObservedAtMs: 100 }) };
    const gate = new LipActivityGate(provider, { now: () => 100, timeoutMs: 50 });
    const source = new ContinuousTranscriptSource(feed, { recognize: async () => "open the door" }, opts({ lipGate: gate, silenceMs: 100 }));
    const run = consume(source);
    feed.push(12_000);
    await until(() => source.isInputPending(), "onset with deferred lip");
    expect(run.events).toEqual([]); // no speech.started was emitted
    feed.push(0);
    await tick();
    expect(source.isInputPending()).toBe(true);
    feed.end();
    await run.finished;
    expect(source.isInputPending()).toBe(false);
    expect(run.events.map((e) => e.type)).toContain("transcript.final");
  });

  test("lip-gate rejection (before STT) clears pending", async () => {
    const feed = new Feed();
    const lip = deferred<{ spans: never[]; lastObservedAtMs: number }>();
    const gate = new LipActivityGate({ getActivity: () => lip.promise }, { now: () => 100, timeoutMs: 1_000 });
    const calls: number[] = [];
    const source = new ContinuousTranscriptSource(
      feed,
      { recognize: async () => (calls.push(1), "open the door") },
      opts({ lipGate: gate }),
    );
    const run = consume(source);
    feed.push(12_000);
    feed.push(0);
    await tick();
    expect(source.isInputPending()).toBe(true); // lip check outstanding
    lip.resolve({ spans: [], lastObservedAtMs: 100 });
    await until(() => !source.isInputPending(), "cleared after rejection");
    expect(calls).toHaveLength(0);
    expect(run.events).toEqual([]);
    feed.end();
    await run.finished;
  });

  test.each([
    ["empty STT", "", "agent"],
    ["hallucination filtered", "you", "agent"],
    ["wake required but absent", "open the door", "wake"],
  ])("rejected utterance (%s) clears pending", async (_name, text, mode) => {
    const feed = new Feed();
    const stt = deferred<string>();
    const source = new ContinuousTranscriptSource(
      feed,
      { recognize: () => stt.promise },
      opts(mode === "wake" ? { wakePhrase: "hey knowhow" } : {}),
    );
    const run = consume(source);
    feed.push(12_000);
    feed.push(0);
    await until(() => source.isInputPending(), "pending");
    await tick();
    expect(source.isInputPending()).toBe(true);
    stt.resolve(text);
    await until(() => !source.isInputPending(), "cleared after reject");
    expect(run.events.filter((e) => e.type === "transcript.final")).toEqual([]);
    feed.end();
    await run.finished;
  });

  test("a recognizer failure ends the stream and clears pending", async () => {
    const feed = new Feed();
    const source = new ContinuousTranscriptSource(
      feed,
      { recognize: async () => { throw new Error("stt down"); } },
      opts(),
    );
    const run = consume(source);
    feed.push(12_000);
    feed.push(0);
    feed.end(); // the failure surfaces when the producer joins the recognition chain
    await run.finished;
    expect(source.isInputPending()).toBe(false);
  });

  test("chunk continuation: pending across an atLimit split until the follow-up chunk is delivered", async () => {
    const feed = new Feed();
    let now = 0;
    const clock: ContinuousClock = { now: () => now };
    const answers = [deferred<string>(), deferred<string>()];
    let n = 0;
    const source = new ContinuousTranscriptSource(
      feed,
      { recognize: () => answers[n++].promise },
      opts({ maxUtteranceMs: 60, silenceMs: 40, adaptiveThreshold: false }),
      clock,
    );
    source.setGateMode("command");
    const run = consume(source);

    for (let i = 0; i < 3; i++) feed.push(12_000); // hits maxUtteranceMs -> atLimit chunk 1
    await until(() => n === 1, "first chunk in STT");
    answers[0].resolve("can you tell me");
    await until(() => run.events.some((e) => e.type === "transcript.final"), "chunk 1 final");
    // Chunk 1 delivered, but the split may continue: still pending (no gap in the signal).
    expect(source.isInputPending()).toBe(true);

    feed.push(12_000); // continuation chunk begins (within silenceMs of split)
    feed.push(0);
    feed.push(0);
    await until(() => n === 2, "second chunk in STT");
    expect(source.isInputPending()).toBe(true);
    answers[1].resolve("about that window");
    await until(() => run.events.filter((e) => e.type === "transcript.final").length === 2, "chunk 2 final");
    const finals = run.events.filter((e) => e.type === "transcript.final") as any[];
    expect(finals[1].continuationOf).toBe(finals[0].utteranceId);
    await until(() => !source.isInputPending(), "cleared after final continuation");
    feed.end();
    await run.finished;
  });

  test("the continuation grace window expires when no follow-up chunk starts", async () => {
    const feed = new Feed();
    let now = 0;
    const clock: ContinuousClock = { now: () => now };
    const source = new ContinuousTranscriptSource(
      feed,
      { recognize: async () => "can you tell me" },
      opts({ maxUtteranceMs: 60, silenceMs: 40 }),
      clock,
    );
    source.setGateMode("command");
    const run = consume(source);
    for (let i = 0; i < 3; i++) feed.push(12_000);
    await until(() => run.events.some((e) => e.type === "transcript.final"), "final");
    expect(source.isInputPending()).toBe(true);
    now += 39;
    expect(source.isInputPending()).toBe(true);
    now += 2; // past silenceMs
    expect(source.isInputPending()).toBe(false);
    feed.end();
    await run.finished;
  });

  test("abort mid-utterance and mid-STT clears pending", async () => {
    for (const phase of ["vad", "stt"] as const) {
      const feed = new Feed();
      const stt = deferred<string>();
      const source = new ContinuousTranscriptSource(feed, { recognize: () => stt.promise }, opts({ silenceMs: 100 }));
      const abort = new AbortController();
      const run = consume(source, abort.signal);
      feed.push(12_000);
      if (phase === "stt") {
        feed.push(0);
        feed.push(0);
        feed.push(0);
        feed.push(0);
        feed.push(0);
      }
      await until(() => source.isInputPending(), `${phase} pending`);
      await tick();
      expect(source.isInputPending()).toBe(true);
      abort.abort();
      await run.finished;
      expect(source.isInputPending()).toBe(false);
      stt.resolve("late result");
      await tick();
      expect(source.isInputPending()).toBe(false);
    }
  });

  test("early consumer exit (iterator.return) clears pending", async () => {
    const feed = new Feed();
    const source = new ContinuousTranscriptSource(feed, { recognize: () => new Promise<string>(() => undefined) }, opts());
    const it = source.events(new AbortController().signal)[Symbol.asyncIterator]();
    const first = it.next();
    feed.push(12_000);
    feed.push(0);
    await first; // speech.started
    expect(source.isInputPending()).toBe(true);
    await it.return?.();
    expect(source.isInputPending()).toBe(false);
  });

  test("close() clears pending", async () => {
    const feed = new Feed();
    const source = new ContinuousTranscriptSource(feed, { recognize: () => new Promise<string>(() => undefined) }, opts());
    const run = consume(source);
    feed.push(12_000);
    await until(() => source.isInputPending(), "pending");
    await source.close();
    expect(source.isInputPending()).toBe(false);
    await run.finished;
    expect(source.isInputPending()).toBe(false);
  });

  test("a second events() run does not inherit stale pending state", async () => {
    const feed1 = new Feed();
    const source = new ContinuousTranscriptSource(feed1, { recognize: () => new Promise<string>(() => undefined) }, opts());
    const abort = new AbortController();
    const run = consume(source, abort.signal);
    feed1.push(12_000);
    await until(() => source.isInputPending(), "pending");
    abort.abort();
    await run.finished;
    expect(source.isInputPending()).toBe(false);
  });
});

describe("LipGatedTranscriptSource.isInputPending propagation", () => {
  test("is absent when the inner source does not expose it", () => {
    const inner: TranscriptSource = { async *events() { /* none */ } };
    const gate = new LipActivityGate({ getActivity: () => ({ spans: [] }) });
    expect(new LipGatedTranscriptSource(inner, gate).isInputPending).toBeUndefined();
  });

  test("delegates to the inner source", () => {
    let pending = false;
    const inner: TranscriptSource = { async *events() { /* none */ }, isInputPending: () => pending };
    const wrapped = new LipGatedTranscriptSource(inner, new LipActivityGate({ getActivity: () => ({ spans: [] }) }));
    expect(wrapped.isInputPending!()).toBe(false);
    pending = true;
    expect(wrapped.isInputPending!()).toBe(true);
  });

  test("stays pending while the wrapper holds a final awaiting its lip verdict, then clears (reject and allow)", async () => {
    for (const allow of [false, true]) {
      const lip = deferred<{ spans: Array<{ startMs: number; endMs: number }>; lastObservedAtMs: number }>();
      const gate = new LipActivityGate({ getActivity: () => lip.promise }, { now: () => 1_000, timeoutMs: 1_000 });
      const final: TranscriptEvent = {
        type: "transcript.final", utteranceId: "u1", text: "open the door", timestamp: 600,
        activation: "programmatic", spokenAt: 100, timing: { spokenAt: 100, speechEndAt: 500 } as any,
      };
      // Inner reports not-pending the instant it hands over the final (as the real source does).
      const inner: TranscriptSource = {
        async *events() { yield final; },
        isInputPending: () => false,
      };
      const wrapped = new LipGatedTranscriptSource(inner, gate);
      const it = wrapped.events(new AbortController().signal)[Symbol.asyncIterator]();
      const next = it.next();
      await tick();
      expect(wrapped.isInputPending!()).toBe(true);
      lip.resolve({ spans: allow ? [{ startMs: 0, endMs: 1_000 }] : [], lastObservedAtMs: 1_000 });
      const r = await next;
      if (allow) expect(r.value?.type).toBe("transcript.final");
      else expect(r.done).toBe(true);
      expect(wrapped.isInputPending!()).toBe(false);
      await it.return?.();
    }
  });

  test("aborting the wrapped stream while a final is held does not leak pending", async () => {
    const lip = deferred<never>();
    const gate = new LipActivityGate({ getActivity: () => lip.promise }, { now: () => 1_000, timeoutMs: 20 });
    const inner: TranscriptSource = {
      async *events() {
        yield { type: "transcript.final", utteranceId: "u", text: "x y", timestamp: 1, activation: "programmatic", spokenAt: 0 } as TranscriptEvent;
      },
      isInputPending: () => false,
    };
    const wrapped = new LipGatedTranscriptSource(inner, gate);
    const it = wrapped.events(new AbortController().signal)[Symbol.asyncIterator]();
    const next = it.next();
    await tick();
    expect(wrapped.isInputPending!()).toBe(true);
    await next; // timeout -> reject
    await it.return?.();
    expect(wrapped.isInputPending!()).toBe(false);
  });

  test("end-to-end: lip-gated wrapper around the real source", async () => {
    const feed = new Feed();
    const stt = deferred<string>();
    const gate = new LipActivityGate(
      { getActivity: () => ({ spans: [{ startMs: 0, endMs: 10_000 }], lastObservedAtMs: 100 }) },
      { now: () => 100, timeoutMs: 50 },
    );
    const inner = new ContinuousTranscriptSource(feed, { recognize: () => stt.promise }, opts());
    const wrapped = new LipGatedTranscriptSource(inner, gate);
    const run = consume(wrapped);
    feed.push(12_000);
    await until(() => wrapped.isInputPending!(), "onset");
    feed.push(0);
    await tick();
    expect(wrapped.isInputPending!()).toBe(true);
    stt.resolve("open the door");
    await until(() => run.events.some((e) => e.type === "transcript.final"), "final");
    await until(() => !wrapped.isInputPending!(), "cleared");
    feed.end();
    await run.finished;
  });
});
