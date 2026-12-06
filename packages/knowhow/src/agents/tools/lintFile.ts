import { getConfig } from "../../config";
import { execFileAsync } from "../../utils/execFileAsync";
import { buildLintInvocation } from "../../utils/lintCommand";

/**
 * Run the configured lint command for a file. SECURITY (sf4): the file name is passed as an argument
 * (`sh -c <template> sh <file>` / argv), never spliced into a shell string, so a hostile file name is data.
 */
export async function lintFile(filePath: string) {
  const config = await getConfig();
  const extension = filePath.split(".").pop();
  if (config.lintCommands && config.lintCommands[extension]) {
    const inv = buildLintInvocation(config.lintCommands[extension], filePath);
    let lintResult = "";
    try {
      const { stdout, stderr } = await execFileAsync(inv.file, inv.args, { cwd: process.cwd() });
      lintResult = `${stdout || ""}${stderr || ""}`;
    } catch (e: any) {
      lintResult = `${e?.stdout || ""}${e?.stderr || ""}` || String(e?.message ?? e);
    }
    if (lintResult) {
      console.log("Lint Result:", lintResult);
    }
    return lintResult;
  }
  return "";
}
