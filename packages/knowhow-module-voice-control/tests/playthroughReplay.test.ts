import { VoiceSession } from '../src/VoiceSession';
import { voiceCommandExtensions } from '../src/packs';
import { createTestServices } from './helpers/services';
import { contextAcceptsShortKey, RecognitionContextProvider } from '../src/keyGate';
import type { TranscriptEvent, VoiceAgentRuntime } from '../src/types';
import { withWindowAutomations } from '../src/windowAutomations';

test('83533e38: cold Cateno request starts discovery before foreground inspection', async () => {
  const active = jest.fn(async () => JSON.stringify({ app: 'Google Chrome', title: 'Cateno - Number Puzzle' }));
  const list = jest.fn(async () => JSON.stringify(['catenoPlay', 'catenoPlayAdaptive', 'play2048'].map(name => ({ name, file: `${name}.ts` }))));
  const handle = { taskId: 'operator', send: jest.fn(), interrupt: jest.fn(), stop: jest.fn(), async *events() {} };
  let finish!: () => void;
  const done = new Promise<{answer: string; costUsd: number}>(resolve => finish = () => resolve({ answer: 'OK', costUsd: 0 }));
  const answer = JSON.stringify({ state: 'READY', target: 'Cateno', targetUrl: 'https://playcateno.com/',
    checks: 'tested', reviewed: true, focusGated: true, tested: true, missing: '', recovery: '', launch: { name: 'catenoPlay', params: {} } });
  const worker = jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => ({ ...handle, taskId: 'worker', done: Promise.resolve({ answer, costUsd: 0 }) }));
  const runtime = withWindowAutomations({ start: worker }, active, list);
  let initial = '';
  const session = new VoiceSession({ start: async ({ initialInput }) => {
    expect(active).toHaveBeenCalledTimes(1);
    expect(initialInput.content).toContain('can you beat this game?');
    initial = String(initialInput.content);
    return { ...handle, done };
  } }, {
    async *events(): AsyncIterable<TranscriptEvent> {
      yield { type: 'transcript.final', timestamp: Date.now(), activation: 'programmatic', wakeMatched: true,
        utteranceId: '83533e38', text: 'can you beat this game?' };
      await new Promise(resolve => setImmediate(resolve));
      finish();
    },
  }, undefined, { services: createTestServices(), agent: 'operator', packs: [], initialMode: 'command', copilot: { engineer: 'worker', runtime } });
  await session.run(new AbortController().signal);
  expect(worker).toHaveBeenCalledTimes(1);
  const [job] = worker.mock.calls[0];
  expect(job.initialInput.content).toContain('catenoPlay.ts');
  expect(job.initialInput.content).toContain('catenoPlayAdaptive.ts');
  expect(job.initialInput.content).not.toContain('play2048');
  expect([initial, ...handle.send.mock.calls.map(([m]) => m.content)].join('\n')).toContain('catenoPlay');
  await runtime.start({ ...job, signal: undefined });
  expect(list).toHaveBeenCalledTimes(1);
  active.mockResolvedValue(JSON.stringify({ app: 'Google Chrome', title: '2048' }));
  await runtime.start({ ...job, signal: undefined });
  expect(worker.mock.calls[2][0].initialInput.content).toContain('play2048.ts');
});

// Terminal order; command-decision offsets relative to first left. Times not
// captured by the command log (including the dropped up) are interpolated.
const turns: [number, string, number?][] = [
  [-30000, 'can you open 2048?'], [-23000, 'okay, can you press start new game?'],
  [-19117, 'click start.', 200], [-16112, 'click that.', 240], [-6356, 'click start new game.', 360],
  [-3000, 'follow my instructions.'], [0, 'left.', 100], [1670, 'down.', 100], [3017, 'right.', 100],
  [6500, 'up.', 100], [10027, 'press up.', 180], [12956, 'up.', 100], [14688, 'left.', 180],
  [16818, 'down.', 380], [18366, 'left.', 200], [19835, 'up.', 100], [22934, 'left.', 180],
  [24062, 'down.', 380], [26348, 'right.', 240], [30000, 'okay can you play yourself?'],
  [45000, "that's what we're doing."], [137171, 'i like that.'], [140835, 'i think that should become the new open.'],
  [146000, 'okay, you can stop playing.'], [149000, 'stop playing.'],
];

test('timed session: warm during manual control, reuse on takeover, interrupt on first stop', async () => {
  const services = createTestServices();
  const press = services.platform.pressCombo = jest.fn(async (_: string) => {});
  let context!: RecognitionContextProvider;
  let launch!: () => void, finish!: () => void;
  const launched = new Promise<void>(r => launch = r);
  const done = new Promise<{answer: string; costUsd: number}>(r => finish = () => r({ answer: 'Stopped', costUsd: 0 }));
  const handle = { taskId: 'operator', send: jest.fn().mockResolvedValue(undefined), interrupt: jest.fn(), stop: jest.fn(), done,
    async *events() {
      await launched;
      yield { type: 'tool.started' as const, toolCallId: 'run', name: 'computerUseRunAutomation' };
    } };
  const answer = JSON.stringify({ state: 'READY', target: 'visible puzzle', targetUrl: 'https://example.org/',
    checks: 'tested', reviewed: true, focusGated: true, tested: true, missing: '', recovery: '', launch: { name: 'solver', params: {} } });
  const engineer = jest.fn(async () => ({ ...handle, async *events() {}, done: Promise.resolve({ answer, costUsd: 0 }) }));
  const clock = jest.spyOn(Date, 'now');
  try {
    const session = new VoiceSession({ start: async () => handle }, {
      setRecognitionContext(provider) { context = provider; },
      async *events(): AsyncIterable<TranscriptEvent> {
        for (const [ms, text, voicedMs = 500] of turns) {
          const timestamp = 1797735434000 + ms;
          clock.mockReturnValue(timestamp);
          if (ms === 6500) expect(contextAcceptsShortKey(context(), text, '', { confident: true, plainEmpty: true })).toBe(true);
          yield { type: 'transcript.final', activation: 'programmatic', timestamp, utteranceId: String(ms), text,
            timing: { voicedMs, mode: 'command', audioMs: voicedMs + 550, silenceMs: 350, spokenAt: timestamp - voicedMs - 550,
              speechEndAt: timestamp - 550, finalizedAt: timestamp - 200, sttStartAt: timestamp - 200, sttEndAt: timestamp } };
          if (ms === -3000) expect(engineer).toHaveBeenCalledTimes(1);
          if (ms === 30000) {
            expect(handle.send.mock.calls.find(([m]) => m.content.includes('play yourself?'))?.[0].content).toContain('READY');
            launch();
            await new Promise(r => setImmediate(r));
          }
          if (ms === 140835) expect(handle.interrupt).not.toHaveBeenCalled();
          if (ms === 146000) expect(handle.interrupt).toHaveBeenCalledTimes(1);
        }
        finish();
      },
    }, undefined, { services, agent: 'operator', packs: [], initialMode: 'command',
      commands: voiceCommandExtensions().map(c => ({ ...c, source: 'test' })),
      copilot: { engineer: 'worker', runtime: { start: engineer }, lipGatedFollowUps: true } });
    await session.run(new AbortController().signal);
    expect(press.mock.calls.map(([key]) => key)).toEqual('left down right up up up left down left up left down right'.split(' '));
    expect(engineer).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); finish(); }
});

test('no lip gate: forward restart and every engineer question, including after idle', async () => {
  // Terminal order and measured durations; simulated offsets in ms.
  const replay: [number, string, number?, number?][] = [
    [0, 'can you work with the engineer to figure out how to automatically beat the game?'],
    [12000, 'yeah go ahead and start over.', 760, 2160],
    [18000, 'you can start over. you can play the game.'],
    [54000, 'has the engineer figured out how to automate it?', 1280, 2820],
    [61000, 'stop playing the game. has the engineer automated the game yet?', 2240, 4360],
    [66000, 'can you stop playing the game?'],
    [72000, 'has the engineer automated the game yet?', 1300, 2840],
    [78000, 'has the engineer automated the game yet?', 1440, 3100],
    [80000, 'the other one.'],
    [82000, 'the other one.'],
    [85000, 'is the game automated yet?'],
    [110000, 'still going?'],
    [116000, 'the engineer lives next door.'],
  ];
  let finish!: () => void;
  const done = new Promise<{answer: string; costUsd: number}>(r => finish = () => r({ answer: 'OK', costUsd: 0 }));
  const send = jest.fn().mockResolvedValue(undefined);
  const runtime = { start: async () => ({ taskId: 'operator', send, interrupt: jest.fn(), stop: jest.fn(), done,
    async *events() {
      yield { type: 'tool.started' as const, toolCallId: 'wait', name: 'waitForInput' };
    } }) };
  const clock = jest.spyOn(Date, 'now');
  try {
    const session = new VoiceSession(runtime, {
      async *events(): AsyncIterable<TranscriptEvent> {
        for (const [ms, text, voicedMs = 500, audioMs = 1500] of replay) {
          const timestamp = 1797748000000 + ms;
          clock.mockReturnValue(timestamp);
          yield { type: 'transcript.final', activation: 'programmatic', timestamp, utteranceId: String(ms), text, wakeMatched: ms === 18000,
            timing: { voicedMs, mode: 'command', audioMs, silenceMs: 350, spokenAt: timestamp - audioMs,
              speechEndAt: timestamp - 550, finalizedAt: timestamp - 200, sttStartAt: timestamp - 200, sttEndAt: timestamp } };
        }
        finish();
      },
    }, undefined, { services: createTestServices(), agent: 'operator', packs: [], initialMode: 'command',
      commands: voiceCommandExtensions().map(c => ({ ...c, source: 'test' })), copilot: { engineer: 'worker', runtime } });
    await session.run(new AbortController().signal);
    const messages = send.mock.calls.map(([m]) => m);
    const soft = messages.filter(m => m.kind === 'observation');
    expect(soft.map(m => m.id)).toEqual(['80000', '82000', '110000']);
    expect(soft[0].content).toContain('the other one.');
    expect(soft[1].metadata.addressConfidence).toBeGreaterThan(soft[0].metadata.addressConfidence);
    expect(soft[2].content).toContain('still going?');
    expect(messages.filter(m => m.kind === 'user').map(m => [m.id, m.content.split('User: ').pop().split('\n')[0]]))
      .toEqual(replay.slice(1).filter(([ms]) => ms <= 78000 || ms === 85000).map(([ms, text]) => [String(ms), text]));
  } finally { clock.mockRestore(); finish(); }
});
