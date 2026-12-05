import fs from "fs";
import { Command } from "commander";
import { SecretsService } from "../services/secrets/SecretsService";
import { VaultProvider, UnlockPolicy } from "../services/secrets/providers/VaultProvider";
import { readHidden, readStdin } from "../services/secrets/prompt";
import { SESSION_ENV } from "../services/secrets/session";

/** Lazily use the core singleton so modules' registered providers apply. */
function secrets(): SecretsService {
  return require("../services").services().Secrets;
}

function fail(err: any): never {
  console.error(`✗ ${err?.message || err}`);
  process.exit(1);
}

/** Accepts `group/NAME`, `NAME` (default group) or `vault://group/NAME` / `secret://…`. */
function toVaultPath(ref: string) {
  const m = /^(vault|secret):\/\/(.+)$/i.exec(ref);
  return m ? m[2] : ref;
}

/**
 * A reference to a non-vault provider that can store values (e.g. `keychain://svc/acct`
 * from knowhow-module-keychain). Returns undefined for vault paths.
 */
function externalProvider(ref: string) {
  const s = secrets();
  const parsed = s.parse(ref);
  if (!parsed) return undefined;
  const provider = s.getProvider(parsed.scheme);
  if (!provider || provider === s.vault) return undefined;
  return { parsed, provider };
}

async function readValue(name: string): Promise<string> {
  if (!process.stdin.isTTY) return readStdin();
  return readHidden(`Value for ${name}: `);
}

function parseNameMap(input?: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pair of (input || "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const [from, to] = pair.split("=");
    if (!from || !to) throw new Error(`Invalid --name-map entry '${pair}' (expected ENV_NAME=SECRET_NAME)`);
    map[from.trim()] = to.trim();
  }
  return map;
}

export function addSecretsCommand(program: Command) {
  const cmd = program
    .command("secrets")
    .description("Local encrypted secrets vault (groups, import from env, backup)");

  cmd
    .command("set <ref>")
    .description("Store a secret (group/NAME). Value is read from a hidden prompt or stdin, never from args")
    .option("--unlock <policy>", "Group unlock policy when creating the group: session|always")
    .action(async (ref: string, opts) => {
      try {
        const external = externalProvider(ref);
        if (external) {
          if (!external.provider.set) throw new Error(`'${external.parsed.scheme}://' references are read-only`);
          const value = await readValue(ref);
          if (!value) throw new Error("Empty value");
          await external.provider.set(external.parsed.path, value);
          return console.log(`✓ Stored ${ref.trim()}`);
        }
        const vault = secrets().vault;
        const p = toVaultPath(ref);
        const { group, name } = VaultProvider.parsePath(p);
        if (opts.unlock) vault.setGroup(group, { unlock: opts.unlock as UnlockPolicy });
        const value = await readValue(`${group}/${name}`);
        if (!value) throw new Error("Empty value");
        await vault.set(p, value);
        console.log(`✓ Stored ${group}/${name}  (reference: vault://${group}/${name})`);
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("get <ref>")
    .description("Print a secret value to stdout (any reference: group/NAME, vault://, env://, file://)")
    .action(async (ref: string) => {
      try {
        const s = secrets();
        const value = s.isRef(ref) ? await s.resolve(ref) : await s.resolve(`vault://${ref}`);
        if (process.stdout.isTTY) console.error("(warning: printing secret value to terminal)");
        process.stdout.write(value + (process.stdout.isTTY ? "\n" : ""));
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("list [group]")
    .alias("ls")
    .description("List secret names (never values) and groups")
    .action(async (group?: string) => {
      try {
        const vault = secrets().vault;
        const groups = group ? [group] : vault.listGroups();
        if (!groups.length) return console.log("No secrets yet. Try: knowhow secrets set <group>/<NAME>");
        for (const g of groups) {
          const meta = vault.getGroup(g);
          console.log(`${g}  (unlock: ${meta.unlock})`);
          for (const n of await vault.list(`${g}/`)) console.log(`  ${n.slice(g.length + 1)}`);
        }
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("rm <ref>")
    .alias("delete")
    .description("Delete a secret (group/NAME)")
    .action(async (ref: string) => {
      try {
        const external = externalProvider(ref);
        if (external) {
          if (!external.provider.delete) throw new Error(`'${external.parsed.scheme}://' references are read-only`);
          const removed = await external.provider.delete(external.parsed.path);
          return console.log(removed ? `✓ Deleted ${ref.trim()}` : `No such secret ${ref.trim()}`);
        }
        const ok = await secrets().vault.delete(toVaultPath(ref));
        console.log(ok ? `✓ Deleted ${toVaultPath(ref)}` : `No such secret ${toVaultPath(ref)}`);
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("group <name>")
    .description("Show or update group settings")
    .option("--unlock <policy>", "session (unlock once per session) | always (prompt every use)")
    .option("--description <text>", "Group description")
    .action((name: string, opts) => {
      try {
        const vault = secrets().vault;
        if (opts.unlock && !["session", "always"].includes(opts.unlock)) throw new Error("--unlock must be session|always");
        if (opts.unlock || opts.description) vault.setGroup(name, { unlock: opts.unlock, description: opts.description });
        console.log(JSON.stringify({ group: name, ...vault.getGroup(name) }, null, 2));
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("import [file]")
    .description("Import secrets: from env vars (--from-env) or from an encrypted backup file (.kvault)")
    .option("--from-env <names>", "Comma separated env var names to copy into the vault")
    .option("--as-group <group>", "Target group for --from-env", "default")
    .option("--name-map <map>", "Rename on import: ENV_NAME=SECRET_NAME,...")
    .option("--unlock <policy>", "Unlock policy for a new group: session|always")
    .action(async (file: string | undefined, opts) => {
      try {
        const vault = secrets().vault;
        if (opts.fromEnv) {
          const group = opts.asGroup;
          if (opts.unlock) vault.setGroup(group, { unlock: opts.unlock });
          const nameMap = parseNameMap(opts.nameMap);
          const entries: Record<string, string> = {};
          const missing: string[] = [];
          for (const envName of String(opts.fromEnv).split(",").map((n: string) => n.trim()).filter(Boolean)) {
            const value = process.env[envName];
            if (value === undefined || value === "") missing.push(envName);
            else entries[nameMap[envName] || envName] = value;
          }
          if (missing.length) console.warn(`! Not set in environment (skipped): ${missing.join(", ")}`);
          if (!Object.keys(entries).length) throw new Error("Nothing to import");
          await vault.setMany(group, entries);
          console.log(`✓ Imported ${Object.keys(entries).length} secret(s) into group '${group}':`);
          for (const n of Object.keys(entries)) console.log(`  vault://${group}/${n}`);
          console.log(`Your shell env still has the originals; nothing was removed. Use 'knowhow env run ${group} -- <cmd>'.`);
          return;
        }
        if (!file) throw new Error("Provide a backup file or --from-env NAMES");
        const bundle = JSON.parse(fs.readFileSync(file, "utf8"));
        for (const r of await vault.importBundle(bundle)) {
          console.log(`✓ ${r.action === "created" ? "Restored" : "Merged"} group '${r.group}'${r.count !== undefined ? ` (${r.count} secrets)` : ""}`);
        }
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("export")
    .description("Write an encrypted backup (envelopes are copied still-encrypted; same passphrase restores them)")
    .requiredOption("--out <file>", "Output file, e.g. /Volumes/USB/knowhow.kvault")
    .option("--groups <groups>", "Comma separated groups (default: all)")
    .action((opts) => {
      try {
        const groups = opts.groups ? String(opts.groups).split(",").map((g: string) => g.trim()) : undefined;
        const bundle = secrets().vault.exportBundle(groups);
        fs.writeFileSync(opts.out, JSON.stringify(bundle, null, 2), { mode: 0o600 });
        console.log(`✓ Exported ${Object.keys(bundle.groups).length} group(s) to ${opts.out}`);
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("unlock [groups...]")
    .description(`Unlock session groups and print a ${SESSION_ENV} handle (eval it to share with child processes)`)
    .action(async (groups: string[]) => {
      try {
        const vault = secrets().vault;
        const targets = groups?.length ? groups : vault.listGroups().filter((g) => vault.getGroup(g).unlock === "session");
        for (const g of targets) {
          if (vault.getGroup(g).unlock === "always") {
            console.error(`! Group '${g}' has unlock: always and is never cached; skipping`);
            continue;
          }
          await vault.unlock(g);
          console.error(`✓ Unlocked ${g}`);
        }
        if (process.env[SESSION_ENV]) console.log(`export ${SESSION_ENV}=${process.env[SESSION_ENV]}`);
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("rekey [groups...]")
    .alias("migrate")
    .description("Re-encrypt groups under a new passphrase (fresh salt, current KDF parameters)")
    .option("--all", "Rekey every group")
    .action(async (groups: string[], opts) => {
      try {
        const vault = secrets().vault;
        const targets = opts.all ? vault.listGroups() : groups || [];
        if (!targets.length) throw new Error("Specify one or more groups, or --all");
        for (const g of targets) {
          // Headless/CI: new passphrase from env (old one comes from the normal chain)
          const r = await vault.rekey(g, process.env.KNOWHOW_VAULT_NEW_PASSPHRASE || undefined);
          console.error(
            `✓ Rekeyed ${g} (scrypt N=${r.kdf.N}, r=${r.kdf.r}, p=${r.kdf.p})` +
              (r.sourceUpdated ? `; updated passphrase in ${r.sourceUpdated}` : "")
          );
        }
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("push <ref>")
    .description("Upload a local secret (group/NAME or any reference) to the remote Knowhow vault")
    .option("--name <remote>", "Remote secret name (default: last path segment of the reference)")
    .option("--force", "Overwrite the remote secret if it already exists")
    .option("--user", "Push to your user secrets instead of the org secrets")
    .action(async (ref: string, opts) => {
      try {
        const { pushSecret } = await import("../services/secrets/remote");
        const { createRemoteSecretsApi } = await import("./mcp");
        const r = await pushSecret({
          secrets: secrets(),
          api: createRemoteSecretsApi(),
          ref,
          name: opts.name,
          force: !!opts.force,
          scope: opts.user ? "user" : "org",
        });
        console.log(`✓ ${r.action === "created" ? "Created" : "Updated"} remote ${r.scope} secret '${r.name}'`);
        console.log(`  Secret path: secret.${r.name}`);
      } catch (e: any) {
        fail(e?.body?.message || e?.response?.data?.message ? new Error(e.body?.message || e.response.data.message) : e);
      }
    });

  cmd
    .command("lock")
    .description("Destroy the current secrets session (from KNOWHOW_SECRETS_SESSION)")
    .action(() => {
      secrets().vault.lock();
      console.log(`✓ Session cleared. Run: unset ${SESSION_ENV}`);
    });
}
