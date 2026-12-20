import { ToolsService } from '@tyvm/knowhow/sdk';
import { ReplyCanvas, placeReply } from '../src/replyCanvas';
import { defaultLayout, updateLayout } from '../src/replyLayout';
import { installVoiceTeamTools, VoiceTeamControls } from '../src/voiceTeamTools';

test('layout tool is canvas-specific and updates the live card, badge and subsequent replies', async () => {
  jest.useFakeTimers();
  try {
    const overlay = { mountLayer: jest.fn(), unmountLayer: jest.fn() };
    const canvas = new ReplyCanvas(() => overlay, jest.fn());
    const controls: VoiceTeamControls = {
      fast: jest.fn(), commands: jest.fn(), engineer: jest.fn(), status: jest.fn(), cancel: jest.fn(),
    };
    const tools = new ToolsService();
    const other = { tools }, agent = { tools };
    installVoiceTeamTools(other, controls);
    installVoiceTeamTools(agent, { ...controls, layout: args => canvas.configure(args) });
    expect(other.tools.getToolNames()).not.toContain('voiceReplyLayout');
    const point = { x: -400, y: 150, monitor: { x: -900, y: 100, width: 900, height: 600 } };
    canvas.status('Listening', () => point);
    canvas.show('hello', point);
    await jest.advanceTimersByTimeAsync(1);
    const changes = { position: 'bottom-right', width: 400, height: 200, offsetX: -10, fontSize: 24, durationSeconds: 2 };
    await (agent.tools as any).callTool({ id: '1', type: 'function', function: {
      name: 'voiceReplyLayout', arguments: JSON.stringify(changes),
    } }, agent.tools.getToolNames());
    await jest.advanceTimersByTimeAsync(1);
    expect(overlay.mountLayer.mock.calls[2][0]).toMatchObject({ x: -426, y: 450 });
    expect(overlay.mountLayer.mock.calls[3][0]).toMatchObject({ x: -426, y: 484, html: expect.stringContaining('24px/33px') });
    canvas.show('again', point);
    await jest.advanceTimersByTimeAsync(2001);
    expect(overlay.mountLayer.mock.calls[4][0].x).toBe(-426);
    expect(overlay.unmountLayer).toHaveBeenCalledTimes(1);
    expect(() => canvas.configure({ reset: true, fontSize: 400 })).toThrow();
    expect(canvas.configure({})).toMatchObject(changes);
    expect(canvas.configure({ reset: true })).toEqual(defaultLayout);
    await canvas.close();
    expect(overlay.mountLayer).toHaveBeenCalledTimes(5);
  } finally {
    jest.useRealTimers();
  }
});

test('clamps offsets and dimensions to a small screen and rejects non-layout keys', () => {
  const layout = updateLayout(defaultLayout, { offsetX: -4000, offsetY: 4000, height: 900 });
  expect(placeReply(undefined, [{ x: 0, y: 0, width: 500, height: 400 }], layout))
    .toEqual({ x: 0, y: 94, width: 468, height: 306 });
  expect(() => updateLayout(layout, { html: 'test' })).toThrow();
});
