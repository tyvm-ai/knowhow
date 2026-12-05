import { findBinary, firstLine, run } from "../exec";
import { KeychainBackend, validateName } from "./types";

/** Secret Service (GNOME Keyring / KWallet) via libsecret's `secret-tool`. */
export class SecretToolBackend implements KeychainBackend {
  name = "Secret Service (secret-tool)";

  private bin() {
    return findBinary("secret-tool");
  }

  isAvailable() {
    return process.platform !== "darwin" && process.platform !== "win32" && !!this.bin();
  }

  async get(service: string, account: string) {
    validateName("service", service);
    validateName("account", account);
    const r = await run(this.bin()!, ["lookup", "service", service, "account", account]);
    // secret-tool exits 1 with empty output when nothing matches
    if (r.code !== 0) {
      if (!r.stderr.trim()) return undefined;
      throw new Error(`secret-tool lookup failed: ${firstLine(r.stderr)}`);
    }
    return r.stdout.replace(/\r?\n$/, "");
  }

  async set(service: string, account: string, value: string) {
    validateName("service", service);
    validateName("account", account);
    const r = await run(
      this.bin()!,
      ["store", `--label=knowhow:${service}/${account}`, "service", service, "account", account],
      { input: value }
    );
    if (r.code !== 0) throw new Error(`secret-tool store failed: ${firstLine(r.stderr)}`);
  }

  async delete(service: string, account: string) {
    validateName("service", service);
    validateName("account", account);
    const existed = (await this.get(service, account)) !== undefined;
    const r = await run(this.bin()!, ["clear", "service", service, "account", account]);
    if (r.code !== 0 && r.stderr.trim()) throw new Error(`secret-tool clear failed: ${firstLine(r.stderr)}`);
    return existed;
  }
}
