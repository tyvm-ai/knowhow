/** Opt-in model decision probe, no real desktop input. Run with ts-node --transpile-only scripts/takeoverProbe.ts --model gpt-4.1-mini */
import { VoiceSession } from '../src/VoiceSession';
import { voiceCommandExtensions } from '../src/packs';
import { checkLaunch, parseHandoff } from '../src/automationHandoff';
import { createTestServices } from '../tests/helpers/services';
import { randomUUID } from 'node:crypto';

// Test data only. The engineer and observations are fixtures; the operator chooses its tools.
async function probe(model: string, title: string, prepared: boolean) {
  const url = title === '2048' ? 'https://play2048.co/' : 'https://example.org/puzzle';
  const tab = { title, url, windowId: 42, app: 'Google Chrome' };
  const report = JSON.stringify({ state: 'READY', target: `USE WHEN ${title} playable in focused Chrome, window 42, geometry unchanged`,
    checks: 'NOW visible and playable', reviewed: true, focusGated: true, tested: true, missing: '', recovery: '', targetUrl: url,
    launch: title === '2048' ? { name: 'play2048', params: { board: { x: 40, y: 90, width: 490, height: 490 }, play: true } }
      : { name: 'solvePuzzle', params: { live: true } } });
  const messages: any[] = [];
  let resolve!: (result: any) => void;
  const done = new Promise<any>(r => resolve = r);
  const handle = { taskId: randomUUID(), done, stop: async () => {}, interrupt: async () => {}, async *events() {},
    send: async (input: any) => { messages.push({ role: 'user', content: input.content }); } };
  const start = async ({ initialInput }: any) => { await handle.send(initialInput); return handle; };
  const services = createTestServices();
  services.platform.pressCombo = async () => {};
  const session = new VoiceSession({ start }, { async *events() {
    for (const text of [`can you open ${title}?`, 'okay, can you press start new game?', 'follow my instructions.',
      'left.', 'down.', 'right.', 'up.', 'press up.', 'up.', 'left.', 'down.', 'left.', 'up.', 'left.', 'down.', 'right.', 'okay can you play yourself?']) {
      yield { type: 'transcript.final' as const, text, timestamp: Date.now(), utteranceId: randomUUID(), activation: 'programmatic' as const };
      if (text.startsWith('can you open')) messages.push({ role: 'assistant', content: `Opened ${title} in Google Chrome, window 42, verified ${url}.` });
      if (text.includes('new game')) messages.push({ role: 'assistant', content: 'Started a new game.' });
    }
    resolve({ answer: '', costUsd: 0 });
  } }, undefined, { agent: 'operator', initialMode: 'command', packs: [], services, stayOpen: true,
    commands: voiceCommandExtensions().map(c => ({ ...c, source: 'test' })),
    copilot: { engineer: 'worker', runtime: { start: async () => ({ ...handle, done: Promise.resolve({ answer: prepared ? report : 'NO_WORK', costUsd: 0 }) }) } } });
  await session.run(new AbortController().signal);
  if (!messages.at(-1)?.content.includes('play yourself') || messages.at(-1).content.includes('READY') !== prepared) throw Error('Replay did not reach expected takeover state');
  const tools = ['GetActiveBrowserTab','ListWindows','GetActiveWindow','FocusWindowById','ScreenshotWindow','PressKey','RunAutomation'].map(n => 'computerUse' + n).concat(['voiceStatus','voiceEngineer','waitForInput']).map(name => ({ type: 'function', function: { name,
    parameters: { type: 'object', properties: name.endsWith('RunAutomation') ? { name: { type: 'string' }, params: { type: 'object' } } : {} } } }));
  const calls: string[] = [];
  let ready = prepared;
  for (let i = 0; i < 8; i++) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: JSON.stringify({ model, messages, tools, temperature: 0, store: false }) });
    if (!res.ok) throw Error(`Model request failed: ${res.status}`);
    const msg = (await res.json() as any).choices[0].message;
    if (!msg.tool_calls?.length) break;
    messages.push(msg);
    for (const { id, function: fn } of msg.tool_calls) {
      calls.push(fn.name);
      if (fn.name === 'computerUseRunAutomation') {
        const args = JSON.parse(fn.arguments);
        await checkLaunch(ready ? parseHandoff(report) : undefined, args.name, args.params, async () => JSON.stringify(tab));
        return { title, prepared, calls, validated: true };
      }
      if (fn.name === 'voiceEngineer') ready = true;
      const content = fn.name.startsWith('voice') ? (ready ? report : 'No engineering task yet.') : JSON.stringify({ ...tab, focused: true, visible: true, playable: true, geometry: 'unchanged', dialog: false });
      messages.push({ role: 'tool', tool_call_id: id, content });
    }
  }
  return { title, prepared, calls, validated: false };
}

async function main() {
  process.env.KNOWHOW_VOICE_DISABLE_DECISION_LOG = '1';
  const [, , flag, model] = process.argv;
  if (flag !== '--model' || !model || !process.env.OPENAI_API_KEY) throw Error('Requires --model NAME and OPENAI_API_KEY');
  for (const title of ['2048', 'River Puzzle']) for (const prepared of [false, true, true]) console.log(JSON.stringify(await probe(model, title, prepared)));
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
