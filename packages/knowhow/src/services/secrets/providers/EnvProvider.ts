import { CredentialProvider, SecretRef } from "../types";

/** `env://NAME` → process.env.NAME (read at resolve time, never written back) */
export class EnvProvider implements CredentialProvider {
  scheme = "env";

  constructor(private source: () => NodeJS.ProcessEnv = () => process.env) {}

  async resolveMany(refs: SecretRef[]) {
    const env = this.source();
    const out: Record<string, string | undefined> = {};
    for (const ref of refs) {
      out[ref.raw] = env[ref.path];
    }
    return out;
  }

  async list() {
    return Object.keys(this.source()).sort();
  }

  missingHint(ref: SecretRef) {
    return `environment variable ${ref.path} is not set`;
  }
}
