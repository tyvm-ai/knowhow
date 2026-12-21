/**
 * Integration of packages/knowhow-module-keychain with core SecretsService,
 * using an in-memory keychain backend (never touches the real OS keychain)
 * and a fake `op` binary.
 *
 * Excluded from packages/knowhow/tsconfig.json because it imports sources from a
 * sibling package (that would widen tsc's rootDir and change the ts_build layout).
 * Jest still runs it (babel); the module is type-checked by its own tsc.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { SecretsService } from "../../../../src/services/secrets/SecretsService";
import { SESSION_ENV } from "../../../../src/services/secrets/session";
import {
  KeychainBackend,
  KeychainPassphraseSource,
  KeychainProvider,
  OnePasswordPassphraseSource,
  OnePasswordProvider,
  parseKeychainPath,
  parseOpRef,
  registerWithSecrets,
} from "../../../../../knowhow-module-keychain/src";

class MemoryBackend implements KeychainBackend {
  name = "memory";
  items = new Map<string, string>();
  isAvailable() {
    return true;
  }
  async get(s: string, a: string) {
    return this.items.get(`${s}/${a}`);
  }
  async set(s: string, a: string, v: string) {
    this.items.set(`${s}/${a}`, v);
  }
  async delete(s: string, a: string) {
    return this.items.delete(`${s}/${a}`);
  }
}

describe("knowhow-module-keychain", () => {
  let dir: string;
  let prompts: number;
  const saved = { ...process.env };
  const make = () =>
    new SecretsService({
      vault: { dir, getPassphrase: async () => { prompts++; return "fake pass"; } },
    });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-kc-"));
    prompts = 0;
    delete process.env[SESSION_ENV];
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
  });

  it("parses keychain paths with the default service", () => {
    expect(parseKeychainPath("OPENAI")).toEqual({ service: "knowhow", account: "OPENAI" });
    expect(parseKeychainPath("svc/acct")).toEqual({ service: "svc", account: "acct" });
    expect(() => parseKeychainPath("a/b/c")).toThrow(/Invalid keychain/);
  });

  it("resolves keychain:// refs and reports missing ones", async () => {
    const backend = new MemoryBackend();
    const s = make();
    s.register(new KeychainProvider(backend));
    await s.getProvider("keychain")!.set!("knowhow/API", "fake-kc");
    expect(await s.resolve("keychain://API")).toBe("fake-kc");
    expect(await s.resolve("keyring://knowhow/API")).toBe("fake-kc");
    await expect(s.resolve("keychain://knowhow/NOPE")).rejects.toThrow(/knowhow secrets set/);
  });

  it("vault passphrase comes from the keychain only for opted-in groups", async () => {
    const backend = new MemoryBackend();
    await make().vault.set("ai/KEY", "fake-1");
    await make().vault.set("other/KEY", "fake-2");

    const s1 = make();
    s1.registerPassphraseSource(new KeychainPassphraseSource(backend));
    await s1.vault.enablePassphraseSource("ai", "keychain", "fake pass");
    expect(backend.items.get("knowhow-vault/ai")).toBe("fake pass");

    delete process.env[SESSION_ENV];
    const s2 = make();
    s2.registerPassphraseSource(new KeychainPassphraseSource(backend));
    prompts = 0;
    expect(await s2.resolve("vault://ai/KEY")).toBe("fake-1");
    expect(prompts).toBe(0);
    expect(await s2.resolve("vault://other/KEY")).toBe("fake-2");
    expect(prompts).toBe(1);
  });

  it("registerWithSecrets is idempotent and never throws without backends", () => {
    const s = make();
    expect(() => {
      registerWithSecrets(s as any);
      registerWithSecrets(s as any);
      registerWithSecrets(undefined);
    }).not.toThrow();
  });

  it("op:// resolves through the op CLI (fake binary), values via stdout only", async () => {
    if (process.platform === "win32") return;
    const bin = path.join(dir, "op");
    fs.writeFileSync(
      bin,
      '#!/bin/sh\nif [ "$3" = "op://Dev/Item/password" ]; then printf fake-op; exit 0; fi\necho "\\"x\\" isn\'t an item" >&2; exit 1\n',
      { mode: 0o755 }
    );
    const s = make();
    s.register(new OnePasswordProvider(bin));
    expect(await s.resolve("op://Dev/Item/password")).toBe("fake-op");
    await expect(s.resolve("op://Dev/Missing/password")).rejects.toThrow(/op item get/);
  });

  describe("1password passphrase source (fake op CLI)", () => {
    // Minimal `op` stand-in: items live in $FAKE_OP_DB (JSON keyed by title). Supports
    // `read op://v/item/field`, `item get <title> --format json`, `item create --template f`,
    // `item edit <id> --template f` and `item delete <title> --archive`. Logs argv to $FAKE_OP_LOG.
    const fakeOp = `#!/usr/bin/env node
const fs = require("fs");
const db = process.env.FAKE_OP_DB;
const load = () => (fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, "utf8")) : {});
const save = (d) => fs.writeFileSync(db, JSON.stringify(d));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_OP_LOG, JSON.stringify(a) + "\\n");
const items = load();
const notFound = (t) => { process.stderr.write('"' + t + '" isn\\'t an item in any vault.\\n'); process.exit(1); };
const tpl = () => JSON.parse(fs.readFileSync(a[a.indexOf("--template") + 1], "utf8"));
if (a[0] === "read") {
  const [, , item, field] = a[2].replace("op://", "/").split("/");
  const it = items[item]; if (!it) notFound(item);
  const f = it.fields.find((x) => x.label === field); if (!f) notFound(field);
  process.stdout.write(f.value);
} else if (a[0] === "item" && a[1] === "get") {
  const it = items[a[2]] || Object.values(items).find((x) => x.id === a[2]); if (!it) notFound(a[2]);
  process.stdout.write(JSON.stringify(it));
} else if (a[0] === "item" && a[1] === "create") {
  const t = tpl(); t.id = "id-" + t.title; items[t.title] = t; save(items);
} else if (a[0] === "item" && a[1] === "edit") {
  const t = tpl(); const it = Object.values(items).find((x) => x.id === a[2]); if (!it) notFound(a[2]);
  items[it.title] = { ...t, title: it.title, id: it.id }; save(items);
} else if (a[0] === "item" && a[1] === "delete") {
  if (!items[a[2]]) notFound(a[2]); delete items[a[2]]; save(items);
} else { process.stderr.write("unsupported\\n"); process.exit(2); }
`;
    let bin: string;
    let db: string;
    let log: string;
    const items = () => JSON.parse(fs.readFileSync(db, "utf8"));

    beforeEach(() => {
      bin = path.join(dir, "op");
      db = path.join(dir, "op-db.json");
      log = path.join(dir, "op-log.txt");
      fs.writeFileSync(bin, fakeOp, { mode: 0o755 });
      fs.writeFileSync(log, "");
      process.env.FAKE_OP_DB = db;
      process.env.FAKE_OP_LOG = log;
    });

    const withSource = () => {
      const s = make();
      s.registerPassphraseSource(new OnePasswordPassphraseSource(bin));
      return s;
    };

    it("parses op references", () => {
      expect(parseOpRef("op://Private/kv/password")).toEqual({ vault: "Private", item: "kv", section: undefined, field: "password" });
      expect(parseOpRef("op://Private/kv/sec/pw")).toEqual({ vault: "Private", item: "kv", section: "sec", field: "pw" });
      expect(() => parseOpRef("op://Private/kv")).toThrow(/Invalid 1Password/);
    });

    it("default item: enable creates knowhow-vault-<group>, later runs unlock without a prompt, disable archives", async () => {
      if (process.platform === "win32") return;
      await make().vault.set("ai/KEY", "fake-1");
      const s1 = withSource();
      expect(await s1.vault.enablePassphraseSource("ai", "1password")).toEqual({ stored: true });
      expect(items()["knowhow-vault-ai"].fields[0].value).toBe("fake pass");
      expect(s1.vault.getGroup("ai").passphraseSource).toBe("1password");
      // the passphrase never goes on argv
      expect(fs.readFileSync(log, "utf8")).not.toContain("fake pass");

      s1.vault.lock();
      delete process.env[SESSION_ENV];
      prompts = 0;
      const s2 = withSource();
      expect(await s2.resolve("vault://ai/KEY")).toBe("fake-1");
      expect(prompts).toBe(0);

      // rekey updates the item in place
      await s2.vault.rekey("ai", "new pass");
      expect(items()["knowhow-vault-ai"].fields.find((f: any) => f.label === "password").value).toBe("new pass");

      await s2.vault.disablePassphraseSource("ai");
      expect(items()["knowhow-vault-ai"]).toBeUndefined();
      expect(s2.vault.getGroup("ai").passphraseSource).toBeUndefined();
    });

    it("passphraseRef: uses an existing item you manage without prompting or writing, and never deletes it", async () => {
      if (process.platform === "win32") return;
      await make().vault.set("ai/KEY", "fake-1");
      fs.writeFileSync(
        db,
        JSON.stringify({ mine: { id: "id-mine", title: "mine", fields: [{ id: "password", label: "password", value: "fake pass" }] } })
      );
      const s1 = withSource();
      prompts = 0;
      const r = await s1.vault.enablePassphraseSource("ai", "1password", undefined, { passphraseRef: "op://Private/mine/password" });
      expect(r).toEqual({ stored: false });
      expect(prompts).toBe(0);
      expect(s1.vault.getGroup("ai")).toMatchObject({ passphraseSource: "1password", passphraseRef: "op://Private/mine/password" });

      s1.vault.lock();
      delete process.env[SESSION_ENV];
      const s2 = withSource();
      expect(await s2.resolve("vault://ai/KEY")).toBe("fake-1");
      expect(prompts).toBe(0);

      await s2.vault.disablePassphraseSource("ai");
      expect(items().mine).toBeDefined();
      expect(s2.vault.getGroup("ai").passphraseRef).toBeUndefined();
    });

    it("a wrong passphrase in 1Password falls back to the prompt", async () => {
      if (process.platform === "win32") return;
      await make().vault.set("ai/KEY", "fake-1");
      const s1 = withSource();
      await s1.vault.enablePassphraseSource("ai", "1password");
      const d = items();
      d["knowhow-vault-ai"].fields[0].value = "stale";
      fs.writeFileSync(db, JSON.stringify(d));
      s1.vault.lock();
      delete process.env[SESSION_ENV];
      prompts = 0;
      const s2 = withSource();
      expect(await s2.resolve("vault://ai/KEY")).toBe("fake-1");
      expect(prompts).toBe(1);
    });

    it("rejects an invalid --ref before touching anything", async () => {
      const s = withSource();
      await make().vault.set("ai/KEY", "fake-1");
      await expect(
        s.vault.enablePassphraseSource("ai", "1password", undefined, { passphraseRef: "op://bad" })
      ).rejects.toThrow(/Invalid 1Password/);
    });
  });
});
