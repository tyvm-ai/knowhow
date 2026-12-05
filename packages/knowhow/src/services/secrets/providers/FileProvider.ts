import fs from "fs";
import os from "os";
import path from "path";
import { CredentialProvider, SecretRef } from "../types";

/**
 * `file:///abs/path`, `file://~/path` or `file://relative/path` → trimmed file contents.
 */
export class FileProvider implements CredentialProvider {
  scheme = "file";

  static toPath(refPath: string) {
    if (refPath.startsWith("~/")) return path.join(os.homedir(), refPath.slice(2));
    return path.resolve(refPath);
  }

  async resolveMany(refs: SecretRef[]) {
    const out: Record<string, string | undefined> = {};
    for (const ref of refs) {
      const filePath = FileProvider.toPath(ref.path);
      try {
        out[ref.raw] = fs.readFileSync(filePath, "utf8").trim();
      } catch {
        out[ref.raw] = undefined;
      }
    }
    return out;
  }

  missingHint(ref: SecretRef) {
    return `file ${FileProvider.toPath(ref.path)} could not be read`;
  }
}
