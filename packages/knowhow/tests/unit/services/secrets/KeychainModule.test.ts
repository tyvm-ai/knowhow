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
  OnePasswordProvider,
  parseKeychainPath,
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
});
