import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { setAutoStarter } from "./client";
import { AppName, APP_NAMES, DEFAULT_PORTS, getSettings, portOf } from "./settings";

/** Entry point of each daemon relative to the CanDo repo (checked against each app's package.json `bin`). */
export const APP_ENTRY: Record<AppName, string> = {
  web: "apps/web-cache/dist/cli.js",
  search: "apps/search/dist/cli.js",
  poe: "apps/poe-trade/dist/node/cli.js",
};

export interface StartOptions {
  apps?: AppName[];
  bootstrap?: string;
  dataDir?: string;
  share?: boolean;
  allowPrivate?: boolean;
  /** poe-trade: origin URL (fake or real) */
  origin?: string;
  /** poe-trade: use the real GGG origin (needs POE_USER_AGENT) */
  live?: boolean;
  /** extra raw args per app, appended after the generated ones */
  extraArgs?: Partial<Record<AppName, string[]>>;
  /** ms to wait for the `api http://...` line (default 30000) */
  waitMs?: number;
}

export interface PidRecord {
  app: AppName;
  pid: number;
  startedAt: string;
  apiUrl: string;
  args: string[];
  logFile: string;
}

const dirs = (dataDir: string) => ({
  run: path.join(dataDir, "run"),
  logs: path.join(dataDir, "logs"),
  data: path.join(dataDir, "data"),
});

export const pidFile = (dataDir: string, app: AppName) => path.join(dirs(dataDir).run, `${app}.json`);
export const logFile = (dataDir: string, app: AppName) => path.join(dirs(dataDir).logs, `${app}.log`);

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

export function readPid(dataDir: string, app: AppName): PidRecord | undefined {
  try {
    return JSON.parse(fs.readFileSync(pidFile(dataDir, app), "utf8"));
  } catch {
    return undefined;
  }
}

export function parseApps(v: string | string[] | undefined): AppName[] {
  if (!v) return ["web"];
  const raw = (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean);
  const alias: Record<string, AppName> = { web: "web", "web-cache": "web", search: "search", poe: "poe", "poe-trade": "poe", all: "web" };
  const out: AppName[] = [];
  for (const r of raw) {
    if (r === "all") { out.push(...APP_NAMES); continue; }
    const a = alias[r];
    if (!a) throw new Error(`unknown app "${r}" (expected web, search, poe or all)`);
    out.push(a);
  }
  return [...new Set(out)];
}

export function buildArgs(app: AppName, o: StartOptions, dataDir: string): string[] {
  const s = getSettings();
  const a = ["start", "--data-dir", path.join(dirs(dataDir).data, app), "--api-port", String(portOf(s.urls[app], DEFAULT_PORTS[app]))];
  if (o.bootstrap) a.push("--bootstrap", o.bootstrap);
  if (app === "web" || app === "search") {
    if (o.share) a.push("--share");
    if (o.allowPrivate) a.push("--allow-private");
  }
  if (app === "poe") {
    if (o.origin) a.push("--origin", o.origin);
    else if (o.live) a.push("--live");
  }
  a.push(...(s.startArgs[app] || []), ...(o.extraArgs?.[app] || []));
  return a;
}

async function waitForApi(file: string, startFrom: number, pid: number, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const txt = fs.readFileSync(file, "utf8").slice(startFrom);
      const m = /^api (http:\/\/\S+)/m.exec(txt);
      if (m) return m[1];
    } catch { /* not yet */ }
    if (!isAlive(pid)) throw new Error(`daemon exited during startup; see ${file}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`daemon did not report its API within ${ms}ms; see ${file}`);
}

export interface StartResult {
  app: AppName;
  status: "started" | "already-running";
  pid: number;
  apiUrl: string;
  logFile: string;
}

export async function startDaemon(app: AppName, o: StartOptions = {}): Promise<StartResult> {
  const s = getSettings();
  const dataDir = o.dataDir ? path.resolve(o.dataDir) : s.dataDir;
  const existing = readPid(dataDir, app);
  if (existing && isAlive(existing.pid)) {
    return { app, status: "already-running", pid: existing.pid, apiUrl: existing.apiUrl, logFile: existing.logFile };
  }
  const entry = path.join(s.repoDir, APP_ENTRY[app]);
  if (!fs.existsSync(entry)) {
    throw new Error(
      `CanDo ${app} entry point not found: ${entry}. Build the CanDo repo ("cd ${s.repoDir} && npm install && npm run build") ` +
        `or set CANDO_REPO / config.cando.repoDir.${app === "search" ? " (the search app may not exist in your CanDo checkout yet)" : ""}`
    );
  }
  const d = dirs(dataDir);
  for (const p of [d.run, d.logs, path.join(d.data, app)]) fs.mkdirSync(p, { recursive: true });
  const lf = logFile(dataDir, app);
  const startFrom = fs.existsSync(lf) ? fs.statSync(lf).size : 0;
  const out = fs.openSync(lf, "a");
  const args = buildArgs(app, o, dataDir);
  fs.writeSync(out, `\n--- ${new Date().toISOString()} node ${[entry, ...args].join(" ")}\n`);
  const startFromAfter = fs.fstatSync(out).size;
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: s.repoDir,
    detached: true,
    stdio: ["ignore", out, out],
    env: process.env,
  });
  child.unref();
  fs.closeSync(out);
  if (!child.pid) throw new Error(`failed to spawn ${entry}`);
  try {
    const apiUrl = await waitForApi(lf, Math.max(startFrom, startFromAfter - 1), child.pid, o.waitMs ?? 30_000);
    const rec: PidRecord = { app, pid: child.pid, startedAt: new Date().toISOString(), apiUrl, args, logFile: lf };
    fs.writeFileSync(pidFile(dataDir, app), JSON.stringify(rec, null, 2));
    return { app, status: "started", pid: child.pid, apiUrl, logFile: lf };
  } catch (e) {
    try { process.kill(child.pid, "SIGTERM"); } catch { /* gone */ }
    throw e;
  }
}

export interface StopResult { app: AppName; status: "stopped" | "not-running" | "killed"; pid?: number }

export async function stopDaemon(app: AppName, dataDirOpt?: string): Promise<StopResult> {
  const dataDir = dataDirOpt ? path.resolve(dataDirOpt) : getSettings().dataDir;
  const rec = readPid(dataDir, app);
  if (!rec || !isAlive(rec.pid)) {
    if (rec) fs.rmSync(pidFile(dataDir, app), { force: true });
    return { app, status: "not-running" };
  }
  try { process.kill(rec.pid, "SIGTERM"); } catch { /* raced */ }
  let status: StopResult["status"] = "stopped";
  const deadline = Date.now() + 8000;
  while (isAlive(rec.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(rec.pid)) {
    try { process.kill(rec.pid, "SIGKILL"); } catch { /* gone */ }
    status = "killed";
  }
  fs.rmSync(pidFile(dataDir, app), { force: true });
  return { app, status, pid: rec.pid };
}

export function tailLog(app: AppName, lines = 50, dataDirOpt?: string): string {
  const dataDir = dataDirOpt ? path.resolve(dataDirOpt) : getSettings().dataDir;
  try {
    return fs.readFileSync(logFile(dataDir, app), "utf8").split("\n").slice(-lines - 1).join("\n");
  } catch {
    return "";
  }
}

setAutoStarter(async (app) => {
  await startDaemon(app, {});
});
