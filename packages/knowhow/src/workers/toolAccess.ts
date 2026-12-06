/**
 * Tools that give the caller a raw shell (directly, or by scripting other tools) on the worker's machine.
 * They are NOT part of the default tool list: a worker only exposes them with `--full-access`, or when
 * they are listed explicitly in `worker.allowedTools` (an explicit config override is always honoured).
 */
export const WORKER_RAW_SHELL_TOOLS = [
  "execCommand",
  "workerExec",
  "executeScript",
  "startScript",
];

/** Remove the raw shell tools from a tool-name list. */
export function withoutRawShellTools(names: string[]) {
  return names.filter((n) => !WORKER_RAW_SHELL_TOOLS.includes(n));
}

/**
 * Resolve which tools a worker exposes.
 * - `fullAccess` (--full-access): every registered tool, including raw shell tools.
 * - else `configured` (worker.allowedTools or a code override such as tunnel mode) is honoured untouched.
 * - else every registered tool minus the raw shell tools (the safe default).
 */
export function resolveWorkerToolNames(
  configured: string[] | undefined,
  allToolNames: string[],
  fullAccess?: boolean
) {
  if (fullAccess) return allToolNames;
  if (configured) return configured;
  return withoutRawShellTools(allToolNames);
}

/** One-line startup notice about shell access (always printed, so the exposure is never silent). */
export function shellNotice(exposed: string[], fullAccess?: boolean) {
  if (fullAccess) {
    return "⚠️  --full-access: ALL tools are exposed, including shell (execCommand, scripts).";
  }
  const hasShell = exposed.some((n) => WORKER_RAW_SHELL_TOOLS.includes(n));
  return hasShell
    ? "⚠️  Shell tools are exposed because worker.allowedTools in knowhow.json lists them. Remove execCommand/executeScript from that list to disable shell."
    : "🔒 Shell tools (execCommand, scripts) are disabled on this worker. Use --full-access to enable all tools.";
}
