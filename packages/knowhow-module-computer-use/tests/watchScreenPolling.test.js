const { AutomationRunner } = require("../ts_build/automation");
const { RustCoreDriver } = require("../ts_build/drivers/RustCoreDriver");

function makeSvc() {
  const driver = Object.create(RustCoreDriver.prototype);
  driver.startScreenStream = jest.fn(() => { throw new Error("stream unavailable"); });
  driver.screenshot = jest.fn(async (opts) => ({
    __raw: true, width: 4, height: 2, data: Buffer.alloc(4 * 2 * 4, 7), regionApplied: true, opts,
  }));
  return {
    driver,
    async getDriver() { return driver; },
    async getActiveWindow() { return null; },
    async screenSize() { return { width: 100, height: 50 }; },
  };
}

const run = (script, svc) =>
  new AutomationRunner({ name: "watch_polling_test", script }, svc, { maxDurationMs: 5000 }).run();

test("capture:'polling' skips stream startup and returns raw native region frames", async () => {
  const svc = makeSvc();
  const result = await run(`
    const w = await sdk.watchScreen({ region: { x: 10, y: 20, width: 40, height: 20 }, scale: 0.1, capture: "polling" });
    const f = await w.nextFrame();
    w.stop();
    sdk.log({ seq: f.sequence, width: f.width, height: f.height, sx: f.scaleX, len: f.data.length });
  `, svc);
  expect(result.capture[0]).toMatchObject({ requested: 'polling', effective: 'polling', reason: 'explicit' });
  expect(svc.driver.startScreenStream).not.toHaveBeenCalled();
  expect(svc.driver.screenshot).toHaveBeenCalledWith(expect.objectContaining({
    region: { x: 10, y: 20, width: 40, height: 20 }, captureScale: 0.1,
  }));
  const logged = result.logs.map((l) => l.data).find((d) => d && d.seq);
  expect(logged).toMatchObject({ seq: 1, width: 4, height: 2, sx: 0.1, len: 32 });
});

test("a failed stream falls back without disabling later stream attempts", async () => {
  const svc = makeSvc();
  const script = `
    const w = await sdk.watchScreen({ region: { x: 0, y: 0, width: 40, height: 20 } });
    const f = await w.nextFrame(); w.stop(); sdk.log({ ok: !!f });
  `;
  const first = await run(script, svc);
  expect(first.capture[0].reason).toBe('startup-failed');
  svc.driver.startScreenStream.mockImplementationOnce(() => { throw Error('SCStreamErrorDomain Code=-3801'); });
  const denied = await run(script + 'for(let i=0;i<50;i++) sdk.log(i);', svc);
  expect(denied.capture[0]).toMatchObject({ requested: 'default', effective: 'polling', reason: 'permission-denied',
    warning: expect.stringContaining('Screen Recording'), executable: process.execPath });
  expect(svc.driver.startScreenStream).toHaveBeenCalledTimes(2);
  expect(svc.driver.screenshot).toHaveBeenCalledTimes(2);
});

test('default dry run prefers stream and reports startup before completion', async () => {
  const svc = makeSvc();
  svc.driver.startScreenStream.mockReturnValue({ stop: jest.fn(),
    latest: () => ({ sequence: 1, width: 1, height: 1, data: Buffer.alloc(4) }) });
  const onCapture = jest.fn();
  const result = await new AutomationRunner({ name: 'stream_test', script: `
    const w = await sdk.watchScreen();
    if (await w.nextFrame(1, 5)) throw Error('duplicate sequence');
    w.stop(); sdk.ctl.stop();
  ` }, svc, { dryRun: true, maxDurationMs: 5000, onCapture }).run();
  expect(result.error).toBeUndefined();
  expect(result.scriptStopped).toBe(true);
  expect(onCapture).toHaveBeenCalledWith(expect.objectContaining({ requested: 'default', effective: 'stream', reason: 'started' }));
  expect(svc.driver.screenshot).not.toHaveBeenCalled();
});

test('a started stream without frames is closed and replaced with polling', async () => {
  const svc = makeSvc();
  const stop = jest.fn();
  svc.driver.startScreenStream.mockReturnValue({ stop, latest: () => null });
  const result = await run(`
    const w = await sdk.watchScreen();
    sdk.log({ seq: (await w.nextFrame()).sequence }); w.stop();
  `, svc);
  expect(result.capture[0]).toMatchObject({ effective: 'polling', reason: 'no-first-frame' });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(result.logs.some(l => l.data.seq === 1)).toBe(true);
});
