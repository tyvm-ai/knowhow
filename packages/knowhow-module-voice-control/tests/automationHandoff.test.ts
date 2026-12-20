import { ToolsService } from '@tyvm/knowhow/sdk';
import { parseHandoff } from '../src/automationHandoff';
import { gameUrl } from '../src/play2048Policy';
import { installVoiceTeamTools } from '../src/voiceTeamTools';
import { VoiceEngineer } from '../src/voiceTeam';

const params = { play: true, board: { x: -100, y: 25, width: 490, height: 490 }, capture: 'stream', fast: true };
const ready = { state: 'READY', target: 'Chrome', targetUrl: gameUrl, checks: 'verified board', missing: '', recovery: '',
  launch: { name: 'play2048', params }, reviewed: true, focusGated: true, tested: true };

test.each([{ tested: false }, { missing: 'verification' }, { targetUrl: 'https://example.org/' }, { launch: null }])('incomplete handoff fails closed: %j', change => {
  expect(parseHandoff(JSON.stringify({ ...ready, ...change })).state).toBe('FAILED');
});

test('mismatch is retried rather than cached as success', async () => {
  const answer = JSON.stringify({ ...ready, state: 'TARGET_MISMATCH', recovery: 'Open the right tab' });
  const start = jest.fn(async () => ({ done: Promise.resolve({ answer }), async *events() {} }));
  const worker = new VoiceEngineer({ agent: 'slow', runtime: { start: start as any }, report: jest.fn() });
  worker.prepare('2048', 'open', true);
  await new Promise(resolve => setImmediate(resolve));
  expect(worker.handoff()).toMatchObject({ state: 'TARGET_MISMATCH', launch: null });
  worker.prepare('2048', 'try again', true);
  expect(start).toHaveBeenCalledTimes(2);
});

test('only operator launches matching verified automation and tab; shared tools unchanged', async () => {
  const shared = new ToolsService(), run = jest.fn(async () => 'started');
  let url = 'https://example.org/', result = parseHandoff('invalid');
  shared.addFunctions({ computerUseRunAutomation: run, computerUseGetActiveBrowserTab: async () => JSON.stringify({ url }) });
  const agent: any = { tools: shared };
  installVoiceTeamTools(agent, { handoff: () => result, fast: jest.fn(), commands: jest.fn(), engineer: jest.fn(), status: jest.fn(), cancel: jest.fn() });
  const launch = agent.tools.getFunction('computerUseRunAutomation');
  await expect(launch('play2048', 1000, params)).rejects.toThrow('READY');
  result = parseHandoff(JSON.stringify(ready));
  await expect(launch('play2048', 1000, params)).rejects.toThrow('TARGET_MISMATCH');
  url = gameUrl;
  await expect(launch('play2048', 1000, { ...params, board: {} })).rejects.toThrow('params');
  expect(run).not.toHaveBeenCalled();
  await expect(launch('play2048', 1000, { ...params, maxMoves: 1500 })).resolves.toBe('started');
  expect(run).toHaveBeenCalledTimes(1);
  await expect(shared.getFunction('computerUseRunAutomation')('other')).resolves.toBe('started');
});


test('manual preparation is read-only and permits explicit follow-up on the same task', async () => {
  const send = jest.fn(), stop = jest.fn();
  const start = jest.fn(async (_options: any) => ({ send, stop, done: new Promise(() => {}), async *events() {} }));
  const worker = new VoiceEngineer({ agent: 'slow', runtime: { start: start as any }, report: jest.fn() });
  worker.prepare('puzzle', 'manual play', true);
  const prompt = start.mock.calls[0][0].initialInput.content;
  expect(prompt).toContain('Read-only preparation only. Never build or edit');
  expect(prompt).not.toContain('2048');
  expect(prompt).toContain('Never focus, click, type, navigate, or run live input');
  expect(prompt).toContain('separately named focus-gated adapter with @targetUrl');
  const request = 'Build a separate adapter for https://example.org/game';
  await worker.request(request, '');
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: request }));
  expect(start).toHaveBeenCalledTimes(1);
  await worker.cancel();
});

import { BaseAgent } from '@tyvm/knowhow/sdk';
import { LazyToolsService } from '@tyvm/knowhow/ts_build/src/services/LazyToolsService';
import { operatorTools, engineerTools } from '../src/voiceRoleTools';

test('SDK lazy dispatch enforces the scoped launch wrapper and role permissions', async () => {
  class Role extends BaseAgent {
    name = 'role'; description = 'test';
    async getInitialMessages() { return []; }
    dispatch(name: string, args = {}) {
      return this.processToolMessages({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } } as any);
    }
  }
  const shared = new LazyToolsService(), run = jest.fn(async () => 'ok'), denied = jest.fn();
  let url = 'https://example.org/';
  const functions = { computerUseRunAutomation: run, computerUseGetActiveBrowserTab: async () => JSON.stringify({ url }), execCommand: denied, readFile: denied, computerUseClickAt: denied };
  shared.addTools(Object.keys(functions).map(name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', positional: true, usesContext: true, properties: { name: { type: 'string' }, maxDurationMs: { type: 'number' }, params: { type: 'object' } } } } })) as any);
  shared.addFunctions(functions);
  const agent = new Role({ Tools: shared, Events: { setListener() {}, emit() {}, on() {} } } as any);
  agent.setModel('m'); agent.setClient({} as any);
  installVoiceTeamTools(agent, { handoff: () => parseHandoff(JSON.stringify(ready)), fast: jest.fn(), commands: jest.fn(), engineer: jest.fn(), status: jest.fn(), cancel: jest.fn() });
  const tools = (agent as any).tools;
  tools.enableTools(['*']);
  expect(tools.getTool('voiceEngineer')).toBeTruthy();
  expect(shared.getTool('voiceEngineer')).toBeFalsy();
  agent.setToolAllowlist(operatorTools);
  const args = { name: 'play2048', maxDurationMs: 1000, params };
  await agent.dispatch('execCommand'); await agent.dispatch('readFile');
  await agent.dispatch('computerUseRunAutomation', args);
  expect(run).not.toHaveBeenCalled();
  url = gameUrl;
  const result = await agent.dispatch('computerUseRunAutomation', args);
  expect(JSON.stringify(result)).toContain('ok');
  agent.setToolAllowlist(engineerTools);
  await agent.dispatch('computerUseClickAt'); await agent.dispatch('computerUseRunAutomation', args);
  expect(denied).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(1);
});



test.each([
  ['{', 'malformed JSON'],
  [' '.repeat(3501), '3500'],
  ['{}', 'missing or invalid'],
  [JSON.stringify({ ...ready, reviewed: false }), 'unconfirmed: reviewed'],
  [JSON.stringify({ ...ready, launch: { name: 'play2048', params: {} } }), 'incompatible play2048'],
])('rejection is actionable but never authorizes launch (case %#)', (answer, reason) => {
  expect(parseHandoff(answer)).toMatchObject({ state: 'FAILED', launch: null, missing: expect.stringContaining(reason) });
});
