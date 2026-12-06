import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as readline from "readline";

/** Bump when the wording/risk changes materially: everybody is asked again. */
export const CONSENT_VERSION = 2;

export const ACCEPT_FLAG = "--accept-remote-control";
export const ACCEPT_ENV = "KNOWHOW_ACCEPT_REMOTE_CONTROL";

export type ConsentRecord = {
  version: number;
  /** ISO time the user accepted "agents can control this machine" (typed tools, files, agents). */
  remoteControlAt?: string;
  /** ISO time the user accepted --full-access (raw shell, scripts). Asked separately. */
  fullAccessAt?: string;
};

export function consentPath() {
  return path.join(os.homedir(), ".knowhow", "worker-consent.json");
}

export function readConsent(file = consentPath()): ConsentRecord | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.version === CONSENT_VERSION) return parsed;
  } catch {
    /* none / unreadable: treated as not accepted */
  }
  return undefined;
}

export function writeConsent(record: ConsentRecord, file = consentPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(record, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

export function consentNotice(fullAccess: boolean) {
  const lines = [
    "",
    "⚠️  REMOTE CONTROL WARNING",
    "Running `knowhow worker` makes THIS MACHINE remotely controllable by your Knowhow agents (and anyone who",
    "can act as you or your org through Knowhow): they can read and write files in this folder, run git, start",
    "agents and use any MCP servers configured here. Treat it like an SSH session into this machine.",
    "In short: agents can read and change files and run programs as your user.",
  ];
  if (fullAccess) {
    lines.push(
      "--full-access additionally exposes a raw SHELL (execCommand, scripts): agents can run ANY command as your user."
    );
  }
  lines.push(
    "Recommended for a normal workstation: run the worker in a container/sandbox (`knowhow worker --sandbox`),",
    "or on a dedicated machine/VM. Only continue on this machine if you accept the risk.",
    ""
  );
  return lines.join("\n");
}

export type ConsentDeps = {
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
  read: () => ConsentRecord | undefined;
  write: (r: ConsentRecord) => void;
  ask: (question: string) => Promise<string>;
  print: (text: string) => void;
  now: () => Date;
};

function defaultAsk(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a); }));
}

export function defaultConsentDeps(): ConsentDeps {
  return {
    isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
    env: process.env,
    read: () => readConsent(),
    write: (r) => writeConsent(r),
    ask: defaultAsk,
    print: (t) => console.log(t),
    now: () => new Date(),
  };
}

export type ConsentResult = {
  accepted: boolean;
  source: "flag" | "env" | "persisted" | "prompt" | "declined" | "non-interactive";
  message?: string;
};

/**
 * Informed consent before a worker connects.
 * - `--accept-remote-control` (or KNOWHOW_ACCEPT_REMOTE_CONTROL=1) accepts for this run (covers --full-access too); never persisted.
 * - Otherwise a persisted acceptance for the right level is required (remote control; and separately full access).
 * - Interactive terminals are asked (type "yes"); the answer is persisted. Non-interactive runs fail closed.
 */
export async function ensureWorkerConsent(
  opts: { fullAccess?: boolean; acceptFlag?: boolean },
  deps: ConsentDeps = defaultConsentDeps()
): Promise<ConsentResult> {
  if (opts.acceptFlag) return { accepted: true, source: "flag" };
  const envVal = (deps.env[ACCEPT_ENV] ?? "").toLowerCase();
  if (envVal === "1" || envVal === "true" || envVal === "yes") return { accepted: true, source: "env" };

  const rec = deps.read();
  const haveControl = !!rec?.remoteControlAt;
  const haveFull = !!rec?.fullAccessAt;
  if (haveControl && (!opts.fullAccess || haveFull)) return { accepted: true, source: "persisted" };

  deps.print(consentNotice(!!opts.fullAccess));
  if (!deps.isTTY) {
    return {
      accepted: false,
      source: "non-interactive",
      message: `Remote-control consent is required. Re-run with ${ACCEPT_FLAG} (or set ${ACCEPT_ENV}=1) to accept, or run interactively once.`,
    };
  }
  const q = opts.fullAccess
    ? 'Type "yes" to allow agents to control this machine INCLUDING a raw shell (--full-access): '
    : 'Type "yes" to allow agents to control this machine: ';
  const answer = (await deps.ask(q)).trim().toLowerCase();
  if (answer !== "yes") {
    return { accepted: false, source: "declined", message: "Not accepted; worker not started." };
  }
  const at = deps.now().toISOString();
  deps.write({
    version: CONSENT_VERSION,
    remoteControlAt: rec?.remoteControlAt ?? at,
    ...(opts.fullAccess ? { fullAccessAt: at } : rec?.fullAccessAt ? { fullAccessAt: rec.fullAccessAt } : {}),
  });
  return { accepted: true, source: "prompt" };
}
