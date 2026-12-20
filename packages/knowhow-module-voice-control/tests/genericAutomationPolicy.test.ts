import { ToolsService } from '@tyvm/knowhow/sdk';
import { AutomationPolicy, findAutomationPolicy, registerAutomationPolicy, unregisterAutomationPolicy } from '../src/automationPolicy';
import { checkLaunch, parseHandoff } from '../src/automationHandoff';
import { watchRun } from '../src/performanceReview';
import { automationTelemetry, installVoiceTeamTools } from '../src/voiceTeamTools';
import { play2048Policy } from '../src/play2048Policy';

const sample = { elapsedMs: 100, pausedMs: 0, actions: 3, suppressed: 0, idleMs: 0, captureModes: [], activeActionsPerSec: 1 };
const readyFor = (name: string, params: any = {}, targetUrl = '') => JSON.stringify({ state: 'READY', target: 'Some App', targetUrl, checks: 'ok',
  missing: '', recovery: '', launch: { name, params }, reviewed: true, focusGated: true, tested: true });
const summary = (over: any = {}) => ({ name: 'widget', dryRun: false, stopped: 'completed', elapsedMs: 10, actionCount: 2,
  logs: [{ data: { stop: 'done', score: 5 } }], ...over });

// A neutral fixture policy proves the runtime is adapter-agnostic.
const widgetPolicy: AutomationPolicy = {
  id: 'widget', names: ['widget'],
  validateLaunch: ({ params }) => params.ok === true ? undefined : 'widget needs ok',
  ignoredParams: ['budget'],
  createProgress: () => { let best = -1; return { observe: ({ data }: any) => { if (Number.isFinite(data?.score)) best = Math.max(best, data.score); },
    get value() { return best < 0 ? undefined : { best }; } }; },
  classifyOutcome: (d, p) => d?.stop === 'done' && p?.value ? 'finished' : undefined,
  telemetryExtras: (_l, end) => ({ score: end?.score, absent: undefined }),
  reviewHint: 'widget hint',
};

describe('generic runtime without registered policies', () => {
  it('has no adapter knowledge in generic code paths', () => {
    expect(parseHandoff(readyFor('anything', { a: 1 }), []).state).toBe('READY');
    expect(findAutomationPolicy('widget', [])).toBeUndefined();
  });

  it('keeps generic safety: not-READY, params and tab checks', async () => {
    const report = parseHandoff(readyFor('anything', { a: 1 }, 'https://example.org/'), []);
    await expect(checkLaunch(undefined, 'anything', {}, async () => '{}', [])).rejects.toThrow('READY');
    await expect(checkLaunch(report, 'anything', { a: 2 }, async () => '{}', [])).rejects.toThrow('params');
    await expect(checkLaunch(report, 'anything', { a: 1 }, async () => JSON.stringify({ url: 'https://other.org/' }), [])).rejects.toThrow('TARGET_MISMATCH');
    await expect(checkLaunch(report, 'anything', { a: 1 }, async () => JSON.stringify({ url: 'https://example.org/' }), [])).resolves.toBeUndefined();
  });

  it('does not ignore maxMoves for unregistered names', async () => {
    const report = parseHandoff(readyFor('anything', { maxMoves: 1 }), []);
    await expect(checkLaunch(report, 'anything', { maxMoves: 2 }, async () => '{}', [])).rejects.toThrow('params');
  });

  it('telemetry is generic: no board fields', () => {
    expect(automationTelemetry(summary({ name: 'anything' }), 'anything', [])).toEqual({ name: 'anything', dryRun: false, elapsedMs: 10, actionCount: 2, stop: 'done' });
  });
});

describe('policy hooks', () => {
  const policies = [widgetPolicy];
  it('validates READY via policy', () => {
    expect(parseHandoff(readyFor('widget', {}), policies)).toMatchObject({ state: 'FAILED', missing: expect.stringContaining('widget needs ok') });
    expect(parseHandoff(readyFor('widget', { ok: true }), policies).state).toBe('READY');
  });

  it('ignores policy-declared params only', async () => {
    const report = parseHandoff(readyFor('widget', { ok: true, budget: 1 }), policies);
    await expect(checkLaunch(report, 'widget', { ok: true, budget: 9 }, async () => '{}', policies)).resolves.toBeUndefined();
    await expect(checkLaunch(report, 'widget', { ok: false, budget: 1 }, async () => '{}', policies)).rejects.toThrow('params');
  });

  it('adds sanitized extras to telemetry and fails closed generically', () => {
    expect(automationTelemetry(summary(), 'widget', policies)).toEqual({ name: 'widget', dryRun: false, elapsedMs: 10, actionCount: 2, stop: 'done', score: 5 });
    expect(automationTelemetry(summary({ dryRun: true }), 'widget', policies)).toBeUndefined();
    expect(automationTelemetry(summary({ name: 'x' }), 'widget', policies)).toBeUndefined();
  });

  it('a throwing extras hook never breaks telemetry', () => {
    const bad = { ...widgetPolicy, telemetryExtras: () => { throw Error('x'); } };
    expect(automationTelemetry(summary(), 'widget', [bad])).toMatchObject({ name: 'widget', stop: 'done' });
  });

  it('watchRun uses policy progress and outcome classification', async () => {
    const notify = jest.fn(), trace = jest.fn();
    const run = async (_n: any, _d: any, _p: any, ctx: any) => {
      ctx.observePerformance(() => sample);
      const last = { t: 5, data: { stop: 'done', score: 7 } };
      ctx.onLog(last);
      return { stopped: 'manual', scriptStopped: true, logs: [last] };
    };
    await watchRun(run, ['widget'], notify, undefined, trace, policies);
    expect(notify.mock.calls[0][0].outcome).toBe('finished');
    expect(trace.mock.calls[0][0]).toContain('"best":7');
  });

  it('watchRun without a policy has no progress and keeps generic outcomes', async () => {
    const notify = jest.fn(), trace = jest.fn();
    const run = async (_n: any, _d: any, _p: any, ctx: any) => {
      ctx.observePerformance(() => sample);
      return { stopped: 'manual', scriptStopped: true, logs: [{ data: { stop: 'game-over-no-legal-move' } }] };
    };
    await watchRun(run, ['unknown'], notify, undefined, trace, []);
    expect(notify.mock.calls[0][0].outcome).toBe('script');
    expect(trace.mock.calls[0][0]).not.toContain('progress');
  });

  it('registry registration is replaceable and exact-name', () => {
    registerAutomationPolicy(widgetPolicy);
    try {
      expect(findAutomationPolicy('widget')).toBe(widgetPolicy);
      expect(findAutomationPolicy('widgetCopy')).toBeUndefined();
      expect(findAutomationPolicy('play2048')).toBe(play2048Policy);
    } finally { unregisterAutomationPolicy('widget'); }
    expect(findAutomationPolicy('widget')).toBeUndefined();
  });

  it('installVoiceTeamTools honors controls.policies for launch wrapper and trace', async () => {
    const trace = jest.fn(), raw = JSON.stringify(summary());
    const shared = new ToolsService();
    shared.addFunctions({ computerUseRunAutomation: async () => raw, computerUseGetActiveBrowserTab: async () => '{}' } as any);
    const agent: any = { tools: shared };
    installVoiceTeamTools(agent, { trace, policies, handoff: () => parseHandoff(readyFor('widget', { ok: true, budget: 1 }), policies),
      fast: jest.fn(), commands: jest.fn(), engineer: jest.fn(), status: jest.fn(), cancel: jest.fn() });
    const launch = agent.tools.getFunction('computerUseRunAutomation');
    await expect(launch('widget', 1000, { ok: true, budget: 5 })).resolves.toBe(raw);
    expect(trace).toHaveBeenCalledWith(expect.stringContaining('"score":5'));
  });
});
