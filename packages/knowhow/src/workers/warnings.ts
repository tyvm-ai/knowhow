import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { WORKER_RAW_SHELL_TOOLS } from "./toolAccess";

/**
 * Worker start-up warnings (sf4-cli-worker).
 *
 * - Old `worker.allowedTools` configs that still name the raw shell tools: printed ONCE (state file), not migrated.
 * - `--sandbox`: consent stays automatic, but the warning lists every host directory mounted into the container.
 */

export function warningsStatePath() {
  return path.join(os.homedir(), ".knowhow", "worker-warnings.json");
}

/** Message for a persisted allowedTools list that exposes shell tools without `--full-access`; undefined when nothing to say. */
export function legacyAllowedToolsWarning(configured: string[] | undefined, fullAccess?: boolean) {
  if (fullAccess || !Array.isArray(configured)) return undefined;
  const shell = configured.filter((n) => WORKER_RAW_SHELL_TOOLS.includes(n));
  if (shell.length === 0) return undefined;
  return [
    "⚠️  worker.allowedTools in knowhow.json still lists raw shell tools: " + shell.join(", ") + ".",
    "   Since the shell tools became opt-in, a fresh worker exposes them only with `--full-access`; an explicit list is still honoured as written,",
    "   so this worker KEEPS them and agents can run any command as your user. The config was NOT changed.",
    "   To turn them off remove those names from worker.allowedTools; to turn them on per run use `knowhow worker --full-access`.",
    "   (This warning is shown once.)",
  ].join("\n");
}

/** Host paths a sandbox container gets (`host:container[:mode]` specs). Empty = none. */
export function hostMountsOf(volumes: string[] | undefined) {
  return (volumes ?? [])
    .map((v) => String(v).split(":"))
    .filter((p) => p.length >= 2 && p[0])
    .map((p) => ({ host: p[0], container: p[1], mode: p[2] || "rw" }));
}

/** Warning for `--sandbox` that names the host mounts; undefined when there are none. */
export function sandboxMountsWarning(volumes: string[] | undefined) {
  const mounts = hostMountsOf(volumes);
  if (mounts.length === 0) return undefined;
  return [
    "⚠️  --sandbox isolates the PROCESSES, not these host directories, which agents can read" +
      " and change as your user:",
    ...mounts.map((m) => `   ${m.host} -> ${m.container} (${m.mode})`),
    "   Remove entries from worker.volumes in knowhow.json (or add :ro) to narrow this.",
  ].join("\n");
}

type Seen = Record<string, string>;

function readSeen(file: string): Seen {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Print `text` once per `key` (remembered in ~/.knowhow/worker-warnings.json). Returns true when printed. */
export function warnOnce(
  key: string,
  text: string | undefined,
  print: (t: string) => void = (t) => console.warn(t),
  file = warningsStatePath(),
  now: () => Date = () => new Date()
) {
  if (!text) return false;
  const seen = readSeen(file);
  if (seen[key]) return false;
  print(text);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ ...seen, [key]: now().toISOString() }, null, 2), { mode: 0o600 });
  } catch {
    /* best effort: worst case it prints again */
  }
  return true;
}
