import { findBinary, firstLine, run } from "../exec";
import { KeychainBackend, validateName } from "./types";

const ITEM_NOT_FOUND = 44;

/** macOS login keychain via /usr/bin/security. */
export class MacKeychainBackend implements KeychainBackend {
  name = "macOS Keychain";
  private bin = "/usr/bin/security";

  isAvailable() {
    return process.platform === "darwin" && !!(findBinary("security") || this.bin);
  }

  async get(service: string, account: string) {
    validateName("service", service);
    validateName("account", account);
    const r = await run(this.bin, ["find-generic-password", "-s", service, "-a", account, "-w"]);
    if (r.code === ITEM_NOT_FOUND) return undefined;
    if (r.code !== 0) throw new Error(`security find-generic-password failed: ${firstLine(r.stderr)}`);
    return r.stdout.replace(/\r?\n$/, "");
  }

  async set(service: string, account: string, value: string) {
    validateName("service", service);
    validateName("account", account);
    // `-w <value>` on the command line is visible in `ps`. Instead, run
    // `security -i` (interactive mode) and send the command on stdin, with
    // the value hex-encoded (-X) so no quoting/escaping is needed.
    const hex = Buffer.from(value, "utf8").toString("hex");
    const r = await run(this.bin, ["-i"], {
      input: `add-generic-password -U -s ${service} -a ${account} -l knowhow:${service} -X ${hex}\n`,
    });
    if (r.code !== 0 || /error|usage/i.test(r.stderr)) {
      throw new Error(`security add-generic-password failed: ${firstLine(r.stderr) || `exit ${r.code}`}`);
    }
  }

  async delete(service: string, account: string) {
    validateName("service", service);
    validateName("account", account);
    const r = await run(this.bin, ["delete-generic-password", "-s", service, "-a", account]);
    if (r.code === ITEM_NOT_FOUND) return false;
    if (r.code !== 0) throw new Error(`security delete-generic-password failed: ${firstLine(r.stderr)}`);
    return true;
  }
}
