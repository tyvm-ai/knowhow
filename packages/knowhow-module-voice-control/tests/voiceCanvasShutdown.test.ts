import { closeVoiceCanvases, ReplyCanvas } from '../src/replyCanvas';

test('module shutdown waits for concurrent command cleanup and prevents remounts', async () => {
  const overlay = { mountLayer: jest.fn(), unmountLayer: jest.fn() };
  const canvas = new ReplyCanvas(() => overlay, jest.fn());
  canvas.status('Listening', () => undefined);
  canvas.show('Hi');
  await new Promise(resolve => setImmediate(resolve));
  expect(overlay.mountLayer).toHaveBeenCalledTimes(2);
  const closing = canvas.close();
  expect(canvas.close()).toBe(closing);
  canvas.status('Thinking', () => undefined);
  await closeVoiceCanvases();
  expect(overlay.mountLayer).toHaveBeenCalledTimes(2);
  expect(overlay.unmountLayer.mock.calls).toEqual([
    [`voice-reply-${process.pid}`], [`voice-reply-${process.pid}-status`],
  ]);
});

test('startup removes only voice layers with dead owners', async () => {
  const layers = ['voice-reply-123-status', 'voice-reply-123', 'voice-reply-456-status', 'hud'].map(id => ({ id }));
  const overlay = { mountLayer: jest.fn(), unmountLayer: jest.fn(), getStateAsync: async () => ({ layers }) };
  const probe = jest.spyOn(process, 'kill').mockImplementation(pid => {
    if (pid === 123) throw Object.assign(new Error(), { code: 'ESRCH' });
    return true;
  });
  try {
    await new ReplyCanvas(() => overlay, jest.fn()).close();
    expect(overlay.unmountLayer.mock.calls).toEqual([['voice-reply-123-status'], ['voice-reply-123']]);
  } finally {
    probe.mockRestore();
  }
});
