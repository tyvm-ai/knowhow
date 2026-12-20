import { ToolsService } from '@tyvm/knowhow/sdk';
import { KnowhowAgentRuntime } from '../src/command';

test('only copilot roles are scoped; manual operator delegation starts an independent engineer', async () => {
  const shared = new ToolsService();
  const roles: any[] = [];
  const runtime = new KnowhowAgentRuntime({
    startInteractive: async (name, options) => {
      const agent = { tools: shared };
      options.configure(agent);
      roles.push({ ...options, tools: agent.tools });
      return { taskId: name };
    },
  } as any);
  const initialInput = { kind: 'user' as const, timestamp: 0, id: '1', content: 'play here' };
  await runtime.start({ agent: 'operator', initialInput, controls: {
    engineer: async () => (await runtime.start({ agent: 'engineer', engineer: true, initialInput })).taskId,
    fast: jest.fn(), commands: jest.fn(), status: jest.fn(), cancel: jest.fn(),
  } });
  const operator = roles[0];
  await operator.tools.getFunction('voiceEngineer')({ request: 'build a separate adapter' });
  await runtime.start({ agent: 'ordinary', initialInput });
  const [, engineer, ordinary] = roles;
  expect(operator.toolAllowlist).toEqual(expect.arrayContaining(['voiceEngineer', 'computerUseRunAutomation', 'waitForInput']));
  for (const name of ['execCommand', 'readFile', 'computerUseListAutomations', 'computerUseTestAutomation', 'computerUseWriteAutomation', 'executeScript']) {
    expect(operator.toolAllowlist).not.toContain(name);
  }
  expect(engineer.inheritToolAllowlist).toBe(false);
  expect(engineer.toolAllowlist).toEqual(expect.arrayContaining(['readFile', 'computerUseListAutomations', 'computerUseTestAutomation', 'computerUseWriteAutomation']));
  for (const name of ['execCommand', 'computerUseRunAutomation', 'computerUseClickAt', 'computerUseScreenshotWindow', 'computerUseNavigateActiveBrowser']) {
    expect(engineer.toolAllowlist).not.toContain(name);
  }
  expect(engineer.tools.getFunction('voiceEngineer')).toBeUndefined();
  expect(ordinary.tools).toBe(shared);
  expect(ordinary.toolAllowlist).toBeUndefined();
});
