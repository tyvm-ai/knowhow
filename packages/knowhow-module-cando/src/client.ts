import { AppName, getSettings } from "./settings";

export const APP_LABEL: Record<AppName, string> = {
  web: "web-cache",
  search: "search",
  poe: "poe-trade",
};

/** Thrown when a CanDo daemon does not answer. The message tells the user what to run. */
export class DaemonDownError extends Error {
  constructor(public app: AppName, public url: string, cause?: string) {
    super(
      `CanDo ${APP_LABEL[app]} daemon is not reachable at ${url}${cause ? ` (${cause})` : ""}. ` +
        `Start it with: knowhow cando start --apps ${app}  ` +
        `(or set config.cando.autoStart=true; \`knowhow cando status\` shows what is running).`
    );
    this.name = "DaemonDownError";
  }
}

/** Thrown when the daemon answered with an HTTP error. */
export class DaemonHttpError extends Error {
  constructor(public app: AppName, public status: number, message: string) {
    super(`CanDo ${APP_LABEL[app]} returned ${status}: ${message}`);
    this.name = "DaemonHttpError";
  }
}

export interface CallOptions {
  method?: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Return the raw Response instead of parsing JSON. */
  raw?: boolean;
  timeoutMs?: number;
  /** Never auto-start the daemon for this call (status probes). */
  noAutoStart?: boolean;
}

// Injected by daemons.ts to avoid a circular import; used for autoStart.
let autoStarter: ((app: AppName) => Promise<void>) | undefined;
export function setAutoStarter(fn: (app: AppName) => Promise<void>) {
  autoStarter = fn;
}

async function once(app: AppName, path: string, opts: CallOptions): Promise<any> {
  const s = getSettings();
  const u = new URL(path, s.urls[app] + "/");
  for (const [k, v] of Object.entries(opts.query || {})) {
    if (v != null && v !== "") u.searchParams.set(k, String(v));
  }
  let res: Response;
  try {
    res = await fetch(u, {
      method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
      headers: opts.body !== undefined ? { "content-type": "application/json" } : undefined,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs || s.timeoutMs),
    });
  } catch (e: any) {
    const code = e?.cause?.code || e?.name;
    if (code === "TimeoutError" || code === "AbortError") {
      throw new Error(`CanDo ${APP_LABEL[app]} request to ${u.pathname} timed out`);
    }
    throw new DaemonDownError(app, s.urls[app], e?.cause?.code || e?.message);
  }
  if (opts.raw) return res;
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new DaemonHttpError(app, res.status, data?.error || data?.raw || res.statusText);
  }
  return data;
}

/** Call a daemon; on connection failure optionally start it (autoStart) and retry once. */
export async function callDaemon(app: AppName, path: string, opts: CallOptions = {}): Promise<any> {
  try {
    return await once(app, path, opts);
  } catch (e) {
    if (e instanceof DaemonDownError && !opts.noAutoStart && getSettings().autoStart && autoStarter) {
      await autoStarter(app);
      return once(app, path, opts);
    }
    throw e;
  }
}
