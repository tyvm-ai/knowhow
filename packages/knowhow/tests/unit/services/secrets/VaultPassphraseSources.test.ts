import fs from "fs";
import os from "os";
import path from "path";
import { SecretsService } from "../../../../src/services/secrets/SecretsService";
import { PassphraseSource } from "../../../../src/services/secrets/providers/VaultProvider";
import { SESSION_ENV } from "../../../../src/services/secrets/session";

class MemorySource implements PassphraseSource {
  name = "memory";
  store_ = new Map<string, string>();
  gets = 0;
  async get(group: string) {
    this.gets++;
    return this.store_.get(group);
  }
  async store(group: string, pass: string) {
    this.store_.set(group, pass);
  }
  async forget(group: string) {
    this.store_.delete(group);
  }
}

describe("VaultProvider passphrase sources + rekey", () => {
  let dir: string;
  let passphrase: string;
  let prompts: number;
  const saved = { ...process.env };
  const make = () =>
    new SecretsService({
      vault: { dir, getPassphrase: async () => { prompts++; return passphrase; } },
    });
  /** A new "process": no inherited session handle. */
  const fresh = () => {
    delete process.env[SESSION_ENV];
    return make();
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-pps-"));
    passphrase = "old pass";
    prompts = 0;
    delete process.env[SESSION_ENV];
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
  });

  it("does not consult sources unless the group opts in", async () => {
    await make().vault.set("ai/KEY", "fake-1");
    const s = fresh();
    const src = new MemorySource();
    s.registerPassphraseSource(src);
    prompts = 0;
    expect(await s.resolve("vault://ai/KEY")).toBe("fake-1");
    expect(src.gets).toBe(0);
    expect(prompts).toBe(1);
  });

  it("uses an opted-in source without prompting, and falls back on a wrong passphrase", async () => {
    await make().vault.set("ai/KEY", "fake-1");
    const s1 = make();
    const src = new MemorySource();
    s1.registerPassphraseSource(src);
    await s1.vault.enablePassphraseSource("ai", "memory", "old pass");
    expect(s1.vault.getGroup("ai").passphraseSource).toBe("memory");

    const s2 = fresh();
    s2.registerPassphraseSource(src);
    prompts = 0;
    expect(await s2.resolve("vault://ai/KEY")).toBe("fake-1");
    expect(prompts).toBe(0);

    src.store_.set("ai", "wrong");
    const s3 = fresh();
    s3.registerPassphraseSource(src);
    const spy = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await s3.resolve("vault://ai/KEY")).toBe("fake-1");
    spy.mockRestore();
    expect(prompts).toBe(1);
  });

  it("refuses to enable a source with the wrong passphrase", async () => {
    await make().vault.set("ai/KEY", "fake-1");
    const s = make();
    s.registerPassphraseSource(new MemorySource());
    await expect(s.vault.enablePassphraseSource("ai", "memory", "nope")).rejects.toThrow(/Wrong passphrase/);
    expect(s.vault.getGroup("ai").passphraseSource).toBeUndefined();
  });

  it("without the source module loaded, an opted-in group just prompts", async () => {
    await make().vault.set("ai/KEY", "fake-1");
    make().vault.setGroup("ai", { passphraseSource: "keychain" });
    const s = fresh();
    prompts = 0;
    expect(await s.resolve("vault://ai/KEY")).toBe("fake-1");
    expect(prompts).toBe(1);
  });

  it("disable forgets the stored passphrase", async () => {
    await make().vault.set("ai/KEY", "fake-1");
    const s = make();
    const src = new MemorySource();
    s.registerPassphraseSource(src);
    await s.vault.enablePassphraseSource("ai", "memory", "old pass");
    expect(await s.vault.disablePassphraseSource("ai")).toBe("memory");
    expect(src.store_.has("ai")).toBe(false);
    expect(s.vault.getGroup("ai").passphraseSource).toBeUndefined();
  });

  it("rekey re-encrypts with a new salt/params and updates source + session", async () => {
    const s1 = make();
    await s1.vault.set("ai/KEY", "fake-1");
    const file = s1.vault.groupFile("ai");
    // simulate an older, weaker envelope's params being upgraded
    const before = JSON.parse(fs.readFileSync(file, "utf8"));
    const src = new MemorySource();
    s1.registerPassphraseSource(src);
    await s1.vault.enablePassphraseSource("ai", "memory", "old pass");

    const r = await s1.vault.rekey("ai", "new pass");
    expect(r.sourceUpdated).toBe("memory");
    expect(src.store_.get("ai")).toBe("new pass");
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(after.salt).not.toBe(before.salt);
    expect(after.N).toBe(1 << 15);
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Fresh process, no source: old passphrase fails, new one works
    delete process.env[SESSION_ENV];
    passphrase = "old pass";
    await expect(make().resolve("vault://ai/KEY")).rejects.toThrow(/Wrong passphrase/);
    passphrase = "new pass";
    expect(await make().resolve("vault://ai/KEY")).toBe("fake-1");
  });

  it("rekey updates the session cache for session groups", async () => {
    const s1 = make();
    await s1.vault.set("dev/T", "fake-2");
    await s1.vault.rekey("dev", "new pass");
    // the handle was set by the session cache; a new instance needs no prompt
    expect(process.env[SESSION_ENV]).toBeTruthy();
    prompts = 0;
    expect(await make().resolve("vault://dev/T")).toBe("fake-2");
    expect(prompts).toBe(0);
  });

  it("import never carries a passphraseSource opt-in over", async () => {
    const s1 = make();
    await s1.vault.set("ai/KEY", "fake-1");
    s1.vault.setGroup("ai", { passphraseSource: "keychain" });
    const bundle = s1.vault.exportBundle();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-pps2-"));
    try {
      const s2 = new SecretsService({ vault: { dir: other, getPassphrase: async () => passphrase } });
      await s2.vault.importBundle(bundle);
      expect(s2.vault.getGroup("ai").passphraseSource).toBeUndefined();
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
