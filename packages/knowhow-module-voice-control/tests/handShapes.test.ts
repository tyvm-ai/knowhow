import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { startEyeTrackingServer } from "../src/eyeTracking";
import { handLibrary } from "../src/handShapes";

test("hand playground authenticates, learns a pose and persists rules independently of gaze", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "hands-"));
  const modelPath = join(cacheDir, "face.task");
  writeFileSync(modelPath, Buffer.alloc(1_000_001));
  const server = await startEyeTrackingServer({ cacheDir, modelPath, worker: false, open: false, port: 0, tokenFilePath: null });
  const api = (path: string, data?: object, method = data ? "POST" : "GET") => fetch(server.url + "api/" + path, {
    headers: { authorization: `Bearer ${server.authToken}` }, method, body: JSON.stringify(data),
  });
  const points = Array.from({ length: 21 }, (_, i) => ({ x: i / 100, y: 0, z: 0 }));
  const frame = async () => (await api("hands", { hands: [points] })).json();
  try {
    expect(await (await fetch(server.url)).text()).toContain('href="/hands"');
    expect(await (await fetch(server.url + "hands")).text()).toContain(server.authToken);
    expect((await fetch(server.url + "api/hands")).status).toBe(401);
    expect((await api("hand-shapes", { name: "Test", hand: 0 })).status).toBe(400);
    expect((await api("hands", { hands: [[]] })).status).toBe(400);
    expect((await frame()).hands[0].name).toBe("Four");
    expect((await api("hand-shapes", { name: "Test", mask: "*1111" })).ok).toBe(true);
    expect((await frame()).hands[0].name).toBe("Test");
    expect((await api("hand-shapes", { name: "Pose", hand: 0 })).ok).toBe(true);
    const loaded = handLibrary(join(cacheDir, "hand-shapes.json"));
    const mirrored = points.map(p => ({ ...p, x: -p.x * 2 }));
    expect(loaded.frame({ hands: [mirrored] }).hands[0].name).toBe("Pose");
    expect((await api("hand-shapes", { name: "Pose" }, "DELETE")).ok).toBe(true);
    expect((await frame()).hands[0].name).toBe("Test");
  } finally {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
