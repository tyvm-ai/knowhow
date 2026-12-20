import { VoiceSession } from '../src/VoiceSession';
import { voiceCommandExtensions } from '../src/packs';
import { localAcknowledgement, manualDirectionalMinVoicedMs, stripManualLeadIn } from '../src/localAcknowledgement';
import type { PlaybackHandle, TranscriptEvent, VoiceAgentRuntime } from '../src/types';
import { createTestServices } from './helpers/services';

const commands = voiceCommandExtensions().map(c => ({ ...c, source: 'test' }));
const say = (text: string, voicedMs = 500): Extract<TranscriptEvent, { type: 'transcript.final' }> => ({
  type: 'transcript.final', text, utteranceId: text, timestamp: Date.now(), activation: 'programmatic',
  timing: { voicedMs, audioMs: 900, silenceMs: 350, mode: 'command', spokenAt: 0,
    speechEndAt: 550, finalizedAt: 900, sttStartAt: 901, sttEndAt: 1200 },
});
const runtime = () => jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => ({
  taskId: 'test', done: Promise.resolve({ answer: 'OK', costUsd: 0 }), send: jest.fn(),
  stop: jest.fn(), interrupt: jest.fn(), async *events() {},
}));

async function play(turns: TranscriptEvent[], opts: { engineer?: boolean; bias?: boolean } = {}) {
  const { engineer = true, bias = true } = opts;
  const services = createTestServices();
  const press = services.platform.pressCombo = jest.fn(async (_key: string) => {});
  const start = runtime(), spoken: string[] = [], show = jest.fn();
  const speech = { play: jest.fn(async (text: string) => {
    spoken.push(text);
    return { done: Promise.resolve(), stop: jest.fn(async () => ({ text, elapsedMs: 0 })) } as unknown as PlaybackHandle;
  }) };
  const session = new VoiceSession({ start }, { async *events() {
    if (bias) yield say('Follow my instructions.');
    yield* turns;
  } }, speech as any, { services, agent: 'test', packs: [], initialMode: 'command', commands,
    replyCanvas: { show, status: jest.fn() } as any,
    ...(engineer ? { copilot: { engineer: 'worker', runtime: { start: runtime() }, lipGatedFollowUps: true } } : {}) });
  await session.run(new AbortController().signal);
  return { keys: press.mock.calls.map(([k]) => k), agentStarts: start.mock.calls.length, spoken, show };
}

describe('localAcknowledgement helper', () => {
  test.each([
    ['are you following my instructions', /following/], ['are you following', /following/],
    ['are you still following my instructions', /following/], ['hello', /here/],
    ['hello there', /here/], ['still listening', /listening/], ['are you still listening', /listening/],
    ['did you hear me', /heard/], ['okay are you following my instructions', /following/],
  ])('acknowledges %s', (text, re) => expect(localAcknowledgement(text)).toMatch(re));

  test.each(['hello down', 'hello can you play the game yourself', 'are you following my instructions and play',
    'did you hear me click', 'down', 'still listening to music', 'stop following my instructions', ''])(
    'ignores %s', text => expect(localAcknowledgement(text)).toBeUndefined());

  it('strips lead-ins only for key detection and gates directional runs only in manual mode', () => {
    expect(stripManualLeadIn('hello down')).toBe('down');
    expect(stripManualLeadIn('hello')).toBe('hello');
    expect(manualDirectionalMinVoicedMs(true, 'up left')).toBe(80);
    expect(manualDirectionalMinVoicedMs(false, 'up')).toBeUndefined();
    expect(manualDirectionalMinVoicedMs(true, 'copy')).toBeUndefined();
    expect(manualDirectionalMinVoicedMs(true, 'a')).toBeUndefined();
  });
});

describe('P0 manual directional voiced gate (80ms)', () => {
  test('80ms arrow fires in manual mode, 79ms does not', async () => {
    const r = await play([say('Down.', 80), say('Left.', 79)]);
    expect(r.keys).toEqual(['down']);
  });
  test('without manual hint the gate stays at 100ms', async () => {
    const r = await play([say('Down.', 80), say('Down.', 100)], { bias: false });
    expect(r.keys).toEqual(['down']);
  });
  test('non-directional commands keep the normal gate in manual mode', async () => {
    const r = await play([say('Copy.', 80), say('Select all.', 199)]);
    expect(r.keys).toEqual([]);
  });
  test('bare game buttons are not lowered to 80ms', async () => {
    const r = await play([say('B.', 80), say('B.', 100)]);
    expect(r.keys).toEqual(['b']);
  });
});

describe('P1 local acknowledgements', () => {
  test.each(['Are you following my instructions?', 'Are you following me?', 'Hello?', 'Still listening?',
    'Did you hear me?'])('%s is answered locally', async text => {
    const r = await play([say(text)]);
    expect(r.spoken).toHaveLength(1);
    expect(r.show).toHaveBeenCalledWith(r.spoken[0], expect.anything());
    expect(r.agentStarts).toBe(0);
    expect(r.keys).toEqual([]);
  });

  test('works for the non-copilot command session too', async () => {
    const r = await play([say('Hello?')], { engineer: false });
    expect(r.spoken).toHaveLength(1);
    expect(r.agentStarts).toBe(0);
  });

  test('requires manual control: no reply outside it', async () => {
    const r = await play([say('Hello?'), say('Did you hear me?')], { bias: false });
    expect(r.spoken).toEqual([]);
  });

  test('too-short audio and rapid repeats are not spoken', async () => {
    const r = await play([say('Hello?', 100), say('Hello?'), say('Hello?')]);
    expect(r.spoken).toHaveLength(1);
    expect(r.keys).toEqual([]);
  });

  test("'hello? down?' still moves and is not acknowledged", async () => {
    const r = await play([say('Hello? Down?', 120)]);
    expect(r.keys).toEqual(['down']);
    expect(r.spoken).toEqual([]);
    expect(r.agentStarts).toBe(0);
  });

  test("'hello? down?' respects the 80ms gate", async () => {
    expect((await play([say('Hello? Down?', 80)])).keys).toEqual(['down']);
    expect((await play([say('Hello? Down?', 60)])).keys).toEqual([]);
  });

  test('check-in with a request attached is not swallowed locally', async () => {
    const r = await play([say('Hello? Can you play the game yourself?')]);
    expect(r.spoken).toEqual([]);
    expect(r.agentStarts).toBe(1); // existing hand-off path
  });
});
