import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import {
  DEFAULT_OVERLAY_PORT,
  HtmlOverlayLayerInput,
  HtmlOverlayLayerRecord,
  OverlayDisplayInfo,
} from "./overlayDaemon";

export type {
  HtmlOverlayLayerInput,
  HtmlOverlayLayerRecord,
  OverlayDisplayInfo,
};

export interface HtmlOverlayState {
  running: boolean;
  interactive: boolean;
  displays: OverlayDisplayInfo[];
  layers: HtmlOverlayLayerRecord[];
  daemonPid?: number;
}

/**
 * Client for the persistent, shared macOS HTML/WebGL overlay daemon.
 *
 * The overlay canvas lives in a detached daemon process so that:
 * - Multiple agents can mount, inspect, eval, and clear layers on the same canvas.
 * - Individual agent processes do NOT own the canvas — overlays persist after an agent finishes.
 * - Layers can be placed across any connected monitor using global display coordinates.
 */
export class HtmlOverlayService {
  private readonly port: number;
  private cachedState: HtmlOverlayState = {
    running: false,
    interactive: false,
    displays: [],
    layers: [],
  };

  constructor(port = DEFAULT_OVERLAY_PORT) {
    this.port = port;
  }

  private request(
    method: "GET" | "POST",
    urlPath: string,
    body?: any,
    timeoutMs = 15000
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: urlPath,
          method,
          headers: payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : undefined,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            try {
              const parsed = JSON.parse(raw);
              if (res.statusCode && res.statusCode >= 400) {
                reject(new Error(parsed?.error || `HTTP ${res.statusCode}`));
              } else {
                resolve(parsed);
              }
            } catch {
              reject(new Error(`Invalid JSON from overlay daemon: ${raw.slice(0, 200)}`));
            }
          });
        }
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Overlay daemon request ${urlPath} timed out`));
      });
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async isDaemonAlive(): Promise<boolean> {
    try {
      const state = await this.request("GET", "/health", undefined, 1000);
      if (state?.ok) {
        this.cachedState = {
          running: Boolean(state.running),
          interactive: Boolean(state.interactive),
          displays: Array.isArray(state.displays) ? state.displays : [],
          layers: Array.isArray(state.layers) ? state.layers : [],
          daemonPid: state.pid,
        };
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private getDaemonEntryPath(): string {
    const candidates = [
      path.resolve(__dirname, "overlayDaemon.js"),
      path.resolve(__dirname, "../dist/overlayDaemon.js"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    throw new Error(
      `overlayDaemon.js not found (checked: ${candidates.join(", ")}). Run npm run compile in packages/knowhow-module-computer-use.`
    );
  }

  private async ensureDaemonRunning(): Promise<void> {
    if (await this.isDaemonAlive()) return;

    const entry = this.getDaemonEntryPath();
    const child = spawn(process.execPath, [entry], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, KNOWHOW_OVERLAY_PORT: String(this.port) },
    });
    child.unref();

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await this.isDaemonAlive()) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("Timed out waiting for persistent HTML overlay daemon to start");
  }

  async mountLayer(
    input: HtmlOverlayLayerInput
  ): Promise<{ id: string; mounted: boolean; screenIndex?: number; displays?: OverlayDisplayInfo[] }> {
    await this.ensureDaemonRunning();
    const resp = await this.request("POST", "/mount", input, 30000);
    return resp.result ?? { id: input.id || "default", mounted: true };
  }

  async evalJs(js: string): Promise<any> {
    await this.ensureDaemonRunning();
    const resp = await this.request("POST", "/eval", { js }, 15000);
    return resp.result;
  }

  async unmountLayer(id: string): Promise<{ id: string; unmounted: boolean }> {
    if (!(await this.isDaemonAlive())) return { id, unmounted: true };
    const resp = await this.request("POST", "/unmount", { id }, 10000);
    return resp.result ?? { id, unmounted: true };
  }

  async clear(): Promise<{ cleared: boolean }> {
    if (!(await this.isDaemonAlive())) return { cleared: true };
    const resp = await this.request("POST", "/clear", {}, 10000);
    return resp.result ?? { cleared: true };
  }

  async setInteractive(interactive: boolean): Promise<{ interactive: boolean }> {
    await this.ensureDaemonRunning();
    const resp = await this.request("POST", "/interactive", { interactive }, 10000);
    return resp.result ?? { interactive };
  }

  /**
   * Forward live eye-gaze coordinates (global desktop coords) into the overlay WebViews as
   * window.__knowhowGaze + 'knowhow:gaze' event + --knowhow-gaze-x/-y CSS vars.
   * Does not auto-start the daemon (returns false if it is not running) so gaze streams stay cheap.
   */
  async sendGaze(gaze: {
    x: number;
    y: number;
    snapped?: boolean;
    snappedElement?: any;
  }): Promise<boolean> {
    if (!(await this.isDaemonAlive())) return false;
    await this.request("POST", "/gaze", gaze, 2000);
    return true;
  }

  async getStateAsync(): Promise<HtmlOverlayState> {
    if (await this.isDaemonAlive()) {
      return this.cachedState;
    }
    return {
      running: false,
      interactive: false,
      displays: [],
      layers: [],
    };
  }

  getState(): HtmlOverlayState {
    return this.cachedState;
  }

  async restart(restore = true): Promise<HtmlOverlayState> {
    this.getDaemonEntryPath(); // Check the replacement exists before stopping the daemon.
    const previous = await this.getStateAsync();
    if (previous.daemonPid) {
      await this.request("POST", "/shutdown", {}, 3000);
      const deadline = Date.now() + 6000;
      while (await this.isDaemonAlive() && this.cachedState.daemonPid === previous.daemonPid) {
        if (Date.now() >= deadline) throw new Error("Overlay daemon did not stop");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    await this.ensureDaemonRunning();
    if (previous.daemonPid && this.cachedState.daemonPid === previous.daemonPid) {
      throw new Error("Overlay daemon did not restart");
    }
    if (restore) {
      for (const { updatedAt, screenIndex, ...input } of previous.layers) {
        await this.mountLayer(input);
      }
      if (previous.interactive) await this.setInteractive(true);
    }
    return this.getStateAsync();
  }

  async close(): Promise<void> {
    if (!(await this.isDaemonAlive())) return;
    try {
      await this.request("POST", "/shutdown", {}, 3000);
    } catch {
      // ignore
    }
  }
}

let sharedHtmlOverlay: HtmlOverlayService | null = null;

export function getHtmlOverlayService(): HtmlOverlayService {
  if (!sharedHtmlOverlay) {
    sharedHtmlOverlay = new HtmlOverlayService();
  }
  return sharedHtmlOverlay;
}
