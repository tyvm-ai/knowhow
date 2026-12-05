import { SecretsLike } from "./types";
import { KeychainProvider } from "./providers";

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

/**
 * Adds `knowhow secrets keychain enable|disable|status` under the core
 * `secrets` command (if present). Idempotent.
 */
export function addKeychainCommands(program: CommandLike, getSecrets: () => SecretsLike | undefined, provider: () => KeychainProvider) {
  const secretsCmd = program?.commands?.find((c) => c.name() === "secrets");
  if (!secretsCmd || secretsCmd.commands.some((c) => c.name() === "keychain")) return;

  const keychain = secretsCmd
    .command("keychain")
    .description("Store vault group passphrases in the OS keychain (knowhow-module-keychain)");

  const vaultOf = () => {
    const vault = getSecrets()?.vault;
    if (!vault?.enablePassphraseSource || !vault.disablePassphraseSource) {
      throw new Error("This knowhow version does not support vault passphrase sources; upgrade @tyvm/knowhow");
    }
    return vault;
  };

  keychain
    .command("enable <group>")
    .description("Verify the group's passphrase and store it in the keychain (service knowhow-vault)")
    .action(async (group: string) => {
      try {
        if (!provider().isAvailable()) throw new Error("No OS keychain available on this machine");
        await vaultOf().enablePassphraseSource!(group, "keychain");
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
        const old = await vaultOf().disablePassphraseSource!(group);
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
        const vault = secrets?.vault;
        if (!vault) return;
        const groups = vault.listGroups();
        if (!groups.length) return console.log("No vault groups.");
        for (const g of groups) {
          const meta = vault.getGroup(g);
          console.log(`  ${g.padEnd(24)} unlock=${meta.unlock}  passphrase=${meta.passphraseSource || "prompt/env"}`);
        }
      } catch (e: any) {
        fail(e.message);
      }
    });
}
