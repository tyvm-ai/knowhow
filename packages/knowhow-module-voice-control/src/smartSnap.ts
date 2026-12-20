/**
 * Smart Snap: asks a persistent macOS Accessibility helper (native/macos_ax_snap.swift) for the nearest interactive
 * element around a gaze point. Everything is best-effort: any failure (not macOS, no binary, AX not trusted, slow
 * reply) resolves to { snapped: false } so gaze tracking is never blocked or broken by it.
 */
import { ChildProcessWithoutNullStreams, spawn as nodeSpawn, spawnSync } from "child_process";
import { existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export interface SnapBounds { x: number; y: number; width: number; height: number }
export interface SnapResult { snapped: boolean; x?: number; y?: number; role?: string; title?: string; bounds?: SnapBounds; error?: string }
/** What the eye-tracking server needs from a snapper (injectable for tests). */
export interface SmartSnapper { query(x: number, y: number, radius: number): Promise<SnapResult>; close(): void; status?(): { available: boolean; error?: string } }

export interface SmartSnapOptions {
  /** Path of the compiled helper. Default: <package>/native/.build/macos_ax_snap, then the cache dir copy. */
  binaryPath?: string;
  platform?: string;
  timeoutMs?: number;
  spawn?: (command: string, args: string[]) => ChildProcessWithoutNullStreams;
  /** Compile the helper when missing (default true when using the default binary path). */
  autoCompile?: boolean;
  cacheDir?: string;
}

const NOT_SNAPPED: SnapResult = { snapped: false };
const SOURCE = join(__dirname, "..", "native", "macos_ax_snap.swift");

export class SmartSnapService implements SmartSnapper {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  /** The query whose reply is awaited; queries are strictly serialized (one in flight, one coalesced waiter). */
  private pending: { resolve: (r: SnapResult) => void; timer: NodeJS.Timeout } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private failed: string | null = null;
  private readonly timeoutMs: number;
  private readonly platform: string;

  constructor(private readonly options: SmartSnapOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 80;
    this.platform = options.platform ?? process.platform;
  }

  status() { return { available: this.platform === "darwin" && !this.failed, error: this.failed ?? undefined }; }

  private binary(): string | null {
    const cacheDir = this.options.cacheDir ?? join(homedir(), ".cache", "knowhow", "eye-tracking");
    const candidates = this.options.binaryPath ? [this.options.binaryPath] : [join(__dirname, "..", "native", ".build", "macos_ax_snap"), join(cacheDir, "macos_ax_snap")];
    const found = candidates.find((p) => existsSync(p));
    if (found) return found;
    if (this.options.autoCompile === false || this.options.binaryPath || !existsSync(SOURCE)) return null;
    try {
      mkdirSync(cacheDir, { recursive: true });
      const out = join(cacheDir, "macos_ax_snap");
      const r = spawnSync("swiftc", ["-O", SOURCE, "-o", out], { timeout: 120000, stdio: "ignore" });
      return r.status === 0 && existsSync(out) ? out : null;
    } catch { return null; }
  }

  private start(): boolean {
    if (this.child) return true;
    if (this.failed || this.platform !== "darwin") return false;
    const bin = this.binary();
    if (!bin) { this.failed = "helper not available (swiftc missing or compile failed)"; return false; }
    try {
      const child = (this.options.spawn ?? ((c, a) => nodeSpawn(c, a, { stdio: ["pipe", "pipe", "ignore"] }) as ChildProcessWithoutNullStreams))(bin, []);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => this.onData(d));
      const dead = (why: string) => { if (this.child === child) { this.child = null; this.buffer = ""; this.settle(NOT_SNAPPED); } this.failed = this.failed ?? why; };
      child.on("error", (e) => dead(e.message));
      child.on("exit", () => { if (this.child === child) { this.child = null; this.buffer = ""; this.settle(NOT_SNAPPED); } });
      child.stdin.on("error", () => undefined);
      this.child = child;
      return true;
    } catch (e: any) {
      this.failed = e?.message ?? "spawn failed";
      return false;
    }
  }

  private settle(result: SnapResult) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.resolve(result);
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (!line) continue;
      // A reply that arrives after its query timed out has no pending waiter and is dropped here, so it can never be
      // mistaken for the next query's answer (the helper is restarted on timeout, see runOne).
      let r: SnapResult = NOT_SNAPPED;
      try { r = JSON.parse(line); } catch { /* ignore garbage */ }
      if (r.error === "not-trusted") this.failed = "Accessibility permission is not granted to the helper";
      this.settle(r && r.snapped === true && Number.isFinite(r.x) && Number.isFinite(r.y) ? r : { snapped: false, error: r?.error });
    }
  }

  private runOne(x: number, y: number, radius: number): Promise<SnapResult> {
    if (!this.start() || !this.child) return Promise.resolve(NOT_SNAPPED);
    const child = this.child;
    return new Promise<SnapResult>((resolve) => {
      const timer = setTimeout(() => {
        // Too slow: give up on this query and restart the helper so its late reply cannot be misattributed.
        this.pending = null;
        if (this.child === child) { this.child = null; this.buffer = ""; try { child.kill(); } catch { /* gone */ } }
        resolve(NOT_SNAPPED);
      }, this.timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      this.pending = { resolve, timer };
      try { child.stdin.write(`${Math.round(x)} ${Math.round(y)} ${Math.round(radius)}\n`); } catch { this.settle(NOT_SNAPPED); }
    });
  }

  query(x: number, y: number, radius: number): Promise<SnapResult> {
    if (this.platform !== "darwin" || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(radius)) return Promise.resolve(NOT_SNAPPED);
    const next = this.queue.then(() => this.runOne(x, y, radius), () => this.runOne(x, y, radius));
    this.queue = next.catch(() => undefined);
    return next;
  }

  close() {
    this.settle(NOT_SNAPPED);
    const child = this.child;
    this.child = null;
    if (child) { try { child.stdin.end(); child.kill(); } catch { /* already gone */ } }
  }
}
