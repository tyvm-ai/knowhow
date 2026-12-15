import fs from "fs";
import os from "os";
import path from "path";
import { ToolPolicy, assertValidPolicy, toToolPolicy } from "../services/toolPolicy";

/** Capabilities this worker advertises to the backend (X-Knowhow-Capabilities). */
export const WORKER_CAPABILITIES = ["tool-policy-v1"];

export interface WorkerPolicyConfig {
  toolPolicy?: ToolPolicy | ToolPolicy["rules"];
  toolPolicyFile?: string;
}

function expandHome(p: string) {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * Load the optional worker tool policy: `worker.toolPolicy` (inline JSON) or
 * `worker.toolPolicyFile` (path, relative to cwd). Both may be set: then a call
 * must satisfy both. Invalid policies throw, so a typo never silently opens a worker.
 */
export function loadWorkerToolPolicy(
  worker: WorkerPolicyConfig | undefined,
  cwd = process.cwd()
): ToolPolicy | undefined {
  const policies: ToolPolicy[] = [];
  if (worker?.toolPolicy) {
    policies.push(assertValidPolicy(toToolPolicy(worker.toolPolicy)));
  }
  if (worker?.toolPolicyFile) {
    const file = path.resolve(cwd, expandHome(worker.toolPolicyFile));
    if (!fs.existsSync(file)) {
      throw new Error(`worker.toolPolicyFile not found: ${file}`);
    }
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    policies.push(assertValidPolicy(toToolPolicy(raw)));
  }
  if (policies.length === 0) return undefined;
  if (policies.length === 1) return policies[0];
  return { rules: policies[0].rules, and: policies.slice(1) };
}
