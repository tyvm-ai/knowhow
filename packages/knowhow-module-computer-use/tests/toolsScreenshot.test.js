const sharp = require("sharp");
const {
  computerUseScreenshot,
  computerUseScreenshotRegion,
  computerUseScreenshotWindow,
  computerUseScreenshotWindowTiles,
} = require("../ts_build/tools");

describe("computerUseScreenshot", () => {
  test("forwards tool scale as captureScale with display and region", async () => {
    const jpeg = await sharp({
      create: {
        width: 25,
        height: 20,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    }).jpeg().toBuffer();
    const service = {
      screenshot: jest.fn().mockResolvedValue(jpeg),
      screenSize: jest.fn().mockResolvedValue({ width: 400, height: 300 }),
    };
    const tools = { getContext: () => ({ ComputerUse: service }) };
    const region = { x: 100, y: 50, width: 100, height: 80 };

    const result = await computerUseScreenshot.call(
      tools,
      7,
      region,
      0.25,
      false,
      undefined,
      undefined
    );

    expect(service.screenshot).toHaveBeenCalledWith({
      displayId: 7,
      region,
      captureScale: 0.25,
      format: "png",
    });
    expect(JSON.parse(result[0].text)).toMatchObject({
      regionX: 100,
      regionY: 50,
      desktopWidth: 100,
      desktopHeight: 80,
      imageWidth: 25,
      imageHeight: 20,
      scaleX: 0.25,
      scaleY: 0.25,
    });
  });

  test("returns an actionable capture error instead of undefined", async () => {
    const service = {
      screenshot: jest.fn().mockRejectedValue(new Error("region is outside capture domain")),
    };
    const tools = { getContext: () => ({ ComputerUse: service }) };

    const result = await computerUseScreenshot.call(
      tools,
      9,
      { x: 5000, y: 10, width: 200, height: 100 },
      0.5,
      false,
      undefined,
      undefined
    );

    expect(result).toMatch(/Capture failed for display 9/);
    expect(result).toMatch(/region is outside capture domain/);
    expect(result).toMatch(/computerUseGetDisplays/);
  });

  test("captures aiming regions at one-to-one desktop scale", async () => {
    const jpeg = await sharp({
      create: {
        width: 100,
        height: 80,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    }).jpeg().toBuffer();
    const service = {
      screenshot: jest.fn().mockResolvedValue(jpeg),
      getDisplays: jest.fn().mockResolvedValue([{ id: 4, bounds: { x: 0, y: 0, width: 400, height: 300 } }]),
    };
    const tools = { getContext: () => ({ ComputerUse: service }) };

    const result = await computerUseScreenshotRegion.call(
      tools,
      20,
      30,
      100,
      80,
      4,
      false
    );

    expect(service.screenshot).toHaveBeenCalledWith({
      displayId: 4,
      region: { x: 20, y: 30, width: 100, height: 80 },
      captureScale: 1,
      scale: 1,
      format: "png",
    });
    expect(JSON.parse(result[0].text)).toMatchObject({
      regionX: 20, regionY: 30, imageWidth: 100, imageHeight: 80,
      scaleX: 1, scaleY: 1,
    });
  });

  test("captures and identifies one exact focused window", async () => {
    const bounds = { x: 20, y: 30, width: 100, height: 80 };
    const jpeg = await sharp({ create: { width: 100, height: 80, channels: 3,
      background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer();
    const service = {
      listWindows: jest.fn().mockResolvedValue([{ id: 42, title: "Trade", app: "Chrome", bounds }]),
      focusWindowById: jest.fn().mockResolvedValue(true),
      getActiveWindow: jest.fn().mockResolvedValue({ id: 42, title: "Trade", app: "Chrome", bounds }),
      getDisplays: jest.fn().mockResolvedValue([{ id: 4, bounds: { x: 0, y: 0, width: 400, height: 300 } }]),
      screenshot: jest.fn().mockResolvedValue(jpeg),
    };
    const result = await computerUseScreenshotWindow.call(
      { getContext: () => ({ ComputerUse: service }) }, 42, false
    );
    expect(JSON.parse(result[0].text)).toMatchObject({ windowId: 42, windowBounds: bounds,
      windowTitle: "Trade", application: "Chrome", imageWidth: 100, imageHeight: 80 });
  });

  test("captures a verified window as non-overlapping native tiles", async () => {
    const bounds = { x: 20, y: 30, width: 100, height: 80 };
    const jpeg = await sharp({ create: { width: 50, height: 40, channels: 3,
      background: { r: 255, g: 255, b: 255 } } }).jpeg().toBuffer();
    const service = {
      listWindows: jest.fn().mockResolvedValue([{ id: 42, title: "Trade", app: "Chrome", bounds }]),
      focusWindowById: jest.fn().mockResolvedValue(true),
      getActiveWindow: jest.fn().mockResolvedValue({ id: 42, title: "Trade", app: "Chrome", bounds }),
      getDisplays: jest.fn().mockResolvedValue([{ id: 4, bounds: { x: 0, y: 0, width: 400, height: 300 } }]),
      screenshot: jest.fn().mockResolvedValue(jpeg),
    };
    const result = await computerUseScreenshotWindowTiles.call(
      { getContext: () => ({ ComputerUse: service }) }, 42, 2, 2
    );
    const metadata = JSON.parse(result[0].text);
    expect(metadata).toMatchObject({ windowId: 42, displayId: 4, columns: 2, rows: 2, tileCount: 4 });
    expect(metadata.tiles.map(t => t.windowRelativeBounds)).toEqual([
      { x: 0, y: 0, width: 50, height: 40 }, { x: 50, y: 0, width: 50, height: 40 },
      { x: 0, y: 40, width: 50, height: 40 }, { x: 50, y: 40, width: 50, height: 40 },
    ]);
    expect(service.screenshot).toHaveBeenCalledTimes(4);
    expect(result).toHaveLength(5);
  });
});

describe("screenshot image budget (format / scale / region)", () => {
  // A smooth, photographic-ish image (gradients + light grain) so PNG vs JPEG
  // sizes differ the way real game/app screenshots do. Pure white noise would
  // be a worst case for JPEG and not representative.
  async function noisyPng(width, height) {
    const data = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 3;
        const grain = ((x * 7919 + y * 104729) % 13) - 6;
        data[i] = Math.max(0, Math.min(255, Math.round(128 + 100 * Math.sin(x / 37)) + grain));
        data[i + 1] = Math.max(0, Math.min(255, Math.round(128 + 100 * Math.cos(y / 23)) + grain));
        data[i + 2] = Math.max(0, Math.min(255, ((x + y) >> 2) % 256 + grain));
      }
    }
    return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  }
  const display = [{ id: 4, bounds: { x: 0, y: 0, width: 2000, height: 1200 } }];
  const mimeOf = (part) => part.image_url.url.slice(5, part.image_url.url.indexOf(";"));
  const bytesOf = (part) => Buffer.from(part.image_url.url.split(",")[1], "base64");

  function windowService(bounds, png) {
    return {
      listWindows: jest.fn().mockResolvedValue([{ id: 42, title: "PoE", app: "Game", bounds }]),
      focusWindowById: jest.fn().mockResolvedValue(true),
      getActiveWindow: jest.fn().mockResolvedValue({ id: 42, title: "PoE", app: "Game", bounds }),
      getDisplays: jest.fn().mockResolvedValue(display),
      screenshot: jest.fn().mockImplementation(async (opts) =>
        png || noisyPng(opts.region.width, opts.region.height)),
    };
  }

  test("region captures default to JPEG, request lossless capture, and report bytes", async () => {
    const service = { getDisplays: jest.fn().mockResolvedValue(display),
      screenshot: jest.fn().mockImplementation(async () => noisyPng(200, 100)) };
    const result = await computerUseScreenshotRegion.call(
      { getContext: () => ({ ComputerUse: service }) }, 10, 10, 200, 100);
    expect(service.screenshot.mock.calls[0][0]).toMatchObject({ format: "png", scale: 1, captureScale: 1 });
    expect(mimeOf(result[1])).toBe("image/jpeg");
    const meta = JSON.parse(result[0].text);
    expect(meta).toMatchObject({ imageFormat: "jpeg", imageWidth: 200, imageHeight: 100, scaleX: 1 });
    expect(meta.imageBytes).toBe(bytesOf(result[1]).length);
  });

  test("format=png keeps lossless output", async () => {
    const service = { getDisplays: jest.fn().mockResolvedValue(display),
      screenshot: jest.fn().mockImplementation(async () => noisyPng(50, 40)) };
    const result = await computerUseScreenshotRegion.call(
      { getContext: () => ({ ComputerUse: service }) }, 0, 0, 50, 40, undefined, false, undefined, "png");
    expect(mimeOf(result[1])).toBe("image/png");
    expect(JSON.parse(result[0].text).imageFormat).toBe("png");
  });

  test("JPEG is much smaller than PNG for the same window", async () => {
    const bounds = { x: 0, y: 0, width: 600, height: 400 };
    const tools = (svc) => ({ getContext: () => ({ ComputerUse: svc }) });
    const jpeg = await computerUseScreenshotWindow.call(tools(windowService(bounds)), 42);
    const png = await computerUseScreenshotWindow.call(tools(windowService(bounds)), 42,
      false, undefined, undefined, "png");
    expect(bytesOf(jpeg[1]).length * 2).toBeLessThan(bytesOf(png[1]).length);
  });

  test("window scale downsizes the image and reports the mapping", async () => {
    const bounds = { x: 100, y: 50, width: 400, height: 200 };
    const result = await computerUseScreenshotWindow.call(
      { getContext: () => ({ ComputerUse: windowService(bounds) }) }, 42, false, undefined, 0.5);
    const meta = await sharp(bytesOf(result[1])).metadata();
    expect([meta.width, meta.height]).toEqual([200, 100]);
    expect(JSON.parse(result[0].text)).toMatchObject({ imageWidth: 200, imageHeight: 100,
      scaleX: 0.5, scaleY: 0.5, regionX: 100, regionY: 50 });
  });

  test("window region is window-relative and converted to desktop coordinates", async () => {
    const bounds = { x: 100, y: 50, width: 400, height: 200 };
    const service = windowService(bounds);
    const region = { x: 10, y: 20, width: 80, height: 60 };
    const result = await computerUseScreenshotWindow.call(
      { getContext: () => ({ ComputerUse: service }) }, 42, false, region);
    expect(service.screenshot.mock.calls[0][0].region).toEqual({ x: 110, y: 70, width: 80, height: 60 });
    expect(JSON.parse(result[0].text)).toMatchObject({ regionX: 110, regionY: 70,
      imageWidth: 80, imageHeight: 60, windowRelativeRegion: region, windowBounds: bounds });
  });

  test("rejects regions outside the window and invalid scale/format before capturing", async () => {
    const bounds = { x: 0, y: 0, width: 400, height: 200 };
    const service = windowService(bounds);
    const tools = { getContext: () => ({ ComputerUse: service }) };
    await expect(computerUseScreenshotWindow.call(tools, 42, false, { x: 350, y: 0, width: 100, height: 50 }))
      .rejects.toThrow(/inside the 400x200 window/);
    await expect(computerUseScreenshotWindow.call(tools, 42, false, undefined, 1.5)).rejects.toThrow(/scale/);
    await expect(computerUseScreenshotWindow.call(tools, 42, false, undefined, undefined, "bmp")).rejects.toThrow(/format/);
    expect(service.screenshot).not.toHaveBeenCalled();
    expect(service.focusWindowById).not.toHaveBeenCalled();
  });

  test("warns when the long edge exceeds what models see at full resolution", async () => {
    const bounds = { x: 0, y: 0, width: 1728, height: 1084 };
    const result = await computerUseScreenshotWindow.call(
      { getContext: () => ({ ComputerUse: windowService(bounds) }) }, 42);
    expect(JSON.parse(result[0].text).sizeWarning).toMatch(/1728px exceeds 1568px/);
  });
});
