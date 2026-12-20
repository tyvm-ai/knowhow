import { ReplyCanvas, placeReply } from '../src/replyCanvas';

test('click-through replies escape markup and expire only the latest layer', async () => {
  jest.useFakeTimers();
  try {
    const overlay = { mountLayer: jest.fn(), unmountLayer: jest.fn() };
    const canvas = new ReplyCanvas(() => overlay, jest.fn());
    canvas.show('<img>');
    await jest.advanceTimersByTimeAsync(4000);
    const layer = overlay.mountLayer.mock.calls[0][0];
    expect(layer.interactive).toBe(false);
    expect(layer.html).toContain('&lt;img&gt;');
    canvas.show('next');
    await jest.advanceTimersByTimeAsync(2000);
    expect(overlay.unmountLayer).not.toHaveBeenCalled();
    expect(overlay.mountLayer.mock.calls[1][0].id).toBe(layer.id);
    await jest.advanceTimersByTimeAsync(3000);
    expect(overlay.unmountLayer).toHaveBeenCalledWith(layer.id);
    await canvas.close();
  } finally {
    jest.useRealTimers();
  }
});

describe('gaze-aware placement', () => {
  const left = { x: 0, y: 0, width: 1440, height: 900, isPrimary: true };
  const right = { x: 1440, y: -100, width: 1920, height: 1080 };

  test('stays at top center across gaze changes on one display', () => {
    const p = placeReply({ x: 500, y: 300 }, [left, right]);
    expect(p).toEqual({ x: 440, y: 78, width: 560, height: 260 });
    expect(placeReply({ x: 1439, y: 890 }, [left, right])).toEqual(p);
  });

  test('switches to the other display at its boundary, including its vertical offset', () => {
    expect(placeReply({ x: 1440, y: 890 }, [left, right])).toMatchObject({ x: 2120, y: -22 });
  });

  test('prefers the tracker monitor and works without overlay displays', () => {
    const monitor = { x: 1440, y: 0, width: 800, height: 600 };
    const p = placeReply({ x: 1500, y: 100, monitor }, []);
    expect(p).toMatchObject({ x: 1560, y: 78 });
  });

  test('falls back to default placement without or with off-screen gaze', () => {
    expect(placeReply(undefined, [left])).toEqual({ x: 440, y: 78, width: 560, height: 260 });
    expect(placeReply({ x: NaN, y: 1 }, [])).toEqual({ x: 24, y: 78, width: 560, height: 260 });
    expect(placeReply({ x: 9999, y: 9999 }, [right, left])).toEqual({ x: 440, y: 78, width: 560, height: 260 });
  });

  test('show centers on the selected display or primary for slow/failed gaze', async () => {
    jest.useFakeTimers();
    try {
      const overlay = { mountLayer: jest.fn(), unmountLayer: jest.fn(), getStateAsync: jest.fn().mockResolvedValue({ displays: [left, right] }) };
      const canvas = new ReplyCanvas(() => overlay, jest.fn());
      canvas.show('hi', Promise.resolve({ x: 1600, y: 200 }));
      await jest.advanceTimersByTimeAsync(10);
      expect(overlay.mountLayer.mock.calls[0][0]).toMatchObject({ x: 2120, y: -22, interactive: false });
      canvas.show('slow', new Promise(() => {}));
      await jest.advanceTimersByTimeAsync(400);
      expect(overlay.mountLayer.mock.calls[1][0]).toMatchObject({ x: 440, y: 78 });
      canvas.show('bad', Promise.reject(new Error('no hub')));
      await jest.advanceTimersByTimeAsync(10);
      expect(overlay.mountLayer.mock.calls[2][0]).toMatchObject({ x: 440, y: 78 });
      await canvas.close();
    } finally {
      jest.useRealTimers();
    }
  });
});
