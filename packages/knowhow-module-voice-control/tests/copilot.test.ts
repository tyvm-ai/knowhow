import { VoiceSession } from "../src/VoiceSession";
import { VoiceEngineer } from "../src/voiceTeam";
import { createHubLipGate } from "../src/lipClient";
import { VOICE_COMMAND_EXTENSION } from "../src/voiceCommands";
import type { VoiceAgentRuntime, TranscriptEvent } from "../src/types";
import { createTestServices } from "./helpers/services";

function task() {
  let finish!: (result: { answer: string; costUsd: number }) => void;
  const done = new Promise<{ answer: string; costUsd: number }>(resolve => { finish = resolve; });
  return { taskId: "task", done, finish, send: jest.fn(async () => {}), stop: jest.fn(), interrupt: jest.fn(), async *events() {} };
}

test("copilot keeps fast commands active and hands off only addressed turns with bounded context", async () => {
  const foreground = task(), background = task();
  const run = jest.fn();
  const start = jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => foreground);
  const worker = jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => background);
  const final = (text: string): TranscriptEvent => ({ type: "transcript.final", text, utteranceId: text, timestamp: Date.now(), activation: "programmatic" });
  const session = new VoiceSession({ start }, {
    async *events() {
      yield final("someone left the milk out");
      yield final("zoom in");
      yield final("could you automate this for me");
      const { controls, initialInput } = start.mock.calls[0][0];
      expect(initialInput.content).toContain("zoom in");
      expect(initialInput.content).not.toContain("milk");
      expect(worker).not.toHaveBeenCalled();
      await controls!.engineer("build zoom automation");
      expect(start.mock.calls[0][0].taskId).toMatch(/^voice-/);
      expect(worker.mock.calls[0][0].parentTaskId).toBe(foreground.taskId);
      expect(worker.mock.calls[0][0].initialInput.content).toContain("could you automate");
      await controls!.engineer("only in the browser");
      expect(worker).toHaveBeenCalledTimes(1);
      expect(background.send).toHaveBeenCalledWith(expect.objectContaining({ content: "only in the browser" }));
      yield final("zoom in");
      expect(run).toHaveBeenCalledTimes(2);
      expect(await controls!.fast("invented")).toMatch(/not an exact/i);
      await controls!.fast("zoom in");
      expect(run).toHaveBeenCalledTimes(3);
      background.finish({ answer: "built zoom", costUsd: 0 });
      await Promise.resolve();
      expect(foreground.send).toHaveBeenCalledWith(expect.objectContaining({ kind: "observation", content: expect.stringContaining("built zoom") }));
      yield final("actually use the other one");
      foreground.finish({ answer: "OK", costUsd: 0 });
    },
  }, undefined, {
    services: createTestServices(), agent: "fast", packs: [], initialMode: "command",
    copilot: { engineer: "slow", runtime: { start: worker } },
    commands: [{ type: VOICE_COMMAND_EXTENSION, name: "zoom", phrase: "zoom in", description: "zoom", source: "test", run }],
  });
  await session.run(new AbortController().signal);
  expect(start).toHaveBeenCalledTimes(1);
  expect(foreground.send).toHaveBeenCalledTimes(2);
});

test.each(["something is wrong", "hey know how I need your help with this", "stop", "did something happen with the automation?",
  "stop playing the game. has the engineer automated the game yet?"])(
  "live automation yields to %s without waiting for completion", async text => {
    const handle = {
      ...task(),
      async *events() {
        yield { type: "tool.started" as const, toolCallId: "run", name: "computerUseRunAutomation" };
      },
    };
    const start = jest.fn(async () => handle);
    const final = (text: string): TranscriptEvent => ({ type: "transcript.final", text,
      utteranceId: text, timestamp: Date.now(), activation: "programmatic" });
    const session = new VoiceSession({ start }, {
      async *events() {
        yield final("can you do this for me");
        await new Promise(resolve => setImmediate(resolve));
        yield final("someone left the milk out");
        const status = "has the engineer figured out how to automate it?";
        yield final(status);
        expect(handle.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining(status) }));
        expect(handle.interrupt).not.toHaveBeenCalled();
        yield final(text);
        handle.finish({ answer: "Stopped", costUsd: 0 });
      },
    }, undefined, {
      services: createTestServices(), agent: "fast", packs: [], initialMode: "command",
      copilot: { engineer: "slow", runtime: { start } },
    });
    await session.run(new AbortController().signal);
    expect(handle.interrupt).toHaveBeenCalledWith(expect.objectContaining({
      interrupt: true, content: expect.stringContaining(text),
    }));
  });

test("live speech starts the agent before the pause and never runs a continuation as a command", async () => {
  const handle = task(), run = jest.fn();
  const start = jest.fn(async (_: Parameters<VoiceAgentRuntime["start"]>[0]) => handle);
  let recognizing = false;
  const session = new VoiceSession({ start }, {
    isInputPending: () => recognizing,
    async *events(): AsyncIterable<TranscriptEvent> {
      yield { type: "transcript.final", text: "can you explain why this says", utteranceId: "first",
        atLimit: true, timestamp: Date.now(), activation: "programmatic" };
      expect(start).toHaveBeenCalledTimes(1);
      const pending = start.mock.calls[0][0].inputPending!;
      expect(pending()).toBe(true);
      yield { type: "transcript.final", text: "zoom in", utteranceId: "second",
        continuationOf: "first", timestamp: Date.now(), activation: "programmatic" };
      expect(pending()).toBe(false);
      recognizing = true;
      expect(pending()).toBe(true);
      recognizing = false;
      yield { type: "transcript.final", text: "the first is a blue bicycle", utteranceId: "third",
        timestamp: Date.now(), activation: "programmatic" };
      handle.finish({ answer: "OK", costUsd: 0 });
    },
  }, undefined, {
    services: createTestServices(), agent: "fast", packs: [], initialMode: "command",
    copilot: { engineer: "slow", runtime: { start }, lipGatedFollowUps: true },
    commands: [{ type: VOICE_COMMAND_EXTENSION, name: "zoom", phrase: "zoom in", description: "zoom", source: "test", run }],
  });
  await session.run(new AbortController().signal);
  expect(run).not.toHaveBeenCalled();
  expect(handle.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("zoom in") }));
  expect(handle.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("blue bicycle") }));
});

test('the engineer can decline without a blocker or operator interruption', async () => {
  const handle = task(), report = jest.fn();
  const worker = new VoiceEngineer({ agent: 'x', runtime: { start: async () => handle }, report });
  await worker.request('open a tab', '');
  handle.finish({ answer: 'NO_WORK', costUsd: 0 });
  await Promise.resolve();
  expect(worker.status()).toBe('No engineering task yet.');
  expect(worker.handoff()).toBeUndefined();
  expect(report).not.toHaveBeenCalled();
});

test("cancel stops the engineer and drops late reports", async () => {
  const handle = task(), report = jest.fn();
  const worker = new VoiceEngineer({ agent: "x", runtime: { start: async () => handle }, report });
  await worker.request("test", "");
  await worker.cancel();
  handle.finish({ answer: "late", costUsd: 0 });
  await Promise.resolve();
  expect(handle.stop).toHaveBeenCalled();
  expect(report).not.toHaveBeenCalled();
});

test("lip client requires fresh, overlapping, distinct motion samples", async () => {
  const now = Date.now();
  const data = { enabled: true, running: true, present: true, lastFrameAt: now, activityTimes: [now - 500, now - 350] };
  const gate = createHubLipGate("http://127.0.0.1:7465", async () => Response.json(data));
  const pass = async () => (await gate.check(now - 600, now - 300)).allowed;
  expect(await pass()).toBe(true);
  data.present = false;
  expect(await pass()).toBe(false);
  data.present = true;
  data.activityTimes = [now - 500];
  expect(await pass()).toBe(false);
  data.activityTimes = [now - 2000, now - 1800];
  expect(await pass()).toBe(false);
});


test.each(["Play 2048 for me.", "Can you beat this game?", "Try to win this game.", "Can you beat 2048?"])(
  "a handoff for %s starts before foreground work without duplicate preparation", async request => {
  const foreground = task(), background = task();
  const worker = jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => background);
  const session = new VoiceSession({ start: async ({ initialInput }) => {
    expect(worker).toHaveBeenCalledTimes(1);
    expect(initialInput.content).toContain("call voiceEngineer immediately");
    expect(initialInput.content).toContain("saved automations first");
    expect(initialInput.content).toContain("Engineer working.");
    expect(initialInput.content).toContain("never permission");
    expect(initialInput.content).toContain("Never wait for automation readiness to operate the desktop");
    expect(initialInput.content).toContain("already PREPARING for this target, don't repeat delegation");
    expect(initialInput.content).toContain("Otherwise tell voiceEngineer");
    expect(initialInput.content).toContain("No preliminary manual moves");
    expect(initialInput.content).toContain("On READY switch between actions");
    expect(initialInput.content).not.toContain("Do not simulate autonomous play");
    expect(initialInput.content).not.toContain("play2048");
    expect(initialInput.content).toContain("NOW is only a snapshot");
    expect(initialInput.content).not.toContain("https://play2048.co/");
    background.finish({ answer: JSON.stringify({
      state: "READY", target: "play2048 USE WHEN playable; NOW won", targetUrl: "https://play2048.co/",
      reviewed: true, focusGated: true, tested: true, checks: "board verified", missing: "", recovery: "",
      launch: { name: "play2048", params: {
        play: true, board: { x: 10, y: 20, width: 490, height: 490 }, capture: "stream", fast: true,
      } },
    }), costUsd: 0 });
    await Promise.resolve();
    return foreground;
  } }, {
    async *events(): AsyncIterable<TranscriptEvent> {
      for (const text of [request, "Start a new game.", "Now play it yourself until you beat it."]) {
        yield { type: "transcript.final", text, utteranceId: text, timestamp: Date.now(), activation: "programmatic" };
      }
      foreground.finish({ answer: "OK", costUsd: 0 });
    },
  }, undefined, {
    services: createTestServices(), agent: "fast", packs: [], initialMode: "command",
    copilot: { engineer: "slow", runtime: { start: worker } },
  });
  await session.run(new AbortController().signal);
  expect(worker).toHaveBeenCalledTimes(1);
  expect(worker.mock.calls[0][0].initialInput.content).toContain("USE WHEN");
  expect(worker.mock.calls[0][0].initialInput.content).not.toMatch(/play:false|play2048|maxMoves/);
  expect(foreground.send).toHaveBeenNthCalledWith(1, expect.objectContaining({ kind: "observation", content: expect.stringContaining("play2048 USE WHEN playable; NOW won") }));
  expect(foreground.send).toHaveBeenNthCalledWith(2, expect.objectContaining({ content: expect.stringContaining("play2048 USE WHEN playable; NOW won") }));
  expect(foreground.send).toHaveBeenNthCalledWith(2, expect.objectContaining({ content: expect.stringContaining("Start a new game.") }));
  expect(foreground.send).toHaveBeenNthCalledWith(3, expect.objectContaining({ content: expect.stringContaining("Now play it yourself until you beat it.") }));
});
