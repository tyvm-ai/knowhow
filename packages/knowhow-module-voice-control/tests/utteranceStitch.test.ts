import { VoiceSession } from "../src/VoiceSession";
import { UtteranceStitcher, isIncompleteRequest } from "../src/utteranceStitch";
import type { TranscriptEvent, UtteranceTiming, VoiceSessionEvent } from "../src/types";
import { createTestHarness } from "./helpers/services";

const never = () => false;
const inp = (text: string, voicedMs?: number, wakeMatched?: boolean) =>
  ({ text, utteranceId: text, timestamp: 1, voicedMs, wakeMatched });

describe("isIncompleteRequest", () => {
  test.each(["hey knowhow can you open?", "Can you open.", "could you search for", "knowhow open the"])("%s is incomplete", t =>
    expect(isIncompleteRequest(t)).toBe(true));
  test.each(["can you take over?", "can you play?", "can you open 2048", "hello there", "open", "can you explain this"])(
    "%s is complete/unaddressed", t => expect(isIncompleteRequest(t)).toBe(false));
});

describe("UtteranceStitcher", () => {
  test("holds, ignores a weak '48.', then joins '2048'", () => {
    const s = new UtteranceStitcher();
    expect(s.decide(inp("hey knowhow can you open?", 800), never).kind).toBe("hold");
    expect(s.decide(inp("48.", 100), never)).toMatchObject({ kind: "ignore" });
    expect(s.held).toBeDefined();
    expect(s.decide(inp("2048", 400), never)).toMatchObject({ kind: "join", text: "hey knowhow can you open 2048" });
    expect(s.held).toBeUndefined();
  });
  test("cancellation works even with low confidence", () => {
    const s = new UtteranceStitcher();
    s.decide(inp("can you open?", 800, true), never);
    expect(s.decide(inp("never mind", 50), never).kind).toBe("cancel");
    expect(s.held).toBeUndefined();
  });
  test("a new addressed request or matched command supersedes", () => {
    const s = new UtteranceStitcher();
    s.decide(inp("can you open?", 800), never);
    expect(s.decide(inp("hey knowhow can you explain this", 800), never).kind).toBe("supersede");
    s.decide(inp("can you open?", 800), never);
    expect(s.decide(inp("zoom in", 800), t => t === "zoom in").kind).toBe("supersede");
  });
  test("weak incomplete utterance is never held", () => {
    expect(new UtteranceStitcher().decide(inp("can you open?", 100), never).kind).toBe("pass");
  });
});

describe("VoiceSession stitching", () => {
  const timing = (voicedMs: number): UtteranceTiming => ({ spokenAt: 1, speechEndAt: 2, finalizedAt: 3, sttStartAt: 3,
    sttEndAt: 4, audioMs: voicedMs + 100, voicedMs, silenceMs: 350, mode: "command" });
  const final = (text: string, extra: Partial<Extract<TranscriptEvent, { type: "transcript.final" }>> = {}): TranscriptEvent =>
    ({ type: "transcript.final", text, utteranceId: text, timestamp: Date.now(), activation: "programmatic", ...extra });
  function task() {
    let finish!: (r: any) => void;
    const done = new Promise<any>(res => { finish = res; });
    return { taskId: "t", done, finish, send: jest.fn(async () => {}), stop: jest.fn(), interrupt: jest.fn(), async *events() {} };
  }
  function setup(script: (h: ReturnType<typeof createTestHarness>) => AsyncGenerator<TranscriptEvent>, extra: any = {}) {
    const h = createTestHarness();
    const handle = task();
    const start = jest.fn(async (_: any) => handle);
    const events: VoiceSessionEvent[] = [];
    const show = jest.fn();
    const session = new VoiceSession({ start } as any, { events: () => script(h) } as any, undefined, {
      services: h.services, agent: "fast", packs: [], initialMode: "command",
      copilot: { engineer: "slow", runtime: { start: jest.fn(async () => task()) as any } },
      replyCanvas: { show }, onEvent: e => events.push(e), ...extra,
    });
    return { session, start, handle, events, show, h };
  }
  const sent = (r: ReturnType<typeof setup>) =>
    [...r.start.mock.calls.map(c => c[0].initialInput.content), ...r.handle.send.mock.calls.map((c: any) => c[0].content)].join("\n");

  test("does not dispatch 'open?' or guess from a weak '48.'; joins '2048'", async () => {
    const r = setup(async function* () {
      yield final("hey knowhow can you open?", { timing: timing(800) });
      expect(r.start).not.toHaveBeenCalled();
      yield final("48.", { timing: timing(100) });
      expect(r.start).not.toHaveBeenCalled();
      yield final("2048", { timing: timing(450) });
      r.handle.finish({ answer: "ok", costUsd: 0 });
    });
    await r.session.run(new AbortController().signal);
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(sent(r)).toContain("hey knowhow can you open 2048");
    expect(sent(r)).not.toContain("open 48");
  });

  test("timeout gives a local clarification and dispatches nothing", async () => {
    const r = setup(async function* (h) {
      yield final("hey knowhow can you open?", { timing: timing(800) });
      h.clock.advance(6000);
      yield final("48.", { timing: timing(100) });
    });
    await r.session.run(new AbortController().signal);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.show).toHaveBeenCalledWith(expect.stringContaining("Nothing was run"), expect.anything());
    expect(r.events.some(e => e.type === "utterance.incomplete" && e.reason === "timeout")).toBe(true);
    expect(r.h.clock.pendingTimers()).toBe(0);
  });

  test("cancellation drops the held request without a timeout notice", async () => {
    const r = setup(async function* (h) {
      yield final("hey knowhow can you open?", { timing: timing(800) });
      yield final("never mind");
      h.clock.advance(6000);
      yield final("2048", { timing: timing(450) });
    });
    await r.session.run(new AbortController().signal);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.show).not.toHaveBeenCalled();
    expect(r.events.some(e => e.type === "utterance.incomplete" && e.reason === "cancelled")).toBe(true);
  });

  test("complete requests and text/atLimit/legacy turns are not held", async () => {
    const r = setup(async function* () {
      yield final("can you take over?");
      yield final("can you open", { activation: "text" });
      yield final("can you open", { atLimit: true });
      r.handle.finish({ answer: "ok", costUsd: 0 });
    });
    await r.session.run(new AbortController().signal);
    expect(sent(r)).toContain("take over");
    expect(sent(r)).toContain("can you open");
    expect(r.events.some(e => e.type === "utterance.incomplete")).toBe(false);

    const legacy = setup(async function* () {
      yield final("hey knowhow can you open?");
      legacy.handle.finish({ answer: "ok", costUsd: 0 });
    }, { copilot: undefined, initialMode: "agent" });
    await legacy.session.run(new AbortController().signal);
    expect(legacy.events.some(e => e.type === "utterance.incomplete")).toBe(false);
  });
});
