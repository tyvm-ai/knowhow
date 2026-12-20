import { boardProgress, watchRun } from '../src/performanceReview';
import { is2048Adapter } from '../src/automationHandoff';

const board = (tile: number) => [tile, 2, ...Array(14).fill(0)];
it('records only observed maxima and ignores malformed or out-of-order data', () => {
  const p = boardProgress();
  p.observe({ t: 10, data: { n: 0, board: board(2) } });
  p.observe({ t: 30, data: { n: 1, board: board(7) } });
  p.observe({ t: 8, data: { n: 1, board: board(2048) } });
  p.observe({ t: 40, data: { n: 2, board: board(8) } });
  expect(p.value?.milestones).toEqual([{ tile: 2, moves: 0, elapsedMs: 10, deltaMs: 10 },
    { tile: 8, moves: 2, elapsedMs: 40, deltaMs: 30 }]);
  expect(is2048Adapter('play2048StreamCopy')).toBe(false);
});

it.each([['manual', true, 'lost'], ['duration', false, 'duration'], ['manual', false, 'manual'], ['error', false, 'error']] as const)(
  'preserves partial progress for %s scriptStopped=%s', async (stopped, scriptStopped, outcome) => {
    const notify = jest.fn(); const trace = jest.fn();
    const run = jest.fn(async (_name, _duration, _params, ctx) => {
      ctx.observePerformance(() => ({ elapsedMs: 500, captureModes: [] }));
      const last = { t: 250, data: { stop: 'game-over-no-legal-move', moves: 10, cur: board(64) } };
      ctx.onLog(last);
      return { stopped, scriptStopped, logs: [last] };
    });
    await watchRun(run, ['play2048Stream'], notify, undefined, trace);
    expect(run).toHaveBeenCalledTimes(1);
    expect(trace.mock.calls[0][0]).toContain('"peak":64');
    if (outcome === 'manual') expect(notify).not.toHaveBeenCalled();
    else expect(notify.mock.calls[0][0].outcome).toBe(outcome);
  });
