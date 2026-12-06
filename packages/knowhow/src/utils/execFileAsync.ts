import { execFile, ExecFileOptions } from "child_process";

/**
 * SECURITY (CLI-3): run a program with an argument ARRAY - no shell, so file names,
 * container ids, times etc. can never be interpreted as shell syntax.
 * (On Windows `.cmd` shims such as npm need a shell; see services/modules/npmSpec.runNpm.)
 */
export function execFileAsync(
  file: string,
  args: string[] = [],
  options: ExecFileOptions & { encoding?: BufferEncoding | "buffer" } = {}
): Promise<{ stdout: any; stderr: any }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { maxBuffer: 64 * 1024 * 1024, encoding: "utf8", ...options } as any,
      (err, stdout, stderr) => {
        if (err) {
          (err as any).stdout = stdout;
          (err as any).stderr = stderr;
          reject(err);
        } else {
          resolve({
            stdout: options.encoding === "buffer" ? stdout : String(stdout),
            stderr: options.encoding === "buffer" ? stderr : String(stderr),
          });
        }
      }
    );
  });
}
