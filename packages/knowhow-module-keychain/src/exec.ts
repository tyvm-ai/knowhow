import { spawn } from "child_process";
import fs from "fs";
import path from "path";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a binary WITHOUT a shell. Secret values are only ever passed through
 * `input` (stdin), never argv, so they don't show up in `ps`.
 * Output is returned to the caller and never logged here.
 */
export function run(
  file: string,
  args: string[],
  options: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(file, args, {
      shell: false,
      windowsHide: true,
      env: options.env || process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: 124, stdout, stderr: stderr + "\n(timed out)" });
    }, options.timeoutMs ?? 30_000);
    const finish = (r: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", (e) => finish({ code: 127, stdout, stderr: e.message }));
    child.on("close", (code) => finish({ code: code ?? 1, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}

/** Locate a binary on PATH (sync, no shell). */
export function findBinary(name: string): string | undefined {
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/** First non-empty line of stderr, for error messages (never contains values we passed on stdin). */
export function firstLine(text: string) {
  return (text || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
}
