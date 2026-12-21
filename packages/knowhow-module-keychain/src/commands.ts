import { SecretsLike } from "./types";
import { KeychainProvider, OnePasswordPassphraseSource, parseOpRef } from "./providers";

type CommandLike = {
  name(): string;
  commands: CommandLike[];
  command(spec: string): CommandLike;
  description(text: string): CommandLike;
  option(flags: string, description?: string): CommandLike;
  action(fn: (...args: any[]) => any): CommandLike;
};

function fail(message: string) {
  console.error(`✖ ${message}`);
  process.exitCode = 1;
}

function vaultOf(getSecrets: () => SecretsLike | undefined) {
  const vault = getSecrets()?.vault;
  if (!vault?.enablePassphraseSource || !vault.disablePassphraseSource) {
    throw new Error("This knowhow version does not support vault passphrase sources; upgrade @tyvm/knowhow");
  }
  return vault;
}

function printGroups(getSecrets: () => SecretsLike | undefined) {
  const vault = getSecrets()?.vault;
  if (!vault) return;
  const groups = vault.listGroups();
  if (!groups.length) return console.log("No vault groups.");
  for (const g of groups) {
    const meta = vault.getGroup(g);
    const ref = meta.passphraseRef ? ` (${meta.passphraseRef})` : "";
    console.log(`  ${g.padEnd(24)} unlock=${meta.unlock}  passphrase=${meta.passphraseSource || "prompt/env"}${ref}`);
  }
}

/**
 * Adds `knowhow secrets keychain enable|disable|status` and
 * `knowhow secrets 1password enable|disable|status` under the core `secrets`
 * command (if present). Idempotent.
 */
export function addKeychainCommands(program: CommandLike, getSecrets: () => SecretsLike | undefined, provider: () => KeychainProvider) {
  const secretsCmd = program?.commands?.find((c) => c.name() === "secrets");
  if (!secretsCmd) return;

  if (!secretsCmd.commands.some((c) => c.name() === "keychain")) {
    const keychain = secretsCmd
      .command("keychain")
      .description("Store vault group passphrases in the OS keychain (knowhow-module-keychain)");

    keychain
      .command("enable <group>")
      .description("Verify the group's passphrase and store it in the keychain (service knowhow-vault)")
      .action(async (group: string) => {
        try {
          if (!provider().isAvailable()) throw new Error("No OS keychain available on this machine");
          await vaultOf(getSecrets).enablePassphraseSource!(group, "keychain");
          console.log(`✓ Vault group '${group}' now unlocks from the ${provider().backendName}`);
        } catch (e: any) {
          fail(e.message);
        }
      });

    keychain
      .command("disable <group>")
      .description("Remove the group's passphrase from the keychain and stop using it")
      .action(async (group: string) => {
        try {
          const old = await vaultOf(getSecrets).disablePassphraseSource!(group);
          console.log(old ? `✓ Vault group '${group}' no longer uses '${old}'` : `Group '${group}' had no passphrase source`);
        } catch (e: any) {
          fail(e.message);
        }
      });

    keychain
      .command("status")
      .description("Show the keychain backend and which vault groups use it")
      .action(async () => {
        try {
          const secrets = getSecrets();
          console.log(`Keychain backend: ${provider().backendName}`);
          console.log(`keychain:// provider: ${secrets?.getProvider("keychain") ? "registered" : "not registered"}`);
          console.log(`op:// provider: ${secrets?.getProvider("op") ? "registered" : "not registered (op CLI not found)"}`);
          console.log(`bw:// provider: ${secrets?.getProvider("bw") ? "registered" : "not registered (bw CLI not found)"}`);
          printGroups(getSecrets);
        } catch (e: any) {
          fail(e.message);
        }
      });
  }

  if (!secretsCmd.commands.some((c) => c.name() === "1password")) {
    const op = secretsCmd
      .command("1password")
      .description("Store / read vault group passphrases in 1Password via the `op` CLI (knowhow-module-keychain)");

    const requireOp = () => {
      const source = getSecrets()?.vault?.getPassphraseSource?.("1password");
      if (!source) throw new Error("1Password CLI `op` not found on PATH (install it and run `op signin`)");
      return source as OnePasswordPassphraseSource;
    };

    op
      .command("enable <group>")
      .description(
        "Use 1Password for the group's passphrase. Without --ref: item 'knowhow-vault-<group>' (created if missing). " +
          "With --ref: read an existing op:// field you manage (stored there if empty)"
      )
      .option("--ref <op-ref>", "op://vault/item/field (or op://vault/item/section/field) holding the passphrase")
      .action(async (group: string, opts: { ref?: string }) => {
        try {
          requireOp();
          if (opts.ref) parseOpRef(opts.ref);
          const result = await vaultOf(getSecrets).enablePassphraseSource!(group, "1password", undefined, {
            passphraseRef: opts.ref,
          });
          const where = opts.ref || `1Password item '${OnePasswordPassphraseSource.defaultTitle(group)}'`;
          const how = result && result.stored === false ? "using the passphrase already in" : "stored in";
          console.log(`✓ Vault group '${group}' now unlocks from 1Password (${how} ${where})`);
        } catch (e: any) {
          fail(e.message);
        }
      });

    op
      .command("disable <group>")
      .description("Stop using 1Password for the group (archives the default item; a --ref item is left alone)")
      .action(async (group: string) => {
        try {
          const old = await vaultOf(getSecrets).disablePassphraseSource!(group);
          console.log(old ? `✓ Vault group '${group}' no longer uses '${old}'` : `Group '${group}' had no passphrase source`);
        } catch (e: any) {
          fail(e.message);
        }
      });

    op
      .command("status")
      .description("Show whether the op CLI is available and which vault groups use which passphrase source")
      .action(async () => {
        try {
          const available = !!getSecrets()?.vault?.getPassphraseSource?.("1password");
          console.log(`1password passphrase source: ${available ? "registered" : "not registered (op CLI not found)"}`);
          printGroups(getSecrets);
        } catch (e: any) {
          fail(e.message);
        }
      });
  }
}
