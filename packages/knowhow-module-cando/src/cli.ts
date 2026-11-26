import type { Command } from "commander";
import { parseApps, startDaemon, stopDaemon, tailLog, readPid, isAlive } from "./daemons";
import { APP_NAMES, getSettings } from "./settings";
import { candoGet, candoHistory, candoSearch, candoPublish, candoStatus } from "./tools";

const print = (v: unknown) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));

function run(fn: (...a: any[]) => Promise<void>) {
  return async (...a: any[]) => {
    try {
      await fn(...a);
    } catch (e: any) {
      console.error(e?.message || e);
      process.exitCode = 1;
    }
  };
}

/**
 * `knowhow cando <verb>`: manage the local CanDo daemons and call them.
 * Thin HTTP client: no libp2p in Knowhow. Idempotent (register() may run twice).
 */
export function registerCandoCli(program: Command): void {
  if ((program.commands || []).some((c: any) => c.name && c.name() === "cando")) return;

  const cmd = program
    .command("cando")
    .description("CanDo p2p network: start/stop local daemons, get/search/publish through them");

  cmd
    .command("start")
    .description("Spawn the CanDo daemons (web-cache :4747, search :4750, poe-trade :8790) as background processes")
    .option("--apps <list>", "comma list of web,search,poe (or all)", "web")
    .option("--bootstrap <multiaddrs>", "bootstrap peers (comma separated multiaddrs)")
    .option("--data-dir <dir>", "pid/log/data directory (default ~/.knowhow/cando)")
    .option("--share", "let the daemon share captures/index with peers (web, search)")
    .option("--allow-private", "allow localhost/private hosts (tests, demos)")
    .option("--origin <url>", "poe-trade: trade origin URL (e.g. a fake origin)")
    .option("--live", "poe-trade: use the real pathofexile.com (needs POE_USER_AGENT)")
    .option("--extra <app=args>", "extra raw args for an app, e.g. 'web=--deny-list x.txt' (repeatable)", (v: string, acc: string[]) => [...acc, v], [] as string[])
    .action(run(async (opts) => {
      const extraArgs: any = {};
      for (const e of opts.extra || []) {
        const i = e.indexOf("=");
        if (i < 0) throw new Error(`bad --extra ${e} (expected app=args)`);
        extraArgs[parseApps(e.slice(0, i))[0]] = e.slice(i + 1).split(/\s+/).filter(Boolean);
      }
      for (const app of parseApps(opts.apps)) {
        const r = await startDaemon(app, { ...opts, extraArgs });
        console.log(`${app}: ${r.status} pid=${r.pid} api=${r.apiUrl} log=${r.logFile}`);
      }
    }));

  cmd
    .command("status")
    .description("Which daemons are up (peer ids, stats)")
    .option("--json", "print JSON")
    .action(run(async (opts) => {
      const st = await candoStatus();
      if (opts.json) return print(st);
      const dir = getSettings().dataDir;
      for (const app of APP_NAMES) {
        const d = (st as any)[app];
        const pid = readPid(dir, app);
        const managed = pid && isAlive(pid.pid) ? ` pid=${pid.pid}` : "";
        console.log(`${app.padEnd(7)} ${d.up ? "UP  " : "DOWN"} ${d.url}${managed}${d.peerId ? ` peer=${d.peerId}` : ""}${d.up ? "" : `  -> ${d.start}`}`);
        if (d.up && d.stats) console.log(`        ${JSON.stringify(d.stats)}`);
      }
    }));

  cmd
    .command("stop")
    .description("Stop the daemons started by `knowhow cando start`")
    .option("--apps <list>", "comma list (default all)", "all")
    .option("--data-dir <dir>", "pid/log/data directory")
    .action(run(async (opts) => {
      for (const app of parseApps(opts.apps)) {
        const r = await stopDaemon(app, opts.dataDir);
        console.log(`${app}: ${r.status}${r.pid ? ` (pid ${r.pid})` : ""}`);
      }
    }));

  cmd
    .command("logs [app]")
    .description("Tail a daemon log (web|search|poe)")
    .option("-n, --lines <n>", "lines", "50")
    .option("--data-dir <dir>", "pid/log/data directory")
    .action(run(async (app: string | undefined, opts) => {
      for (const a of parseApps(app || "web")) {
        const t = tailLog(a, Number(opts.lines), opts.dataDir);
        console.log(t || `(no log for ${a} yet)`);
      }
    }));

  cmd
    .command("get <url>")
    .description("Fetch a page through the CanDo cache")
    .option("--format <f>", "text | html | json", "text")
    .option("--max-age <d>", "e.g. 1h")
    .option("--mode <m>", "cache-first | cache-only | origin")
    .option("--json", "print the full tool result as JSON")
    .action(run(async (url: string, opts) => {
      const r = await candoGet({ url, format: opts.format, maxAge: opts.maxAge, mode: opts.mode });
      if (opts.json) return print(r);
      const body = r.html ?? r.text ?? "";
      console.log(body);
      console.error(`-- ${r.title ?? ""} source=${r.provenance.source} observer=${r.provenance.observer} observedAt=${r.provenance.observedAt} agreement=${r.provenance.agreement}`);
    }));

  cmd
    .command("history <url>")
    .description("Known captures of a URL")
    .action(run(async (url: string) => print(await candoHistory({ url }))));

  cmd
    .command("search <query...>")
    .description("Search the CanDo network")
    .option("--limit <n>", "max results", "10")
    .option("--domain <d>", "restrict to a domain")
    .option("--json", "print JSON")
    .action(run(async (q: string[], opts) => {
      const r = await candoSearch({ query: q.join(" "), limit: Number(opts.limit), domain: opts.domain });
      if (opts.json) return print(r);
      for (const x of r.results) console.log(`${Number(x.score).toFixed(3)}  ${x.title ?? x.url ?? x.logicalId}\n       ${x.url ?? ""}  ${x.observer ?? ""}  ${x.observedAt ?? ""}\n       ${String(x.snippet ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
      console.log(`${r.results.length} result(s), asked ${r.asked?.length ?? 0}, answered ${r.answered?.length ?? 0}, ${r.tookMs ?? "?"}ms`);
    }));

  cmd
    .command("publish <url>")
    .description("Capture and index a PUBLIC page (daemon enforces the sharing policy)")
    .action(run(async (url: string) => print(await candoPublish({ url }))));
}
