import { watchRun } from '../src/performanceReview';
import { VoiceEngineer } from '../src/voiceTeam';

const point = { elapsedMs: 15000, pausedMs: 0, actions: 45, activeActionsPerSec: 3,
  suppressed: 0, idleMs: 100, captureModes: ['polling-fallback'] };

afterEach(() => { jest.useRealTimers(); });

it('reviews a running invocation and its final counters without exposing params or logs', async () => {
  jest.useFakeTimers();
  const notify = jest.fn();
  const summary = { stopped: 'duration', logs: ['secret'] };
  const run = watchRun(async (_, __, ___, ctx) => {
    ctx.observePerformance(() => point);
    await new Promise(resolve => setTimeout(resolve, 46000));
    return summary;
  }, ['example', 46000, { capture: 'stream', password: 'secret' }], notify);
  jest.advanceTimersByTime(45000);
  expect(notify).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(1000);
  expect(await run).toBe(summary);
  expect(notify.mock.calls[1][0]).toMatchObject({ outcome: 'duration', requestedCapture: 'stream', samples: [point, point, point, point] });
  expect(JSON.stringify(notify.mock.calls)).not.toContain('secret');
  expect(jest.getTimerCount()).toBe(0);
});

it('keeps advisory feedback separate from launch approval', async () => {
  const report = jest.fn();
  const start = jest.fn(async () => ({ taskId: 'test', events: async function* () {}, done: Promise.resolve({ answer: 'Check capture permissions.' }) }));
  const engineer = new VoiceEngineer({ agent: 'test', runtime: { start } as any, report });
  const ready = { state: 'READY', launch: { name: 'example' } };
  (engineer as any).result = ready;
  engineer.review({ name: 'example', samples: [point] });
  expect(engineer.handoff()).toBe(ready);
  await new Promise(resolve => setImmediate(resolve));
  expect(report).toHaveBeenCalledWith(expect.stringContaining('Performance advice only'));
  expect(engineer.handoff()).toBe(ready);
});
