import fs from "fs";
import os from "os";
import path from "path";
import { collectVaultGroups, ensureLoginGroup, unlockDefaultGroups } from "../../../src/services/secrets/sessionUnlock";
import { setJwtVaultForTests } from "../../../src/auth/jwtVault";
import { VaultProvider } from "../../../src/services/secrets/providers/VaultProvider";

describe("unlockDefaultGroups", () => {
  const originalEnv = { ...process.env };
  let root: string;
  let prompts: number;
  let passphrase: string;

  const lockedVault = () =>
    new VaultProvider({
      dir: path.join(root, "secrets"),
      getPassphrase: async () => {
        prompts++;
        return passphrase;
      },
    });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-unlock-"));
    prompts = 0;
    passphrase = "pw";
    delete process.env.KNOWHOW_SECRETS_SESSION;
    delete process.env.KNOWHOW_JWT;
    delete process.env.KNOWHOW_VAULT_PASSPHRASE;
    const seed = lockedVault();
    await seed.setMany("ai", { OPENAI: "x" });
    await seed.setMany("knowhow", { JWT_DEV: "y" });
    await seed.setMany("tools", { T: "z" });
    prompts = 0;
    delete process.env.KNOWHOW_SECRETS_SESSION; // seeding unlocked the groups: start locked
    setJwtVaultForTests(lockedVault());
  });

  afterEach(() => {
    setJwtVaultForTests(undefined);
    process.env = { ...originalEnv };
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("collects groups from vault:// refs anywhere in the config", () => {
    const groups = collectVaultGroups({
      a: "vault://ai/OPENAI",
      b: [{ c: "vault://tools/T" }, "plain"],
      d: "secret://work/X",
    });
    expect([...groups].sort()).toEqual(["ai", "tools", "work"]);
  });

  it("announces the groups, prompts once for a shared passphrase and exports the session", async () => {
    const log = jest.fn();
    const unlocked = await unlockDefaultGroups({
      config: { k: "vault://ai/OPENAI" },
      log,
      isTTY: true,
    });
    expect(unlocked).toEqual(["ai", "knowhow"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("secrets are required, unlocking: ai, knowhow"));
    expect(prompts).toBe(1);
    expect(process.env.KNOWHOW_SECRETS_SESSION).toBeTruthy();
    // second call: everything already unlocked → no prompt, no message
    log.mockClear();
    expect(await unlockDefaultGroups({ config: { k: "vault://ai/OPENAI" }, log, isTTY: true })).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    expect(prompts).toBe(1);
  });

  it("fails non-interactively with the exact unlock command when the login group is locked", async () => {
    await expect(unlockDefaultGroups({ log: jest.fn(), isTTY: false })).rejects.toThrow(
      /secrets are required but locked: knowhow.*knowhow secrets unlock knowhow/
    );
    expect(prompts).toBe(0);
  });

  it("KNOWHOW_JWT means the login group is not requested", async () => {
    process.env.KNOWHOW_JWT = "env-token";
    expect(await unlockDefaultGroups({ log: jest.fn(), isTTY: false })).toEqual([]);
    expect(prompts).toBe(0);
  });

  it("only warns (no failure) when just optional groups are locked", async () => {
    process.env.KNOWHOW_JWT = "env-token";
    const log = jest.fn();
    expect(await unlockDefaultGroups({ config: { k: "vault://ai/OPENAI" }, log, isTTY: false })).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("knowhow secrets unlock ai"));
  });

  it("ignores groups that do not exist yet and 'always' groups", async () => {
    const vault = lockedVault();
    vault.setGroup("tools", { unlock: "always" } as any);
    setJwtVaultForTests(vault);
    process.env.KNOWHOW_JWT = "env-token";
    const log = jest.fn();
    const unlocked = await unlockDefaultGroups({
      config: { a: "vault://tools/T", b: "vault://missing/NOPE" },
      log,
      isTTY: true,
    });
    expect(unlocked).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    expect(prompts).toBe(0);
  });

  it("reports which group failed to unlock", async () => {
    passphrase = "wrong";
    await expect(unlockDefaultGroups({ log: jest.fn(), isTTY: true })).rejects.toThrow(/Could not unlock: knowhow/);
  });

  it("unlocks groups referenced only in the global part of the merged config", async () => {
    const unlocked = await unlockDefaultGroups({
      config: { local: {}, global: { modelProviders: [{ apiKey: "vault://tools/T" }] } },
      log: jest.fn(),
      isTTY: true,
    });
    expect(unlocked).toEqual(["knowhow", "tools"]);
  });

  it("uses a registered passphrase source instead of prompting", async () => {
    const vault = lockedVault();
    vault.setGroup("ai", { passphraseSource: "fake" });
    vault.setGroup("knowhow", { passphraseSource: "fake" });
    vault.addPassphraseSource({ name: "fake", get: async () => "pw" });
    setJwtVaultForTests(vault);
    const unlocked = await unlockDefaultGroups({ config: { k: "vault://ai/OPENAI" }, log: jest.fn(), isTTY: false });
    expect(unlocked).toEqual(["ai", "knowhow"]);
    expect(prompts).toBe(0);
  });

  describe("missing login group", () => {
    beforeEach(() => {
      fs.rmSync(path.join(root, "secrets", "vault", "knowhow.enc"));
      const meta = JSON.parse(fs.readFileSync(path.join(root, "secrets", "groups.json"), "utf8"));
      delete meta.groups.knowhow;
      fs.writeFileSync(path.join(root, "secrets", "groups.json"), JSON.stringify(meta));
    });

    it("is created silently from a passphrase source of another group and remembered there", async () => {
      const stored: Record<string, string> = {};
      const vault = lockedVault();
      vault.setGroup("ai", { passphraseSource: "fake" });
      vault.addPassphraseSource({
        name: "fake",
        get: async (g) => (g === "ai" ? "pw" : stored[g]),
        store: async (g, p) => {
          stored[g] = p;
        },
      });
      setJwtVaultForTests(vault);
      expect(await ensureLoginGroup({ interactive: false, log: jest.fn() })).toBe(true);
      expect(prompts).toBe(0);
      expect(stored.knowhow).toBe("pw");
      expect(vault.getGroup("knowhow").passphraseSource).toBe("fake");
      // unlocked for this session: storing the JWT needs no prompt
      await vault.set("knowhow/JWT_PROD", "jwt");
      expect(prompts).toBe(0);
      expect(fs.existsSync(path.join(root, "secrets", "vault", "knowhow.enc"))).toBe(true);
    });

    it("is created with one prompt when interactive and no source can supply a passphrase", async () => {
      expect(await ensureLoginGroup({ interactive: true, log: jest.fn() })).toBe(true);
      expect(prompts).toBe(1);
    });

    it("interactive creation uses the keychain source when it is registered and remembers the passphrase", async () => {
      const stored: Record<string, string> = {};
      const vault = lockedVault();
      vault.addPassphraseSource({
        name: "keychain",
        get: async () => undefined,
        store: async (g, p) => {
          stored[g] = p;
        },
      });
      setJwtVaultForTests(vault);
      expect(await ensureLoginGroup({ interactive: true, log: jest.fn() })).toBe(true);
      expect(prompts).toBe(1);
      expect(vault.getGroup("knowhow").passphraseSource).toBe("keychain");
      expect(stored.knowhow).toBe("pw");
    });

    it("drops the passphraseSource claim when the source fails to store", async () => {
      const vault = lockedVault();
      vault.addPassphraseSource({
        name: "keychain",
        get: async () => undefined,
        store: async () => {
          throw new Error("keychain locked");
        },
      });
      setJwtVaultForTests(vault);
      expect(await ensureLoginGroup({ interactive: true, log: jest.fn() })).toBe(true);
      expect(vault.getGroup("knowhow").passphraseSource).toBeUndefined();
    });

    it("is not created without a TTY or source", async () => {
      expect(await ensureLoginGroup({ interactive: false, log: jest.fn() })).toBe(false);
      expect(prompts).toBe(0);
    });
  });
});

describe("configureLoginVault (knowhow login --vault)", () => {
  const originalEnv = { ...process.env };
  let root: string;
  let prompts: number;
  let vault: VaultProvider;

  const memorySource = (name: string) => {
    const store = new Map<string, string>();
    return {
      store,
      source: {
        name,
        get: async (group: string, meta?: any) => store.get(meta?.passphraseRef || group),
        store: async (group: string, pass: string, meta?: any) => {
          store.set(meta?.passphraseRef || group, pass);
        },
        forget: async (group: string, meta?: any) => {
          if (!meta?.passphraseRef) store.delete(group);
        },
      },
    };
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-loginvault-"));
    prompts = 0;
    delete process.env.KNOWHOW_SECRETS_SESSION;
    delete process.env.KNOWHOW_VAULT_PASSPHRASE;
    vault = new VaultProvider({
      dir: path.join(root, "secrets"),
      getPassphrase: async () => {
        prompts++;
        return "pw";
      },
    });
    setJwtVaultForTests(vault);
  });

  afterEach(() => {
    setJwtVaultForTests(undefined);
    process.env = { ...originalEnv };
    fs.rmSync(root, { recursive: true, force: true });
  });

  const { configureLoginVault } = require("../../../src/services/secrets/sessionUnlock");

  it("rejects unknown stores and a missing module with an install hint", async () => {
    await expect(configureLoginVault("lastpass")).rejects.toThrow(/keychain, 1password, prompt/);
    await expect(configureLoginVault("1password")).rejects.toThrow(/knowhow-module-keychain/);
    await expect(configureLoginVault("keychain", { ref: "op://a/b/c" })).rejects.toThrow(/only applies/);
  });

  it("creates the login group with one prompt and keeps the passphrase in the chosen source", async () => {
    const op = memorySource("1password");
    vault.addPassphraseSource(op.source);
    const r = await configureLoginVault("1password", { log: () => {} });
    expect(r.changed).toBe(true);
    expect(prompts).toBe(1);
    expect(vault.getGroup("knowhow").passphraseSource).toBe("1password");
    expect(op.store.get("knowhow")).toBe("pw");
  });

  it("creates the group without prompting from an existing 1Password ref", async () => {
    const op = memorySource("1password");
    op.store.set("op://Private/kh/password", "from-op");
    vault.addPassphraseSource(op.source);
    await configureLoginVault("1password", { ref: "op://Private/kh/password" });
    expect(prompts).toBe(0);
    expect(vault.getGroup("knowhow")).toMatchObject({ passphraseSource: "1password", passphraseRef: "op://Private/kh/password" });
    expect(() => vault.verifyPassphrase("knowhow", "from-op")).not.toThrow();
  });

  it("moves an existing group from keychain to 1password without prompting and removes the keychain copy", async () => {
    const kc = memorySource("keychain");
    const op = memorySource("1password");
    vault.addPassphraseSource(kc.source).addPassphraseSource(op.source);
    await vault.createGroup("knowhow", "pw", { passphraseSource: "keychain" });
    kc.store.set("knowhow", "pw");
    const r = await configureLoginVault("1password");
    expect(r.message).toMatch(/was keychain/);
    expect(prompts).toBe(0);
    expect(vault.getGroup("knowhow").passphraseSource).toBe("1password");
    expect(op.store.get("knowhow")).toBe("pw");
    expect(kc.store.has("knowhow")).toBe(false);

    expect((await configureLoginVault("1password")).changed).toBe(false);
    await configureLoginVault("prompt");
    expect(vault.getGroup("knowhow").passphraseSource).toBeUndefined();
  });
});
