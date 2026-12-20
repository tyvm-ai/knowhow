/** Offline: npx ts-node --project tsconfig.json scripts/profileBench.ts <liveBench.json> ... */
import { readFileSync } from 'fs';
import { attributeTiming, BenchResult, ToolEvent } from './liveBench';

/** Stop at first launch, otherwise parking or last observation. Never charge gameplay or human confirmation. */
export function profileBench({ timeline = [], turns }: Pick<BenchResult, 'timeline' | 'turns'>) {
  const indices = new Set([...turns?.map(t => t.index) ?? [], ...timeline.map(e => e.turn ?? 1)]);
  return Array.from(indices, index => {
    const turn = turns?.find(t => t.index === index);
    const rows = timeline.filter(e => (e.turn ?? 1) === index).sort((a, b) => a.ms - b.ms);
    const launchMs = rows.find(e => e.event === 'task tool.started computerUseRunAutomation')?.ms;
    const parkedMs = rows.find(e => e.event === 'task tool.started waitForInput')?.ms;
    const endMs = launchMs ?? parkedMs ?? rows.at(-1)?.ms ?? 0;
    const tools: ToolEvent[] = [];
    const milestones = rows.filter(({ ms, event }) => {
      if (ms > endMs) return false;
      const m = event.match(/^(task|engineer) tool\.(started|completed) (\w+)$/);
      if (!m) return /^(shortcut |engineer [A-Z])/.test(event);
      if (m[3] !== 'waitForInput' && m[3] !== 'computerUseRunAutomation') {
        tools.push({ ms, source: m[1], phase: m[2] as ToolEvent['phase'], tool: m[3] });
      }
      return false;
    });
    const calls = tools.filter(t => t.phase === 'started');
    const keys = calls.filter(t => t.source === 'task' && t.tool === 'computerUsePressKey');
    const readyMs = milestones.find(e => e.event === 'engineer READY')?.ms;
    const timing = attributeTiming(tools, endMs);
    return {
      index, prompt: turn?.prompt, replyMs: turn?.replyMs, parkedMs, endMs,
      firstKeyCallMs: keys[0]?.ms, manualKeyCalls: keys.length,
      firstWriteMs: calls.find(t => t.tool === 'computerUseWriteAutomation')?.ms,
      firstTestMs: calls.find(t => t.tool === 'computerUseTestAutomation')?.ms,
      readyMs, launchMs, readyToLaunchMs: readyMs != null && launchMs != null ? launchMs - readyMs : undefined,
      timing, outsideLoggedToolsMs: endMs - (timing?.toolMs ?? 0), milestones, calls,
    };
  });
}

if (require.main === module) {
  for (const path of process.argv.slice(2)) {
    const result: BenchResult = JSON.parse(readFileSync(path, 'utf8'));
    console.log(JSON.stringify({ path, verdict: result.verdict, phases: profileBench(result) }));
  }
}
