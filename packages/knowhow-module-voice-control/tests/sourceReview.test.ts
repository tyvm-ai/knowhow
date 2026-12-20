import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceReview } from '../src/sourceReview';

test('reuse follows the runner import graph, not names, and fails closed on edits', () => {
  const root = mkdtempSync(join(tmpdir(), 'voice-review-'));
  const store = join(root, '.knowhow/automations');
  try {
    mkdirSync(store, { recursive: true });
    const file = join(store, 'demo.ts');
    const helper = join(store, 'helper.ts');
    writeFileSync(file, "import { value } from './helper';\nsdk.log(value);");
    writeFileSync(helper, 'export const value = 1;');
    const snapshot = () => sourceReview('demo', file, join(root, 'reviews'), store)!;
    expect(snapshot().known).toBe(false);
    snapshot().record(true);
    const warm = snapshot();
    expect(warm.known).toBe(true);
    writeFileSync(helper, 'export const value = 2;');
    expect(snapshot().known).toBe(false);
    expect(() => warm.assertCurrent()).toThrow(/changed/);
    snapshot().record(true);
    snapshot().record(false);
    expect(snapshot().known).toBe(false);
    snapshot().record(true);
    writeFileSync(file, 'sdk.log(3);');
    expect(snapshot().known).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


import { ToolsService } from '@tyvm/knowhow/sdk';
import { installVoiceTeamTools } from '../src/voiceTeamTools';
import { launchReviews } from '../src/sourceReview';

test('live wrapper learns on completion, preserves on cancellation and revokes on failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'voice-run-review-'));
  try {
    const store = join(root, '.knowhow/automations');
    mkdirSync(store, { recursive: true });
    const file = join(store, 'demo.ts');
    writeFileSync(file, 'sdk.log(1);');
    const snapshot = () => sourceReview('demo', file, join(root, 'reviews'), store)!;
    const report: any = { state: 'READY', target: 'test', targetUrl: '', checks: 'ok', missing: '', recovery: '', launch: { name: 'demo', params: {} } };
    const tools = new ToolsService();
    const agent: any = { tools };
    const summary = { name: 'demo', elapsedMs: 100, actionCount: 2, stopped: 'completed', scriptStopped: false, dryRun: false, logs: [] };
    const run = jest.fn(async () => JSON.stringify(summary));
    tools.addTools([{ type: 'function', function: { name: 'computerUseRunAutomation', description: 'run', parameters: { type: 'object', properties: {} } } }] as any);
    tools.addFunctions({ computerUseRunAutomation: run } as any);
    installVoiceTeamTools(agent, { handoff: () => report } as any);
    const launch = () => agent.tools.getFunction('computerUseRunAutomation')('demo', 1000, {});
    launchReviews.set(report, snapshot());
    await launch();
    expect(snapshot().known).toBe(true);
    summary.stopped = 'manual';
    await launch();
    expect(snapshot().known).toBe(true);
    summary.stopped = 'error';
    await launch();
    expect(snapshot().known).toBe(false);
    writeFileSync(file, 'sdk.log(2);');
    await expect(launch()).rejects.toThrow(/changed/);
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
