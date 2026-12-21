import fs from "fs";
import os from "os";
import path from "path";
import { findBinary, firstLine, run } from "./exec";
import { detectBackend, KeychainBackend } from "./backends";
import { CredentialProvider, GroupMetaLike, PassphraseSource, SecretRef } from "./types";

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

/** `op://vault/item[/section]/field` → parts. */
export function parseOpRef(ref: string) {
  const m = /^op:\/\/(.+)$/.exec(ref.trim());
  const parts = m ? m[1].split("/").filter(Boolean) : [];
  if (parts.length < 3 || parts.length > 4) {
    throw new Error(`Invalid 1Password reference '${ref}' (expected op://vault/item/field or op://vault/item/section/field)`);
  }
  const [vault, item] = parts;
  return parts.length === 4
    ? { vault, item, section: parts[2], field: parts[3] }
    : { vault, item, section: undefined as string | undefined, field: parts[2] };
}

const OP_NOT_FOUND = /isn't an item|not found|could not find|no item|isn't a vault|doesn't exist/i;

/**
 * Supplies vault passphrases from 1Password through the `op` CLI. Core only
 * consults it for groups that opted in (groups.json
 * `"passphraseSource": "1password"`).
 *
 * Location of the passphrase:
 *  - `passphraseRef` in groups.json (`op://vault/item[/section]/field`), for an item you manage yourself; or
 *  - by default an item titled `knowhow-vault-<group>` (field `password`), looked up in every vault you can see
 *    and created in your default vault (or `$KNOWHOW_OP_VAULT`).
 *
 * Values never go on argv: reads come from stdout and writes go through a 0600 template file that is removed
 * right after `op` exits.
 */
export class OnePasswordPassphraseSource implements PassphraseSource {
  name = "1password";

  constructor(private bin: string | undefined = findBinary("op")) {}

  isAvailable() {
    return !!this.bin;
  }

  static defaultTitle(group: string) {
    return `knowhow-vault-${group}`;
  }

  /** Where the group's passphrase lives (vault undefined = search all vaults / default vault on create). */
  location(group: string, meta?: GroupMetaLike) {
    if (meta?.passphraseRef) return { ...parseOpRef(meta.passphraseRef), custom: true };
    return {
      vault: process.env.KNOWHOW_OP_VAULT || undefined,
      item: OnePasswordPassphraseSource.defaultTitle(group),
      section: undefined as string | undefined,
      field: "password",
      custom: false,
    };
  }

  private requireBin() {
    if (!this.bin) throw new Error("1Password CLI `op` not found on PATH");
    return this.bin;
  }

  private async getItem(item: string, vault?: string): Promise<any | undefined> {
    const args = ["item", "get", item, "--format", "json"];
    if (vault) args.push("--vault", vault);
    const r = await run(this.requireBin(), args, { timeoutMs: 120_000 });
    if (r.code === 0) return JSON.parse(r.stdout);
    if (OP_NOT_FOUND.test(r.stderr)) return undefined;
    throw new Error(`op item get failed: ${firstLine(r.stderr) || `exit ${r.code}`}`);
  }

  private static findField(itemJson: any, field: string, section?: string) {
    const fields: any[] = itemJson?.fields || [];
    const inSection = (f: any) =>
      !section || f.section?.label === section || f.section?.id === section;
    return (
      fields.find((f) => inSection(f) && f.label === field) ||
      fields.find((f) => inSection(f) && f.id === field)
    );
  }

  async get(group: string, meta?: GroupMetaLike) {
    if (!this.bin) return undefined;
    const loc = this.location(group, meta);
    if (loc.custom && meta?.passphraseRef) {
      const r = await run(this.bin, ["read", "--no-newline", meta.passphraseRef.trim()], { timeoutMs: 120_000 });
      if (r.code === 0) return r.stdout || undefined;
      if (OP_NOT_FOUND.test(r.stderr)) return undefined;
      throw new Error(`op read failed for ${meta.passphraseRef.trim()}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
    }
    const item = await this.getItem(loc.item, loc.vault);
    const value = item && OnePasswordPassphraseSource.findField(item, loc.field, loc.section)?.value;
    return typeof value === "string" && value !== "" ? value : undefined;
  }

  /** Run `op` with an item template in a private temp file (never on argv). */
  private async withTemplate(template: unknown, fn: (file: string) => Promise<void>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-op-"));
    const file = path.join(dir, "item.json");
    try {
      fs.chmodSync(dir, 0o700);
      fs.writeFileSync(file, JSON.stringify(template), { mode: 0o600 });
      await fn(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async store(group: string, passphrase: string, meta?: GroupMetaLike) {
    const bin = this.requireBin();
    const loc = this.location(group, meta);
    const existing = await this.getItem(loc.item, loc.vault);
    if (existing) {
      const fields: any[] = (existing.fields ||= []);
      const field = OnePasswordPassphraseSource.findField(existing, loc.field, loc.section);
      if (field) {
        field.value = passphrase;
      } else {
        const section = loc.section
          ? (existing.sections || []).find((s: any) => s.label === loc.section || s.id === loc.section)
          : undefined;
        if (loc.section && !section) {
          throw new Error(`1Password item '${loc.item}' has no section '${loc.section}'`);
        }
        fields.push({
          id: loc.field,
          label: loc.field,
          type: "CONCEALED",
          value: passphrase,
          ...(section ? { section: { id: section.id, label: section.label } } : {}),
        });
      }
      await this.withTemplate(existing, async (file) => {
        const args = ["item", "edit", existing.id || loc.item, "--template", file];
        const vault = existing.vault?.id || loc.vault;
        if (vault) args.push("--vault", vault);
        const r = await run(bin, args, { timeoutMs: 120_000 });
        if (r.code !== 0) throw new Error(`op item edit failed: ${firstLine(r.stderr) || `exit ${r.code}`}`);
      });
      return;
    }
    if (loc.section) {
      throw new Error(`1Password item '${loc.item}' not found; create it (with section '${loc.section}') first`);
    }
    const template = {
      title: loc.item,
      category: "PASSWORD",
      tags: ["knowhow"],
      fields: [
        loc.field === "password"
          ? { id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: passphrase }
          : { id: loc.field, type: "CONCEALED", label: loc.field, value: passphrase },
        { id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain", value: `knowhow vault passphrase for secrets group '${group}'` },
      ],
    };
    await this.withTemplate(template, async (file) => {
      const args = ["item", "create", "--template", file];
      if (loc.vault) args.push("--vault", loc.vault);
      const r = await run(bin, args, { timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(`op item create failed: ${firstLine(r.stderr) || `exit ${r.code}`}`);
    });
  }

  /** Archives the default `knowhow-vault-<group>` item. Items you manage yourself (`passphraseRef`) are left alone. */
  async forget(group: string, meta?: GroupMetaLike) {
    if (!this.bin) return;
    const loc = this.location(group, meta);
    if (loc.custom) return;
    const args = ["item", "delete", loc.item, "--archive"];
    if (loc.vault) args.push("--vault", loc.vault);
    const r = await run(this.bin, args, { timeoutMs: 120_000 });
    if (r.code !== 0 && !OP_NOT_FOUND.test(r.stderr)) {
      throw new Error(`op item delete failed: ${firstLine(r.stderr) || `exit ${r.code}`}`);
    }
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
