import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  deleteOverlayPreset,
  getOverlaysDir,
  listOverlayPresets,
  loadOverlayPreset,
  readOverlayPreset,
  sanitizePresetName,
  saveCurrentOverlay,
  saveOverlayPreset,
  unloadOverlayPreset,
} from "../src/overlayPresets";
import { HtmlOverlayService } from "../src/htmlOverlay";

describe("overlayPresets", () => {
  const origHome = process.env.HOME;
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-overlays-test-"));
    process.env.HOME = tmpHome;
  });

  afterEach(() => {
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  test("rejects empty or path-traversal preset names", () => {
    expect(() => sanitizePresetName("")).toThrow();
    expect(() => sanitizePresetName("   ")).toThrow();
    expect(() => sanitizePresetName("../evil")).toThrow();
    expect(() => sanitizePresetName("a/b")).toThrow();
    expect(() => sanitizePresetName(".hidden")).toThrow();
    expect(sanitizePresetName("youtube-corner")).toBe("youtube-corner");
  });

  test("save, read, list, and delete preset files", () => {
    const saved = saveOverlayPreset(
      "youtube-corner",
      [
        {
          id: "youtube-hover-frame",
          html: "<div>hello</div>",
          css: ".a { color: red; }",
          js: "console.log(root);",
          x: 6028,
          y: 20,
          width: 800,
          height: 500,
          updatedAt: 12345,
          screenIndex: 1,
        } as any,
      ],
      "YouTube corner overlay"
    );

    expect(saved.name).toBe("youtube-corner");
    expect(saved.layerCount).toBe(1);
    expect(saved.layerIds).toEqual(["youtube-hover-frame"]);
    expect(saved.filePath).toBe(path.join(getOverlaysDir(), "youtube-corner.json"));

    const loaded = readOverlayPreset("youtube-corner");
    expect(loaded.version).toBe(1);
    expect(loaded.description).toBe("YouTube corner overlay");
    expect(loaded.layers).toHaveLength(1);
    expect(loaded.layers[0]).toEqual({
      id: "youtube-hover-frame",
      html: "<div>hello</div>",
      css: ".a { color: red; }",
      js: "console.log(root);",
      x: 6028,
      y: 20,
      width: 800,
      height: 500,
    });

    const list = listOverlayPresets();
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("youtube-corner");

    const del = deleteOverlayPreset("youtube-corner");
    expect(del.deleted).toBe(true);
    expect(listOverlayPresets()).toHaveLength(0);
    expect(deleteOverlayPreset("youtube-corner").deleted).toBe(false);
  });

  test("saveCurrentOverlay, loadOverlayPreset, and unloadOverlayPreset integrate with HtmlOverlayService", async () => {
    const mounted: any[] = [];
    const unmounted: string[] = [];
    let cleared = 0;

    const fakeOverlay = {
      getStateAsync: async () => ({
        running: true,
        interactive: false,
        displays: [],
        layers: [
          { id: "layer-a", html: "<p>A</p>", x: 10, y: 20, updatedAt: 1 },
          { id: "layer-b", html: "<p>B</p>", x: 30, y: 40, updatedAt: 2 },
        ],
      }),
      mountLayer: async (layer: any) => {
        mounted.push(layer);
        return { ok: true };
      },
      unmountLayer: async (id: string) => {
        unmounted.push(id);
        return { ok: true };
      },
      clear: async () => {
        cleared++;
        return { ok: true };
      },
    } as unknown as HtmlOverlayService;

    const summary = await saveCurrentOverlay("my-hud", {
      layerIds: ["layer-a"],
      description: "Just A",
      overlay: fakeOverlay,
    });
    expect(summary.layerIds).toEqual(["layer-a"]);

    const loadRes = await loadOverlayPreset("my-hud", {
      clearFirst: true,
      overlay: fakeOverlay,
    });
    expect(cleared).toBe(1);
    expect(loadRes.mountedLayerIds).toEqual(["layer-a"]);
    expect(mounted).toEqual([{ id: "layer-a", html: "<p>A</p>", x: 10, y: 20 }]);

    const unloadRes = await unloadOverlayPreset("my-hud", { overlay: fakeOverlay });
    expect(unloadRes.unmountedLayerIds).toEqual(["layer-a"]);
    expect(unmounted).toEqual(["layer-a"]);
  });
});
