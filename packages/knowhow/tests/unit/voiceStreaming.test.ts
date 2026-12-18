import {
  VOICE_START_PROMPT,
  VOICE_STREAMING_PROMPT,
  VOICE_LEGACY_STOP_PROMPT,
  cleanChunk,
  appendTranscript,
  promptTail,
  isCommandInput,
  combineSubmitted,
  completedSegments,
  buildSegmentCommand,
  isStreamingEnabled,
  ChunkTranscriptionQueue,
} from "../../src/voiceStreaming";

describe("voice prompts", () => {
  it.each([
    ["start", VOICE_START_PROMPT],
    ["streaming", VOICE_STREAMING_PROMPT],
    ["legacy stop", VOICE_LEGACY_STOP_PROMPT],
  ])("%s prompt says to enter /voice to exit", (_name, prompt) => {
    expect(prompt).toContain("enter /voice to exit");
    expect(prompt).not.toMatch(/type a command/i);
  });
});

describe("cleanChunk", () => {
  it("collapses whitespace and trims", () => {
    expect(cleanChunk("  hello \n  world\t ")).toBe("hello world");
  });

  it("returns empty for empty/nullish input", () => {
    expect(cleanChunk("")).toBe("");
    expect(cleanChunk(undefined)).toBe("");
    expect(cleanChunk(null)).toBe("");
    expect(cleanChunk("   ")).toBe("");
  });

  it("drops whisper noise markers but keeps real speech", () => {
    expect(cleanChunk("[BLANK_AUDIO]")).toBe("");
    expect(cleanChunk("(silence)")).toBe("");
    expect(cleanChunk("[Music]")).toBe("");
    expect(cleanChunk("the [music] was loud")).toBe("the [music] was loud");
  });
});

describe("appendTranscript", () => {
  it("joins with a single space", () => {
    expect(appendTranscript("hello", "world")).toBe("hello world");
  });

  it("uses the chunk alone when nothing exists yet", () => {
    expect(appendTranscript("", "hello")).toBe("hello");
    expect(appendTranscript("   ", "hello")).toBe("hello");
  });

  it("does not double the space when existing text ends in whitespace", () => {
    expect(appendTranscript("hello ", "world")).toBe("hello world");
  });

  it("leaves existing text untouched for empty chunks", () => {
    expect(appendTranscript("hello  ", "")).toBe("hello  ");
    expect(appendTranscript("hello", "[BLANK_AUDIO]")).toBe("hello");
  });

  it("preserves user edits in the existing text verbatim", () => {
    expect(appendTranscript("fix the  bug,", "then ship")).toBe(
      "fix the  bug, then ship"
    );
  });
});


describe("promptTail", () => {
  it("returns short text unchanged", () => {
    expect(promptTail("hello world")).toBe("hello world");
  });

  it("bounds long text and avoids starting mid-word", () => {
    const tail = promptTail("word ".repeat(100), 200);
    expect(tail.length).toBeLessThanOrEqual(200);
    expect(tail.startsWith("word")).toBe(true);
  });
});

describe("isCommandInput / combineSubmitted", () => {
  it("detects slash commands, ignoring leading whitespace", () => {
    expect(isCommandInput("/voice")).toBe(true);
    expect(isCommandInput("  /voice  ")).toBe(true);
    expect(isCommandInput("hello /voice")).toBe(false);
    expect(isCommandInput("")).toBe(false);
  });

  it("returns a command untouched, even if late speech arrived", () => {
    expect(combineSubmitted("/voice", "stray words")).toBe("/voice");
  });

  it("appends late-arriving transcription to the submitted text", () => {
    expect(combineSubmitted("hello", "world")).toBe("hello world");
    expect(combineSubmitted("", "world")).toBe("world");
  });

  it("trims the final text and handles no tail", () => {
    expect(combineSubmitted("hello ", "")).toBe("hello");
    expect(combineSubmitted("", "")).toBe("");
  });
});

describe("completedSegments", () => {
  const files = ["/d/seg003.wav", "/d/seg001.wav", "/d/seg002.wav", "/d/x.txt"];

  it("excludes the newest (still being written) segment while recording", () => {
    expect(completedSegments(files, false)).toEqual([
      "/d/seg001.wav",
      "/d/seg002.wav",
    ]);
  });

  it("includes every segment once recording finished", () => {
    expect(completedSegments(files, true)).toEqual([
      "/d/seg001.wav",
      "/d/seg002.wav",
      "/d/seg003.wav",
    ]);
  });

  it("handles no files", () => {
    expect(completedSegments([], false)).toEqual([]);
    expect(completedSegments([], true)).toEqual([]);
  });
});

describe("buildSegmentCommand", () => {
  const base = `sox -t coreaudio "Mic" -r 16000 -c 1 /tmp/knowhow.wav`;

  it("rewrites the default sox command to write numbered segments", () => {
    expect(buildSegmentCommand(base, "/tmp/d", 5)).toBe(
      `sox -t coreaudio "Mic" -r 16000 -c 1 "/tmp/d/seg.wav" trim 0 5 : newfile : restart`
    );
  });

  it("returns null for custom non-sox commands", () => {
    expect(buildSegmentCommand("ffmpeg -i x /tmp/knowhow.wav", "/tmp/d")).toBeNull();
  });

  it("returns null when the output is not the legacy recording path", () => {
    expect(buildSegmentCommand("sox -d /tmp/other.wav", "/tmp/d")).toBeNull();
  });

  it("refuses a segment dir that could break out of the quotes", () => {
    expect(buildSegmentCommand(base, '/tmp/a"b')).toBeNull();
    expect(buildSegmentCommand(base, "/tmp/a$b")).toBeNull();
  });
});

describe("isStreamingEnabled", () => {
  it("is on for a TTY by default", () => {
    expect(isStreamingEnabled({}, true)).toBe(true);
  });

  it("is off without a TTY", () => {
    expect(isStreamingEnabled({}, false)).toBe(false);
    expect(isStreamingEnabled({}, undefined)).toBe(false);
  });

  it.each(["0", "false", "off", "no", " OFF "])(
    "is off when KNOWHOW_VOICE_STREAMING=%p",
    (value) => {
      expect(isStreamingEnabled({ KNOWHOW_VOICE_STREAMING: value }, true)).toBe(
        false
      );
    }
  );

  it("stays on for other flag values", () => {
    expect(isStreamingEnabled({ KNOWHOW_VOICE_STREAMING: "1" }, true)).toBe(true);
  });
});

describe("ChunkTranscriptionQueue", () => {
  it("transcribes in push order even when earlier chunks are slower", async () => {
    const delays: Record<string, number> = { a: 30, b: 1, c: 10 };
    const seen: string[] = [];
    const queue = new ChunkTranscriptionQueue(
      (file) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(`text-${file}`), delays[file])
        ),
      (chunk) => seen.push(chunk)
    );
    queue.push("a");
    queue.push("b");
    queue.push("c");
    await queue.drain();
    expect(seen).toEqual(["text-a", "text-b", "text-c"]);
    expect(queue.text).toBe("text-a text-b text-c");
  });

  it("never runs two transcriptions at once", async () => {
    let active = 0;
    let maxActive = 0;
    const queue = new ChunkTranscriptionQueue(
      async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return "x";
      },
      () => {}
    );
    ["1", "2", "3", "4"].forEach((f) => queue.push(f));
    await queue.drain();
    expect(maxActive).toBe(1);
  });

  it("skips a failed chunk, keeps earlier text and continues", async () => {
    const seen: string[] = [];
    const queue = new ChunkTranscriptionQueue(
      async (file) => {
        if (file === "bad") throw new Error("boom");
        return file;
      },
      (chunk) => seen.push(chunk)
    );
    queue.push("one");
    queue.push("bad");
    queue.push("two");
    await queue.drain();
    expect(seen).toEqual(["one", "two"]);
    expect(queue.text).toBe("one two");
    expect(queue.errors).toHaveLength(1);
  });

  it("ignores empty audio results and noise markers", async () => {
    const seen: string[] = [];
    const results: Record<string, string> = {
      a: "",
      b: "[BLANK_AUDIO]",
      c: "hello",
    };
    const queue = new ChunkTranscriptionQueue(
      async (file) => results[file],
      (chunk) => seen.push(chunk)
    );
    ["a", "b", "c"].forEach((f) => queue.push(f));
    await queue.drain();
    expect(seen).toEqual(["hello"]);
    expect(queue.text).toBe("hello");
  });

  it("does not transcribe the same file twice", async () => {
    const transcribe = jest.fn(async () => "x");
    const queue = new ChunkTranscriptionQueue(transcribe, () => {});
    queue.push("a");
    queue.push("a");
    await queue.drain();
    expect(transcribe).toHaveBeenCalledTimes(1);
  });

  it("passes the transcript so far as the continuity prompt", async () => {
    const prompts: string[] = [];
    const queue = new ChunkTranscriptionQueue(
      async (file, prompt) => {
        prompts.push(prompt);
        return file;
      },
      () => {}
    );
    queue.push("first");
    queue.push("second");
    await queue.drain();
    expect(prompts).toEqual(["", "first"]);
  });
});
