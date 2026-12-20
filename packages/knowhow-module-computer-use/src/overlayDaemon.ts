import * as http from "http";
import { spawn, spawnSync, ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";

export interface OverlayDisplayInfo {
  index: number;
  isPrimary: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HtmlOverlayLayerInput {
  id: string;
  html?: string;
  css?: string;
  js?: string;
  scripts?: string[];
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  zIndex?: number;
  interactive?: boolean;
}

export interface HtmlOverlayLayerRecord extends HtmlOverlayLayerInput {
  updatedAt: number;
  screenIndex?: number;
}

interface PendingReq {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export const DEFAULT_OVERLAY_PORT = Number(process.env.KNOWHOW_OVERLAY_PORT || 17466);

class NativeOverlayHost {
  private proc: ChildProcess | null = null;
  private readyPromise: Promise<void> | null = null;
  private pending = new Map<string, PendingReq>();
  private layers = new Map<string, HtmlOverlayLayerRecord>();
  private displays: OverlayDisplayInfo[] = [];
  private interactive = false;
  private reqCounter = 0;

  private getSwiftSourcePath(): string {
    const candidates = [
      path.resolve(__dirname, "../native/macos_html_overlay.swift"),
      path.resolve(__dirname, "../../native/macos_html_overlay.swift"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    throw new Error(`macos_html_overlay.swift not found (checked: ${candidates.join(", ")})`);
  }

  private getBinaryPath(swiftSource: string): string {
    return path.join(path.dirname(swiftSource), ".build", "macos_html_overlay");
  }

  private ensureBinary(): string {
    if (process.platform !== "darwin") {
      throw new Error("Native HTML/WebGL overlay is currently supported on macOS only.");
    }
    const src = this.getSwiftSourcePath();
    const bin = this.getBinaryPath(src);
    const needsBuild =
      !fs.existsSync(bin) ||
      fs.statSync(src).mtimeMs > fs.statSync(bin).mtimeMs;

    if (needsBuild) {
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      const res = spawnSync(
        "swiftc",
        ["-O", "-framework", "AppKit", "-framework", "WebKit", src, "-o", bin],
        { encoding: "utf8", timeout: 60000 }
      );
      if (res.status !== 0) {
        throw new Error(
          `Failed to compile macos_html_overlay.swift: ${res.stderr || res.stdout || res.error?.message}`
        );
      }
    }
    return bin;
  }

  async ensureRunning(): Promise<void> {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }
    const bin = this.ensureBinary();
    const proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const readyTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Timed out waiting for macos_html_overlay to initialize"));
        }
      }, 15000);
      readyTimeout.unref();

      const rl = readline.createInterface({ input: proc.stdout! });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: any;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg.event === "ready") {
          if (Array.isArray(msg.displays)) {
            this.displays = msg.displays;
          }
          if (!settled) {
            settled = true;
            clearTimeout(readyTimeout);
            resolve();
          }
          return;
        }
        if (msg.reqId && this.pending.has(msg.reqId)) {
          const entry = this.pending.get(msg.reqId)!;
          this.pending.delete(msg.reqId);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error || "Overlay command failed"));
        }
      });

      proc.on("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimeout);
          reject(new Error(`macos_html_overlay exited early with code ${code}`));
        }
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`macos_html_overlay exited (code ${code})`));
        }
        this.pending.clear();
        this.proc = null;
        this.readyPromise = null;
      });
    });

    return this.readyPromise;
  }

  private async send(cmd: Record<string, any>, timeoutMs = 15000): Promise<any> {
    await this.ensureRunning();
    const reqId = `req_${++this.reqCounter}`;
    const payload = JSON.stringify({ ...cmd, reqId }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`Overlay command '${cmd.op}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      this.pending.set(reqId, { resolve, reject, timer });
      this.proc!.stdin!.write(payload, (err) => {
        if (err) {
          this.pending.delete(reqId);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async mount(input: HtmlOverlayLayerInput) {
    const id = input.id || "default";
    const result = await this.send({ op: "mount", payload: { ...input, id } }, 30000);
    const screenIndex = typeof result?.screenIndex === "number" ? result.screenIndex : 0;
    this.layers.set(id, { ...input, id, screenIndex, updatedAt: Date.now() });
    return { ...(result ?? { id, mounted: true }), displays: this.displays };
  }

  async evalJs(js: string) {
    return this.send({ op: "eval", js }, 15000);
  }

  async unmount(id: string) {
    this.layers.delete(id);
    if (!this.proc) return { id, unmounted: true };
    return (await this.send({ op: "unmount", id })) ?? { id, unmounted: true };
  }

  async clear() {
    this.layers.clear();
    if (!this.proc) return { cleared: true };
    return (await this.send({ op: "clear" })) ?? { cleared: true };
  }

  async setInteractive(interactive: boolean) {
    this.interactive = interactive;
    return (await this.send({ op: "setInteractive", interactive })) ?? { interactive };
  }

  /** Forward live eye-gaze coordinates (global CG desktop coords) to the Swift overlay helper. */
  async gaze(input: { x: number; y: number; snapped?: boolean; snappedElement?: any }) {
    const x = Number(input?.x);
    const y = Number(input?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("gaze requires numeric x and y");
    }
    return (
      (await this.send(
        {
          cmd: "gaze",
          x,
          y,
          snapped: Boolean(input.snapped),
          snappedElement: input.snappedElement ?? null,
        },
        5000
      )) ?? { forwarded: true }
    );
  }

  getState() {
    return {
      ok: true,
      pid: process.pid,
      running: Boolean(this.proc && !this.proc.killed),
      interactive: this.interactive,
      displays: this.displays,
      layers: Array.from(this.layers.values()),
    };
  }

  async shutdown() {
    this.layers.clear();
    if (this.proc) {
      try {
        await this.send({ op: "quit" }, 2000);
      } catch {
        try {
          this.proc.kill();
        } catch {
          // ignore
        }
      }
      this.proc = null;
      this.readyPromise = null;
    }
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

export async function startOverlayDaemon(port = DEFAULT_OVERLAY_PORT): Promise<http.Server> {
  const host = new NativeOverlayHost();
  await host.ensureRunning();

  const streams = new Set<import("stream").Duplex>();
  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      const url = req.url || "/";
      if (req.method === "GET" && (url === "/health" || url === "/state")) {
        res.end(JSON.stringify(host.getState()));
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        if (url === "/mount") {
          const result = await host.mount(body);
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (url === "/eval") {
          const result = await host.evalJs(body.js || "");
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (url === "/unmount") {
          const result = await host.unmount(body.id || "");
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (url === "/clear") {
          const result = await host.clear();
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (url === "/interactive") {
          const result = await host.setInteractive(Boolean(body.interactive));
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (url === "/gaze") {
          const result = await host.gaze(body);
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (url === "/shutdown") {
          res.end(JSON.stringify({ ok: true, shuttingDown: true }));
          await host.shutdown();
          server.close(() => process.exit(0));
          // Upgraded gaze connections otherwise keep server.close waiting indefinitely.
          for (const stream of streams) stream.destroy();
          return;
        }
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    } catch (err: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    }
  });

  // One JSON line per sample, one newline acknowledgement after Swift accepts it.
  // Keep at most one pending update if a producer outruns the helper.
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (req.url !== "/gaze-stream" || req.headers.upgrade !== "knowhow-gaze") {
      socket.destroy();
      return;
    }
    streams.add(socket);
    socket.once("close", () => streams.delete(socket));
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: knowhow-gaze\r\n\r\n");
    let buffer = "";
    let pending = "";
    let busy = false;
    async function flush() {
      if (busy) return;
      busy = true;
      while (pending && !socket.destroyed) {
        const line = pending;
        pending = "";
        await host.gaze(JSON.parse(line));
        if (!socket.write("\n")) socket.destroy();
      }
      busy = false;
    }
    socket.on("end", () => socket.destroy());
    if (head.length) socket.unshift(head);
    const decoder = new TextDecoder();
    socket.on("data", (chunk) => {
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.length > 65536) return socket.destroy();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      if (lines.length) pending = lines[lines.length - 1];
      flush().catch(() => socket.destroy());
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  const cleanup = async () => {
    await host.shutdown();
    process.exit(0);
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);

  return server;
}

if (require.main === module) {
  startOverlayDaemon().catch((err) => {
    console.error("[overlay-daemon] failed:", err);
    process.exit(1);
  });
}
