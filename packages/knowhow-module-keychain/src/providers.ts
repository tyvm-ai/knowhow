import { findBinary, firstLine, run } from "./exec";
import { detectBackend, KeychainBackend } from "./backends";
import { CredentialProvider, PassphraseSource, SecretRef } from "./types";

export const DEFAULT_SERVICE = "knowhow";
export const VAULT_PASSPHRASE_SERVICE = "knowhow-vault";

/** `keychain://service/account` or `keychain://account` (service `knowhow`). */
export function parseKeychainPath(p: string) {
  const parts = p.replace(/^\/+/, "").split("/").filter(Boolean);
  if (parts.length === 1) return { service: DEFAULT_SERVICE, account: parts[0] };
  if (parts.length === 2) return { service: parts[0], account: parts[1] };
  throw new Error(`Invalid keychain reference '${p}' (expected keychain://service/account)`);
}

/** OS keychain references: `keychain://service/account`. */
export class KeychainProvider implements CredentialProvider {
  scheme = "keychain";
  aliases = ["keyring"];

  constructor(private backend: KeychainBackend | undefined = detectBackend()) {}

  isAvailable() {
    return !!this.backend;
  }

  get backendName() {
    return this.backend?.name || "none";
  }

  private requireBackend() {
    if (!this.backend) {
      throw new Error(
        "No OS keychain available (macOS `security`, Linux `secret-tool` or Windows PowerShell PasswordVault)"
      );
    }
    return this.backend;
  }

  async resolveMany(refs: SecretRef[]) {
    const backend = this.requireBackend();
    const out: Record<string, string | undefined> = {};
    // Sequential on purpose: keychain CLIs may show an OS permission prompt per item.
    for (const ref of refs) {
      const { service, account } = parseKeychainPath(ref.path);
      out[ref.raw] = await backend.get(service, account);
    }
    return out;
  }

  async set(p: string, value: string) {
    const { service, account } = parseKeychainPath(p);
    await this.requireBackend().set(service, account, value);
  }

  async delete(p: string) {
    const { service, account } = parseKeychainPath(p);
    return this.requireBackend().delete(service, account);
  }

  missingHint(ref: SecretRef) {
    return `Store it with: knowhow secrets set ${ref.raw.trim()}`;
  }
}

/**
 * Supplies vault passphrases from the OS keychain (service `knowhow-vault`,
 * account `<group>`). Core only consults it for groups that opted in with
 * `knowhow secrets keychain enable <group>` (groups.json `passphraseSource: "keychain"`).
 */
export class KeychainPassphraseSource implements PassphraseSource {
  name = "keychain";

  constructor(private backend: KeychainBackend | undefined = detectBackend(), private service = VAULT_PASSPHRASE_SERVICE) {}

  async get(group: string) {
    if (!this.backend) return undefined;
    return this.backend.get(this.service, group);
  }

  async store(group: string, passphrase: string) {
    if (!this.backend) throw new Error("No OS keychain available on this machine");
    await this.backend.set(this.service, group, passphrase);
  }

  async forget(group: string) {
    if (!this.backend) return;
    await this.backend.delete(this.service, group);
  }
}

/** 1Password references through the `op` CLI: `op://vault/item[/section]/field`. */
export class OnePasswordProvider implements CredentialProvider {
  scheme = "op";

  constructor(private bin: string | undefined = findBinary("op")) {}

  isAvailable() {
    return !!this.bin;
  }

  async resolveMany(refs: SecretRef[]) {
    if (!this.bin) throw new Error("1Password CLI `op` not found on PATH");
    const out: Record<string, string | undefined> = {};
    // Sequential: `op` may trigger one biometric/desktop-app approval, then reuses the session.
    for (const ref of refs) {
      const r = await run(this.bin, ["read", "--no-newline", `op://${ref.path.replace(/^\/+/, "")}`], {
        timeoutMs: 120_000,
      });
      if (r.code === 0) {
        out[ref.raw] = r.stdout;
      } else if (/isn't an item|not found|could not find|no item/i.test(r.stderr)) {
        out[ref.raw] = undefined;
      } else {
        throw new Error(`op read failed for ${ref.raw.trim()}: ${firstLine(r.stderr)}`);
      }
    }
    return out;
  }

  missingHint() {
    return "Check the reference with `op item get` and that you are signed in (`op signin`)";
  }
}

/**
 * Bitwarden references through the `bw` CLI: `bw://<item id or name>[/field]`
 * where field is `password` (default), `username`, `notes`, `totp` or a custom field name.
 * Requires an unlocked session (`BW_SESSION`).
 */
export class BitwardenProvider implements CredentialProvider {
  scheme = "bw";

  constructor(private bin: string | undefined = findBinary("bw")) {}

  isAvailable() {
    return !!this.bin;
  }

  async resolveMany(refs: SecretRef[]) {
    if (!this.bin) throw new Error("Bitwarden CLI `bw` not found on PATH");
    const out: Record<string, string | undefined> = {};
    for (const ref of refs) {
      const [item, field = "password"] = ref.path.replace(/^\/+/, "").split("/");
      const builtin = ["password", "username", "notes", "totp", "uri"].includes(field);
      const r = await run(this.bin, builtin ? ["get", field, item] : ["get", "item", item], { timeoutMs: 60_000 });
      if (r.code !== 0) {
        if (/not found/i.test(r.stderr)) {
          out[ref.raw] = undefined;
          continue;
        }
        throw new Error(`bw get failed for ${ref.raw.trim()}: ${firstLine(r.stderr)}`);
      }
      if (builtin) {
        out[ref.raw] = r.stdout.replace(/\r?\n$/, "");
      } else {
        const parsed = JSON.parse(r.stdout);
        out[ref.raw] = (parsed.fields || []).find((f: any) => f.name === field)?.value;
      }
    }
    return out;
  }

  missingHint() {
    return "Check the item with `bw list items --search <name>` and that BW_SESSION is set (`bw unlock`)";
  }
}
