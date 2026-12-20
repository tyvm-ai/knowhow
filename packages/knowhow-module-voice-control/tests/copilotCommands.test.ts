import { VoiceSession } from '../src/VoiceSession';
import { voiceCommandExtensions } from '../src/packs';
import type { TranscriptEvent, VoiceAgentRuntime } from '../src/types';
import { createTestServices } from './helpers/services';

const commands = voiceCommandExtensions().map(c => ({ ...c, source: 'test' }));
const final = (text: string): TranscriptEvent => ({ type: 'transcript.final', text, utteranceId: text,
  timestamp: Date.now(), activation: 'programmatic' });

test('follow my instructions routes individual and grouped arrow keys without starting an agent', async () => {
  const services = createTestServices();
  const press = services.platform.pressCombo = jest.fn(async (_key: string) => {});
  const start = jest.fn();
  const session = new VoiceSession({ start }, {
    async *events() {
      yield final('Follow my instructions.');
      yield final('Left, right, up, down.');
      yield final('Down.');
      yield final('Agent mode.');
    },
  }, undefined, { services, agent: 'test', packs: [], initialMode: 'agent', commands,
    copilot: { engineer: 'worker', runtime: { start } } });
  await session.run(new AbortController().signal);
  expect(start).not.toHaveBeenCalled();
  expect(press.mock.calls.map(args => args[0])).toEqual(['left', 'right', 'up', 'down', 'down']);
});

test('agent can find and use real window patterns; rejects chains and surfaces action failures', async () => {
  const services = createTestServices();
  const bounds = { x: 0, y: 0, width: 1000, height: 800 };
  services.platform.listMonitors = async () => [{ index: 1, id: 1, bounds },
    { index: 2, id: 2, bounds: { ...bounds, x: 1000 } }];
  services.platform.frontWindow = jest.fn(async () => ({ app: 'Google Chrome', bounds }));
  const move = services.platform.setWindowBounds = jest.fn(async () => {});
  const start = jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => ({
    taskId: 'test', done: Promise.resolve({ answer: 'OK', costUsd: 0 }), send: jest.fn(),
    stop: jest.fn(), interrupt: jest.fn(), async *events() {},
  }));
  const session = new VoiceSession({ start }, {
    async *events() {
      yield final('could you move chrome for me');
      const { controls, initialInput } = start.mock.calls[0][0];
      expect(initialInput.content).toContain('voiceFast');
      expect(controls!.commands('move monitor', 0)).toContain('move {app:app}');
      expect(await controls!.fast('move chrome to monitor right')).toContain('Dispatched');
      expect(services.platform.frontWindow).toHaveBeenCalledWith('Google Chrome');
      expect(move).toHaveBeenCalledWith(expect.anything(), { ...bounds, x: 1000 });
      expect(await controls!.fast('snap left then snap right')).toContain('Not an exact');
      expect(move).toHaveBeenCalledTimes(1);
      move.mockRejectedValueOnce(new Error('access denied'));
      expect(await controls!.fast('snap chrome monitor right full')).toContain('access denied');
    },
  }, undefined, { services, agent: 'test', packs: [], initialMode: 'command', commands,
    copilot: { engineer: 'worker', runtime: { start } } });
  await session.run(new AbortController().signal);
  expect(move).toHaveBeenCalledTimes(2);
});


test('moving 2048 and playing manually stay local; an ambiguous takeover reaches only copilot', async () => {
  const services = createTestServices();
  const bounds = { x: 0, y: 0, width: 900, height: 600 };
  services.platform.listMonitors = async () => [{ index: 1, id: 1, bounds },
    { index: 2, id: 2, bounds: { ...bounds, x: 900 } }];
  services.platform.frontWindow = async () => ({ app: 'Google Chrome', title: '2048 • Play the Free Online Game', bounds });
  const move = services.platform.setWindowBounds = jest.fn(async () => {});
  const answer = JSON.stringify({
    state: 'READY', target: 'Chrome', targetUrl: 'https://play2048.co/', checks: 'verified', missing: '', recovery: '',
    launch: { name: 'play2048', params: { play: true, board: bounds, fast: true, capture: 'stream' } },
    tested: true, focusGated: true, reviewed: true,
  });
  const start = jest.fn(async (_: Parameters<VoiceAgentRuntime['start']>[0]) => ({
    taskId: 'demo', done: Promise.resolve({ answer: _.engineer ? answer : 'OK', costUsd: 0 }), send: jest.fn(),
    stop: jest.fn(), interrupt: jest.fn(), async *events() {},
  }));
  const session = new VoiceSession({ start }, {
    async *events() {
      yield final('Move 2048 to the right monitor.');
      expect(move).toHaveBeenCalledWith(expect.anything(), { ...bounds, x: 900 });
      yield final('Move this window to the left monitor.');
      expect(move).toHaveBeenCalledTimes(2);
      expect(start).not.toHaveBeenCalled();
      yield final('Follow my instructions');
      yield final('Left, right');
      expect(start).not.toHaveBeenCalled();
      yield final('Can you play the game yourself?');
    },
  }, undefined, { services, agent: 'player', packs: [], initialMode: 'command', commands,
    copilot: { engineer: 'worker', runtime: { start } } });
  await session.run(new AbortController().signal);
  expect(start.mock.calls.map(([request]) => request.agent)).toEqual(['player']);
});


test('visible title focus by ID, missing and duplicate titles, and spoken variants stay local', async () => {
  const services = createTestServices();
  const bounds = { x: 0, y: 0, width: 900, height: 600 };
  services.platform.listMonitors = async () => [{ index: 1, id: 1, bounds },
    { index: 2, id: 2, bounds: { ...bounds, x: -900 } }];
  const game = { id: 42, app: 'Google Chrome', title: '2048 - Google Chrome', bounds };
  const other = { ...game, id: 1, title: 'Other' };
  let front = other;
  let windows = [other];
  const focus = jest.fn(async (id: number) => { front = game; return id === game.id; });
  Object.assign(services, { computer: { listWindows: async () => windows, focusWindowById: focus } });
  services.platform.frontWindow = async () => front;
  const move = services.platform.setWindowBounds = jest.fn(async () => {});
  const start = jest.fn();
  const session = new VoiceSession({ start }, { async *events() {
    yield final('Move 2048 to the left monitor');
    windows = [game, { ...game, id: 44 }];
    yield final('Move 20 48 to the right monitor');
    expect(focus).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    windows = [other, game];
    yield { ...final('Move twenty forty eight to the right screen'), atLimit: true };
    expect(focus).toHaveBeenCalledWith(42);
    yield final('Move two thousand and forty eight to the left monitor');
    yield final('Move Chrome to the right monitor');
    yield final('Move it to the other monitor');
    yield final('Move to the right monitor');
  } }, undefined, { services, agent: 'test', packs: [], initialMode: 'command', commands,
    copilot: { engineer: 'worker', runtime: { start } } });
  await session.run(new AbortController().signal);
  expect(move).toHaveBeenCalledTimes(5);
  expect(start).not.toHaveBeenCalled();
});
