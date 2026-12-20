import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { FallbackRecognizer, WhisperServerRecognizer } from "../src/whisperServer";
import { arrowPressPhrase, contextAcceptsShortKey, keyWordsOf, pressedArrows, type RecognitionContext } from "../src/keyGate";
import { ContinuousTranscriptSource } from "../src/audio/source";
import { LipGatedTranscriptSource } from "../src/audio/lipGate";

function fakeChild() {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = jest.fn(() => { child.killed = true; child.exitCode = 0; child.emit("exit", 0); });
  return child;
}
const response = (body: string) => ({ ok: true, status: 200, text: async () => body }) as any;
const wav = Buffer.from("RIFF....WAVE");
const signal = () => new AbortController().signal;

const manual: RecognitionContext = { expectKeys: true, reason: "manual", recentDirection: true };
const recent: RecognitionContext = { expectKeys: true, reason: "recent-key" };
const convo: RecognitionContext = { expectKeys: true, reason: "conversation" };

/** prompted pass -> `prompted`, unprompted pass -> `plain`. */
async function recognize(
  prompted: string, plain: string, ctx: RecognitionContext | undefined | "unset",
  opts: { logprob?: number; plainLogprob?: number } = {},
) {
  const logs: string[] = [];
  const verbose = opts.logprob !== undefined;
  const body = (t: string, lp: number | undefined) => verbose
    ? JSON.stringify({ text: ` ${t}`, segments: [{ text: t, avg_logprob: lp ?? -0.2 }] })
    : ` ${t}\n`;
  const fetchMock = async (url: string, init?: any) => {
    if (url.endsWith("/")) return response("");
    return response(init.body.get("prompt") ? body(prompted, opts.logprob) : body(plain, opts.plainLogprob));
  };
  const rec = new WhisperServerRecognizer({
    command: "whisper-server", model: "m", port: 3, spawn: () => fakeChild(), fetch: fetchMock as any,
    prompt: "hey knowhow.", log: m => logs.push(m), verboseJson: verbose,
  });
  await rec.start();
  rec.setPromptPhrases(["click start", "press new game"]);
  if (ctx !== "unset") rec.setRecognitionContext(() => ctx);
  const out = await rec.recognize(wav, signal());
  await rec.close();
  return { out, logs };
}

describe("keyGate helpers", () => {
  test("keyWordsOf only accepts pure key runs, optionally press-led", () => {
    expect(keyWordsOf("Up.")).toEqual(["up"]);
    expect(keyWordsOf("press up")).toEqual(["up"]);
    expect(keyWordsOf("up down left")).toEqual(["up", "down", "left"]);
    expect(keyWordsOf("someone left the milk out")).toBeUndefined();
    expect(keyWordsOf("app")).toBeUndefined();
    expect(keyWordsOf("app", true)).toEqual(["up"]);
  });

  test("pressedArrows: press + arrows only; hint clicks are not key runs", () => {
    expect(pressedArrows("press up")).toEqual(["up"]);
    expect(pressedArrows("press up down")).toEqual(["up", "down"]);
    expect(pressedArrows("press start")).toBeUndefined();
    expect(pressedArrows("press new game")).toBeUndefined();
    expect(pressedArrows("up")).toBeUndefined();
  });

  test("contextAcceptsShortKey needs context and a matching key mishear", () => {
    expect(contextAcceptsShortKey(undefined, "Up.", "App")).toBe(false);
    expect(contextAcceptsShortKey({ expectKeys: false }, "Up.", "App")).toBe(false);
    expect(contextAcceptsShortKey(manual, "Up.", "App")).toBe(true);
    expect(contextAcceptsShortKey(manual, "Up.", "[BLANK_AUDIO]")).toBe(false);
    expect(contextAcceptsShortKey(manual, "Up.", "Thank you.")).toBe(false);
    expect(contextAcceptsShortKey(manual, "Up.", "Down")).toBe(false);
  });

  test("empty plain pass: confident lone direction in manual and recent direction only", () => {
    const ok = { confident: true, plainEmpty: true };
    expect(contextAcceptsShortKey(manual, "Up.", "", ok)).toBe(true);
    expect(contextAcceptsShortKey(recent, "Press up.", "", ok)).toBe(false);
    expect(contextAcceptsShortKey({ ...manual, recentDirection: false }, "Up.", "", ok)).toBe(false);
    expect(contextAcceptsShortKey(manual, "Up.", "")).toBe(false); // no pass facts
    expect(contextAcceptsShortKey(manual, "Up.", "", { confident: false, plainEmpty: true })).toBe(false);
    expect(contextAcceptsShortKey(manual, "Up.", "", { confident: true, plainEmpty: false })).toBe(false);
    expect(contextAcceptsShortKey(convo, "Up.", "", ok)).toBe(false);
    expect(contextAcceptsShortKey(manual, "Up down.", "", ok)).toBe(false); // sequences need the plain pass
    expect(contextAcceptsShortKey(manual, "Start.", "", ok)).toBe(false);
    expect(contextAcceptsShortKey(manual, "Click.", "", ok)).toBe(false);
  });

  test("homophones are manual only and trimmed to app/op/write/rite", () => {
    expect(contextAcceptsShortKey(recent, "Up.", "App")).toBe(false);
    expect(contextAcceptsShortKey(convo, "Up.", "App")).toBe(false);
    expect(keyWordsOf("dawn", true)).toBeUndefined();
    expect(keyWordsOf("lift", true)).toBeUndefined();
    expect(keyWordsOf("town", true)).toBeUndefined();
  });

  test("arrowPressPhrase maps press-the-arrow variants to a single press", () => {
    expect(arrowPressPhrase("press the up arrow")).toBe("press up");
    expect(arrowPressPhrase("tap left arrow key")).toBe("press left");
    expect(arrowPressPhrase("hit the down key")).toBe("press down");
    expect(arrowPressPhrase("press right arrow")).toBe("press right");
    expect(arrowPressPhrase("press up")).toBe("press up");
    expect(arrowPressPhrase("press the up button")).toBeUndefined();
    expect(arrowPressPhrase("press the up arrow twice")).toBeUndefined();
  });
});

describe("contextual prompt-bias gate in WhisperServerRecognizer", () => {
  test.each(["App.", "Op.", "[BLANK_AUDIO]"])('without context, prompted "Up." vs plain %s is still rejected', async plain => {
    const { out, logs } = await recognize("Up.", plain, "unset");
    expect(out).toBe("");
    expect(logs.join("\n")).toMatch(/rejected \(prompt bias\)/);
  });

  test('without context, prompted "Up." that the plain pass confirms is kept', async () => {
    expect((await recognize("Up.", "Up.", "unset")).out).toBe("Up.");
  });

  test.each(["App.", "Op."])('manual context keeps prompted "Up." when plain heard %s', async plain => {
    const { out, logs } = await recognize("Up.", plain, manual);
    expect(out).toBe("Up.");
    expect(logs.join("\n")).toMatch(/contextual gate \(manual\)/);
  });

  test('manual context keeps "Press up." when plain heard "press app"', async () => {
    expect((await recognize("Press up.", "Press app.", manual)).out).toBe("Press up.");
  });

  test("manual context keeps 'Right.' when plain heard 'Write.'", async () => {
    expect((await recognize("Right.", "Write.", manual)).out).toBe("Right.");
  });

  test.each(["[BLANK_AUDIO]", "", "Thank you.", "Down."])(
    "noise / unrelated plain pass %p is still rejected even in manual context", async plain => {
      const { out, logs } = await recognize("Up.", plain, manual);
      expect(out).toBe("");
      expect(logs.join("\n")).toMatch(/rejected \(prompt bias\)/);
    });

  describe("actual failure: plain pass EMPTY (verbose_json)", () => {
    const v = { logprob: -0.2 };
    test.each([["Up.", manual], ["Press up.", manual]] as const)(
      "confident prompted %p with empty plain is kept in %p", async (prompted, ctx) => {
        const { out, logs } = await recognize(prompted, "", ctx, v);
        expect(out).toBe(prompted);
        expect(logs.join("\n")).toMatch(/contextual gate/);
      });
    test("not confident (-0.7) -> rejected", async () => {
      expect((await recognize("Up.", "", manual, { logprob: -0.7 })).out).toBe("");
    });
    test("plain pass dropped by confidence gate is not 'empty' -> rejected", async () => {
      expect((await recognize("Up.", "Thank you.", manual, { logprob: -0.2, plainLogprob: -1.5 })).out).toBe("");
    });
    test("without verbose_json there is no confidence -> rejected", async () => {
      expect((await recognize("Up.", "", manual)).out).toBe("");
    });
    test.each(["[BLANK_AUDIO]", "(silence)", "Down.", "Thank you."])("plain %p is not empty -> rejected", async plain => {
      expect((await recognize("Up.", plain, manual, v)).out).toBe("");
    });
    test("no context / conversation context / sequence -> rejected", async () => {
      expect((await recognize("Up.", "", "unset", v)).out).toBe("");
      expect((await recognize("Up.", "", convo, v)).out).toBe("");
      expect((await recognize("Up down.", "", manual, v)).out).toBe("");
    });
  });

  test("homophone plain pass is rejected outside manual", async () => {
    expect((await recognize("Up.", "App.", recent)).out).toBe("");
  });

  test("context never rescues a prompted non-key word", async () => {
    expect((await recognize("Click.", "App.", manual)).out).toBe("");
  });

  test("provider is read per utterance: cleared context restores the strict gate", async () => {
    let ctx: RecognitionContext | undefined = manual;
    const fetchMock = async (url: string, init?: any) => {
      if (url.endsWith("/")) return response("");
      return response(init.body.get("prompt") ? " Up.\n" : " App.\n");
    };
    const rec = new WhisperServerRecognizer({
      command: "whisper-server", model: "m", port: 3, spawn: () => fakeChild(), fetch: fetchMock as any,
      prompt: "hey knowhow.", log: () => {},
    });
    await rec.start();
    rec.setPromptPhrases(["click start"]);
    rec.setRecognitionContext(() => ctx);
    expect(await rec.recognize(wav, signal())).toBe("Up.");
    ctx = undefined; // manual mode ended
    expect(await rec.recognize(wav, signal())).toBe("");
    rec.setRecognitionContext(undefined);
    ctx = manual;
    expect(await rec.recognize(wav, signal())).toBe("");
    await rec.close();
  });

  test("a throwing provider fails closed", async () => {
    const fetchMock = async (url: string, init?: any) =>
      url.endsWith("/") ? response("") : response(init.body.get("prompt") ? " Up.\n" : " App.\n");
    const rec = new WhisperServerRecognizer({
      command: "whisper-server", model: "m", port: 3, spawn: () => fakeChild(), fetch: fetchMock as any,
      prompt: "hey knowhow.", log: () => {},
    });
    await rec.start();
    rec.setPromptPhrases(["click start"]);
    rec.setRecognitionContext(() => { throw new Error("boom"); });
    expect(await rec.recognize(wav, signal())).toBe("");
    await rec.close();
  });
});

describe("context plumbing", () => {
  test("FallbackRecognizer forwards the provider to both recognizers", () => {
    const primary = { recognize: jest.fn(), setRecognitionContext: jest.fn() };
    const fallback = { recognize: jest.fn(), setRecognitionContext: jest.fn() };
    const rec = new FallbackRecognizer(primary as any, fallback as any);
    const provider = () => manual;
    rec.setRecognitionContext(provider);
    expect(primary.setRecognitionContext).toHaveBeenCalledWith(provider);
    expect(fallback.setRecognitionContext).toHaveBeenCalledWith(provider);
  });

  test("ContinuousTranscriptSource and LipGatedTranscriptSource delegate to the recognizer", () => {
    const setRecognitionContext = jest.fn();
    const source = new ContinuousTranscriptSource(
      { async *frames() {}, close: async () => {} } as any,
      { recognize: async () => "", setRecognitionContext } as any,
    );
    const provider = () => manual;
    source.setRecognitionContext(provider);
    expect(setRecognitionContext).toHaveBeenCalledWith(provider);

    const gated = new LipGatedTranscriptSource(source as any, { verdict: async () => ({ allowed: true }) } as any);
    const inner = jest.spyOn(source, "setRecognitionContext");
    gated.setRecognitionContext?.(provider);
    expect(inner).toHaveBeenCalledWith(provider);
  });
});
