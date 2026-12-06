import { execFile } from "child_process";
import { TypedToolError } from "./confine";

export const DEFAULT_MAX_OUTPUT = 1024 * 1024;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** Clean, non-interactive environment for git (no prompts, stable output, no literal-pathspec surprises). */
export function gitEnv(readOnly: boolean, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    SSH_ASKPASS: "true",
    LC_ALL: "C",
    ...(readOnly ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
    ...extra,
  };
}

/**
 * Run a program with an argv array. Never uses a shell: `execFile` only, `shell` is always false.
 * Output is capped at `maxBytes` (`truncated: true` when cut).
 */
export function runArgv(
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; maxBytes?: number; env?: NodeJS.ProcessEnv }
): Promise<RunResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_OUTPUT;
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 30_000,
        maxBuffer: maxBytes * 2,
        env: opts.env ?? gitEnv(true),
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        const out = String(stdout ?? "");
        const truncated = out.length > maxBytes;
        const anyErr = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        const code = !anyErr ? 0 : typeof anyErr.code === "number" ? anyErr.code : 1;
        const bufferExceeded = anyErr && anyErr.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolve({
          code: bufferExceeded ? 0 : code,
          stdout: truncated || bufferExceeded ? out.slice(0, maxBytes) : out,
          stderr: String(stderr ?? "") || (anyErr && typeof anyErr.code === "string" && !bufferExceeded ? anyErr.message : ""),
          truncated: truncated || !!bufferExceeded,
        });
      }
    );
  });
}

export function runGit(
  root: string,
  args: string[],
  opts: { readOnly?: boolean; timeoutMs?: number; maxBytes?: number; env?: NodeJS.ProcessEnv } = {}
) {
  const readOnly = opts.readOnly ?? false;
  return runArgv("git", args, {
    cwd: root,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    env: opts.env ?? gitEnv(readOnly),
  });
}

/** Combined text a user would have seen in a terminal. */
export function combined(r: RunResult) {
  return `${r.stdout}${r.stderr && r.stdout && !r.stdout.endsWith("\n") ? "\n" : ""}${r.stderr}`;
}

/** Throw a typed error when git failed. */
export function mustSucceed(r: RunResult, code: string) {
  if (r.code !== 0) throw new TypedToolError(code, combined(r).trim() || `git exited with ${r.code}`);
  return r;
}
