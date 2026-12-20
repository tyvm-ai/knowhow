import { markerScript } from "../src/gazeOverlay";

// Runs the overlay-page script against a fake window.__knowhowOverlay and returns what it did.
async function run(id: string, existing: string[]) {
  const unmounted: string[] = [];
  const mounted: any[] = [];
  const overlay = {
    list: () => existing,
    unmount: (x: string) => { unmounted.push(x); },
    mount: async (layer: any) => { mounted.push(layer); return { id: layer.id }; },
  };
  const fn = new Function("window", `return (async () => { ${markerScript(id)} })();`);
  await fn({ __knowhowOverlay: overlay });
  return { unmounted, mounted };
}

describe("markerScript", () => {
  it("mounts the marker for this process", async () => {
    const { mounted } = await run("gaze-marker-12069", []);
    expect(mounted).toHaveLength(1);
    expect(mounted[0].id).toBe("gaze-marker-12069");
  });

  it("removes stale gaze markers left by dead eye-tracking processes but not unrelated layers", async () => {
    const { unmounted, mounted } = await run("gaze-marker-12069", ["gaze-marker-95649", "gaze-marker-12069", "hud", "gaze-marker-extra", "gaze-marker-7"]);
    expect(unmounted.sort()).toEqual(["gaze-marker-7", "gaze-marker-95649"]);
    expect(mounted[0].id).toBe("gaze-marker-12069");
  });
});
