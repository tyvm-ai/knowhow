import * as os from "os";
import * as path from "path";

export type AppName = "web" | "search" | "poe";
export const APP_NAMES: AppName[] = ["web", "search", "poe"];

/** `config.cando` in knowhow.json (every key optional). */
export interface CandoConfig {
  webCacheUrl?: string;
  searchUrl?: string;
  poeUrl?: string;
  /** Checkout of the CanDo repo (default ~/dev/cyg or $CANDO_REPO). */
  repoDir?: string;
  /** Start a missing daemon automatically on first tool use. */
  autoStart?: boolean;
  /** Where pid/log/data files live (default ~/.knowhow/cando). */
  dataDir?: string;
  /** Set false to not expose the PoE tool group. */
  poeTools?: boolean;
  /** Extra args for `knowhow cando start` per app (e.g. {"web": ["--share"]}). */
  startArgs?: Partial<Record<AppName, string[]>>;
  /** Per-request timeout in ms (default 60000). */
  timeoutMs?: number;
}

export interface Settings {
  urls: Record<AppName, string>;
  repoDir: string;
  dataDir: string;
  autoStart: boolean;
  poeTools: boolean;
  startArgs: Partial<Record<AppName, string[]>>;
  timeoutMs: number;
}

export const DEFAULT_PORTS: Record<AppName, number> = { web: 4747, search: 4750, poe: 8790 };

let current: CandoConfig = {};

/** Called from register()/init() with the knowhow config. */
export function setConfig(config: any) {
  current = { ...((config && config.cando) || {}) };
}

export function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Env wins over config, config wins over defaults. */
export function getSettings(override: CandoConfig = {}): Settings {
  const c = { ...current, ...override };
  const env = process.env;
  const url = (v: string | undefined, cfg: string | undefined, port: number) =>
    (v || cfg || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  return {
    urls: {
      web: url(env.CANDO_WEB_URL, c.webCacheUrl, DEFAULT_PORTS.web),
      search: url(env.CANDO_SEARCH_URL, c.searchUrl, DEFAULT_PORTS.search),
      poe: url(env.CANDO_POE_URL, c.poeUrl, DEFAULT_PORTS.poe),
    },
    repoDir: expandHome(env.CANDO_REPO || c.repoDir || "~/dev/cyg"),
    dataDir: expandHome(env.CANDO_DATA_DIR || c.dataDir || "~/.knowhow/cando"),
    autoStart:
      env.CANDO_AUTOSTART != null ? env.CANDO_AUTOSTART === "1" : !!c.autoStart,
    poeTools: c.poeTools !== false,
    startArgs: c.startArgs || {},
    timeoutMs: c.timeoutMs || 60_000,
  };
}

export function portOf(url: string, fallback: number): number {
  try {
    const p = new URL(url).port;
    return p ? Number(p) : fallback;
  } catch {
    return fallback;
  }
}
