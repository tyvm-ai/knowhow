import { VoiceSession } from '../src/VoiceSession';
import { ReplyCanvas } from '../src/replyCanvas';
import { voiceCommandExtensions } from '../src/packs';
import type { TranscriptEvent, VoiceAgentRuntime } from '../src/types';
import { createTestServices } from './helpers/services';

const commands = voiceCommandExtensions().map(c => ({ ...c, source: 'test' }));
const say = (text: string, voicedMs = 500): Extract<TranscriptEvent, { type: 'transcript.final' }> => ({ type: 'transcript.final', text,
  utteranceId: text, timestamp: Date.now(), activation: 'programmatic', timing: {
    voicedMs, audioMs: 900, silenceMs: 350, mode: 'command', spokenAt: 0,
    speechEndAt: 550, finalizedAt: 900, sttStartAt: 901, sttEndAt: 1200,
  } });
const runtime = () => jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => ({
  taskId: 'test', done: Promise.resolve({ answer: 'OK', costUsd: 0 }), send: jest.fn(),
  stop: jest.fn(), interrupt: jest.fn(), async *events() {},
}));

test.each(['Can you stop following my instructions?', 'Stop following instruction.',
  'Exit command mode.', 'Can you play the game yourself?'])('standard manual exit: %s', async text => {
  const start = runtime(), setGateMode = jest.fn(), renewActiveWindow = jest.fn();
  const session = new VoiceSession({ start }, { setGateMode, renewActiveWindow, async *events() {
    yield say('Can you follow my instructions?');
    yield say('Left.', 120);
    yield say(text);
  } }, undefined, { services: createTestServices(), agent: 'test', packs: [], initialMode: 'command', commands });
  await session.run(new AbortController().signal);
  expect(setGateMode).toHaveBeenLastCalledWith('agent');
  expect(renewActiveWindow).toHaveBeenCalled();
  expect(start).toHaveBeenCalledTimes(text.includes('play') ? 1 : 0);
});

test('standard mode still requires wake outside manual play', async () => {
  const start = runtime();
  const session = new VoiceSession({ start }, { async *events() { yield say('Can you play the game yourself?'); } },
    undefined, { services: createTestServices(), agent: 'test', packs: [], initialMode: 'command', commands });
  await session.run(new AbortController().signal);
  expect(start).not.toHaveBeenCalled();
});

test('short arrows before bias, game buttons, manual handoff and sleep status', async () => {
  const services = createTestServices();
  const press = services.platform.pressCombo = jest.fn(async (_key: string) => {});
  const status = jest.fn(), start = runtime();
  const session = new VoiceSession({ start }, { async *events(): AsyncIterable<TranscriptEvent> {
    yield say('Up.', 120);
    yield say('Up.', 80);
    yield say('Command mode');
    yield say('Up, down, left, right, B, A, start.');
    yield say('someone left the milk out');
    expect(start).not.toHaveBeenCalled();
    yield say('Alright, never mind, I’m done with that.');
    yield say('Can you follow my instructions here?');
    yield say('Can you take back control?');
    yield { type: 'wake.deactivated', timestamp: Date.now(), utteranceId: 'end', reason: 'voice-command' };
  } }, undefined, { services, agent: 'test', packs: [], initialMode: 'command', commands,
    replyCanvas: { show: jest.fn(), status }, copilot: { engineer: 'worker', runtime: { start } } });
  await session.run(new AbortController().signal);
  expect(press.mock.calls.map(([key]) => key)).toEqual(['up','up','down','left','right','b','a','enter']);
  expect(start).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[0][0].initialInput.content).toContain('up down left right b a start');
  expect(status.mock.calls.map(([label]) => label)).toEqual(expect.arrayContaining([
    'Command mode · Listening', 'Copilot · Thinking', 'Asleep · Commands active',
  ]));
});

test('manual control, opening a game and one-off UI requests need no engineer', async () => {
  const start = runtime(), status = jest.fn();
  const session = new VoiceSession({ start }, { async *events() {
    yield say('Command mode');
    yield say('Could you sort this spreadsheet by date?');
    yield say('Can you open 2048?');
  } }, undefined, { services: createTestServices(), agent: 'test', packs: [], initialMode: 'command', commands,
    replyCanvas: { show: jest.fn(), status }, copilot: { engineer: 'worker', runtime: { start } } });
  await session.run(new AbortController().signal);
  expect(start.mock.calls.map(([request]) => request.agent)).not.toContain('worker');
  expect(start.mock.calls[0][0].initialInput.content).toContain('sort this spreadsheet');
  expect(status).not.toHaveBeenCalledWith(expect.stringContaining('Preparing controls'), expect.any(Function));
});

test('badge stays above replies on viewed monitor, survives reply expiry and closes cleanly', async () => {
  jest.useFakeTimers();
  try {
    const overlay = { mountLayer: jest.fn(), unmountLayer: jest.fn() };
    const canvas = new ReplyCanvas(() => overlay, jest.fn());
    const gaze = { x: -500, y: 100, monitor: { x: -1000, y: 0, width: 1000, height: 800 } };
    canvas.status('Thinking <tool>', () => gaze);
    canvas.show('hello', gaze);
    await jest.advanceTimersByTimeAsync(6000);
    const badge = overlay.mountLayer.mock.calls[0][0];
    expect(badge).toMatchObject({ x: -780, y: 44, interactive: false });
    expect(badge.html).toContain('&lt;tool&gt;');
    expect(overlay.unmountLayer).not.toHaveBeenCalledWith(badge.id);
    await canvas.close();
    expect(overlay.unmountLayer).toHaveBeenCalledWith(badge.id);
  } finally { jest.useRealTimers(); }
});


async function manualTurns(turns: TranscriptEvent[]) {
  const start = runtime();
  const session = new VoiceSession({ start }, { async *events() {
    yield say('Follow my instructions.');
    yield* turns;
  } }, undefined, { services: createTestServices(), agent: 'test', packs: [], initialMode: 'command', commands,
    copilot: { engineer: 'worker', runtime: { start: runtime() }, lipGatedFollowUps: true } });
  await session.run(new AbortController().signal);
  return start.mock.calls.map(([request]) => request.initialInput.content);
}

test.each([
  'okay, can you play the game yourself?', 'hello? can you play the game yourself?',
  'alright. stop following my instructions.', 'Okay now you play the game.',
  'Okay, I’m done with that.', 'Hey, can you do this?',
  'Something about the last few moves seemed really strange.',
])('manual control hands off without wake phrase: %s', async text => {
  const inputs = await manualTurns([say('up', 120), say(text)]);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]).toContain(text);
});

test('consecutive misses reach copilot together, but not stale or interrupted misses', async () => {
  const inputs = await manualTurns([
    say('earlier unrelated remark'), say('left'),
    { ...say('stale remark'), timestamp: Date.now() - 9000 },
    say('Something seems odd'), say('about those last moves.'),
  ]);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]).toContain('Something seems odd about those last moves.');
  expect(inputs[0]).not.toContain('remark');
});

test('an addressed request carries the preceding fragment', async () => {
  const inputs = await manualTurns([say('About those moves,'), say('okay, can you explain?')]);
  expect(inputs[0]).toContain('About those moves, okay, can you explain?');
});

test('manual speech hitting the live chunk limit retains the first miss', async () => {
  const inputs = await manualTurns([
    say('About those moves,'), { ...say('something seems off with the board'), atLimit: true },
  ]);
  expect(inputs[0]).toContain('[live speech, more may follow] About those moves, something seems off with the board');
});
