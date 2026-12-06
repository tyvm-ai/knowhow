/**
 * SECURITY (sf4): build a lint invocation from the trusted config template (`lintCommands[ext]`, `$1` = file)
 * WITHOUT interpolating the file name into a shell string.
 *
 * - POSIX: `sh -c <template> sh <file>`: the template keeps its shell features (`&&`, pipes, env vars), and `$1`
 *   is the shell's own positional parameter, so a hostile file name (`x"; touch pwned #.ts`) is data, never code.
 *   Every `$1` / `"$1"` in the template is normalised to `"$1"` so names with spaces stay one argument.
 * - Windows (no sh): the template is split into argv (quotes honoured, no operators) and `$1` replaced per token.
 * - A relative file starting with `-` gets `./` so it can never be read as an option; NUL bytes are rejected.
 */
export interface LintInvocation {
  file: string;
  args: string[];
  /** Human-readable form for logs/agent messages (never executed). */
  display: string;
}

export function safeFileArg(filePath: string): string {
  if (typeof filePath !== "string" || filePath.length === 0) throw new Error("lint: empty file path");
  if (filePath.includes("\0")) throw new Error("lint: file path contains a NUL byte");
  return filePath.startsWith("-") ? `./${filePath}` : filePath;
}

/** Split a command line into argv (single/double quotes, backslash escapes). No expansion, no operators. */
export function splitArgv(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < command.length) {
      cur += command[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

export function buildLintInvocation(
  template: string,
  filePath: string,
  platform: NodeJS.Platform = process.platform
): LintInvocation {
  const arg = safeFileArg(filePath);
  const display = template.includes("$1") ? template.replace(/"?\$1"?/g, JSON.stringify(arg)) : template;
  if (platform === "win32") {
    const argv = splitArgv(template).map((t) => (t.includes("$1") ? t.split("$1").join(arg) : t));
    if (argv.length === 0) throw new Error("lint: empty command");
    return { file: argv[0], args: argv.slice(1), display };
  }
  const script = template.replace(/"?\$1"?/g, '"$1"');
  return { file: "/bin/sh", args: ["-c", script, "sh", arg], display };
}
