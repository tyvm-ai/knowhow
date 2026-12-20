import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VoiceSession } from '../src/VoiceSession';
import { voiceCommandExtensions } from '../src/packs';
import type { TranscriptEvent, VoiceAgentRuntime } from '../src/types';
import type { RecognitionContext } from '../src/keyGate';
import { createTestServices } from './helpers/services';

const commands = voiceCommandExtensions().map(c => ({ ...c, source: 'test' }));
const say = (text: string, voicedMs = 500): Extract<TranscriptEvent, { type: 'transcript.final' }> => ({
  type: 'transcript.final', text, utteranceId: `${text}@${voicedMs}`, timestamp: Date.now(), activation: 'programmatic',
  timing: { voicedMs, audioMs: 680, silenceMs: 350, mode: 'command', spokenAt: 0, speechEndAt: 550, finalizedAt: 900, sttStartAt: 901, sttEndAt: 1200 },
});
const runtime = () => jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => ({
  taskId: 'test', done: Promise.resolve({ answer: 'OK', costUsd: 0 }), send: jest.fn(),
  stop: jest.fn(), interrupt: jest.fn(), async *events() {},
}));

/** Run a scripted session; `script` may probe the live recognition context between utterances. */
async function play(
  script: (ctx: () => RecognitionContext | undefined) => AsyncIterable<TranscriptEvent>,
  opts: { engineer?: boolean; history?: Array<{ role: 'user' | 'assistant'; text: string }> } = {},
) {
  const { engineer = true, history } = opts;
  const services = createTestServices();
  const presses: string[] = [];
  services.platform.pressCombo = jest.fn(async (key: string) => { presses.push(key); });
  const start = runtime();
  let provider: (() => RecognitionContext | undefined) | undefined;
  const ctx = () => provider?.();
  let historyFile: string | undefined;
  if (history) {
    historyFile = join(mkdtempSync(join(tmpdir(), 'kh-hist-')), 'history.json');
    writeFileSync(historyFile, JSON.stringify(history));
  }
  const source = {
    setRecognitionContext: (p: typeof provider) => { provider = p; },
    events: () => script(ctx),
  };
  const session = new VoiceSession({ start }, source as any, undefined, {
    services, agent: 'test', packs: [], initialMode: 'command', commands,
    ...(engineer ? { copilot: { engineer: 'worker', runtime: { start }, ...(historyFile ? { historyFile } : {}) } } : {}),
  });
  await session.run(new AbortController().signal);
  return { presses, start };
}

describe('"press up" uses the key gate, not the 250ms default', () => {
  // [profile, voicedMs, accepted]: fast speaker clips ("press up" at 180ms was the live failure).
  test.each([
    ['fast speaker', 100, true], ['fast speaker', 120, true], ['live failure', 180, true],
    ['slow speaker', 240, true], ['slow speaker', 380, true], ['quiet clipped', 90, false], ['noise blip', 40, false],
  ] as const)('%s: "press up." at %dms -> pressed=%s', async (_p, voicedMs, accepted) => {
    for (const engineer of [true, false]) {
      const { presses } = await play(async function* () { yield say('press up.', voicedMs); }, { engineer });
      expect(presses).toEqual(accepted ? ['up'] : []);
    }
  });

  test.each(['Press up.', 'tap up', 'hit up', 'push up'])('%s dispatches a single up', async text => {
    const { presses } = await play(async function* () { yield say(text, 150); });
    expect(presses).toEqual(['up']);
  });

  test.each(['press left', 'press down', 'press right'])('%s dispatches that arrow at 150ms', async text => {
    const { presses } = await play(async function* () { yield say(text, 150); });
    expect(presses).toEqual([text.split(' ')[1]]);
  });

  test.each([
    ['press the up arrow', 'up'], ['Press the left arrow key.', 'left'], ['tap down arrow', 'down'],
    ['hit the right key', 'right'], ['push the up arrow', 'up'],
  ])('"%s" is a real key press -> %s', async (text, key) => {
    for (const engineer of [true, false]) {
      const { presses } = await play(async function* () { yield say(text, 200); }, { engineer });
      expect(presses).toEqual([key]);
    }
  });

  test('manual control lowers the floor to 80ms for "press up" too; 70ms is still noise', async () => {
    const { presses } = await play(async function* () {
      yield say('Command mode');
      yield say('press up', 80);
      yield say('press up', 70);
      yield say('press down', 90);
    });
    expect(presses).toEqual(['up', 'down']);
  });

  test('"press new game" / "press start" are not key presses (hint path keeps its own gate)', async () => {
    const { presses } = await play(async function* () {
      yield say('press new game.', 200);
      yield say('press start.', 200);
      yield say('press new game.', 60);
    });
    expect(presses).toEqual([]);
  });

  test('prose containing key words never presses keys', async () => {
    const { presses } = await play(async function* () {
      yield say('Command mode');
      yield say('someone left the milk out', 600);
      yield say('please press up the volume on the thing', 600);
    });
    expect(presses).toEqual([]);
  });
});

describe('"short up" (bare arrows)', () => {
  test.each([
    ['fast speaker', 100, ['up']], ['fast speaker', 120, ['up']], ['slow speaker', 380, ['up']],
    ['too short, no context', 80, []], ['noise blip', 40, []],
  ] as const)('%s: "Up." at %dms outside manual -> %j', async (_p, voicedMs, expected) => {
    const { presses } = await play(async function* () { yield say('Up.', voicedMs); });
    expect(presses).toEqual(expected);
  });

  test.each([80, 100, 250])('manual control accepts "Up." at %dms', async voicedMs => {
    const { presses } = await play(async function* () { yield say('Command mode'); yield say('Up.', voicedMs); });
    expect(presses).toEqual(['up']);
  });

  test('manual control still drops 40ms noise', async () => {
    const { presses } = await play(async function* () { yield say('Command mode'); yield say('Up.', 40); });
    expect(presses).toEqual([]);
  });

  test('runs: "up up" and mixed "press" + bare in one session', async () => {
    const { presses } = await play(async function* () {
      yield say('Up, up.', 200);
      yield say('press up', 200);
      yield say('down', 120);
    });
    expect(presses).toEqual(['up', 'up', 'up', 'down']);
  });
});

describe('recognition context follows the last conversation', () => {
  test('no prior context: nothing is relaxed', async () => {
    let seen: RecognitionContext | undefined | 'unset' = 'unset';
    await play(async function* (ctx) { seen = ctx(); yield say('hello there', 400); });
    expect(seen).toBeUndefined();
  });

  test('manual control on -> keys expected (manual); leaving manual mode clears it', async () => {
    const seen: Array<RecognitionContext | undefined> = [];
    await play(async function* (ctx) {
      yield say('Command mode');
      seen.push(ctx());
      yield say('Left.', 120);
      yield say('Stop following my instructions.');
      seen.push(ctx());
    }, { engineer: false });
    expect(seen[0]).toMatchObject({ expectKeys: true, reason: 'manual' });
    // a key was dispatched seconds ago, so the context degrades to recent-key (never stays "manual")
    expect(seen[1]?.reason).not.toBe('manual');
  });

  test('a dispatched key keeps keys expected for a while (recent-key)', async () => {
    const seen: Array<RecognitionContext | undefined> = [];
    await play(async function* (ctx) {
      seen.push(ctx());
      yield say('press up', 200);
      seen.push(ctx());
    });
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toMatchObject({ expectKeys: true, reason: 'recent-key' });
  });

  test('a non-key command does not create key context', async () => {
    const seen: Array<RecognitionContext | undefined> = [];
    await play(async function* (ctx) {
      yield say('maximize', 400);
      seen.push(ctx());
    });
    expect(seen[0]).toBeUndefined();
  });

  test.each([
    ['playing a game', 'let us play 2048 with the arrow keys', true],
    ['asked to move', 'can you move the piece for me', true],
    ['small talk', 'what is the weather like today', false],
    ['spreadsheet request', 'sort this spreadsheet by date', false],
  ] as const)('last user turn "%s" -> keys expected: %s', async (_n, userText, expected) => {
    const seen: Array<RecognitionContext | undefined> = [];
    await play(async function* (ctx) { seen.push(ctx()); yield say('hello', 100); }, {
      history: [{ role: 'user', text: userText }, { role: 'assistant', text: 'Sure.' }],
    });
    if (expected) expect(seen[0]).toMatchObject({ expectKeys: true, reason: 'conversation', lastUserText: userText });
    else expect(seen[0]).toBeUndefined();
  });

  test('conversation context never reaches the agent runtime for key words', async () => {
    const { presses, start } = await play(async function* () { yield say('press up', 200); yield say('Up.', 120); }, {
      history: [{ role: 'user', text: 'let us play the game' }, { role: 'assistant', text: 'ok' }],
    });
    expect(presses).toEqual(['up', 'up']);
    expect(start).not.toHaveBeenCalled();
  });
});
