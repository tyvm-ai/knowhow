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

function jwtClaims(jwt: string): any {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/** `secrets audit --remote`: scan everything stored on the backend (names and counts only). */
async function runRemoteAudit(redactor: any, opts: any, fix: boolean, log: (m: string) => void) {
  const os = await import("os");
  const path = await import("path");
  const { KnowhowSimpleClient, KNOWHOW_API_URL } = await import("../services/KnowhowClient");
  const { auditRemote, REMOTE_FIXABLE } = await import("../services/secrets/remoteAudit");
  const apiUrl = opts.apiUrl || KNOWHOW_API_URL;

  let client: InstanceType<typeof KnowhowSimpleClient>;
  if (opts.jwtRef) {
    const { services } = await import("../services");
    const jwt = String(await services().Secrets.resolve(String(opts.jwtRef), { reason: "remote audit token" })).trim();
    client = new KnowhowSimpleClient(apiUrl, jwt);
  } else if (opts.org) {
    const { exchangeAvailablePublicKeyJwt } = await import("../auth/keyAuth");
    const jwt = await exchangeAvailablePublicKeyJwt(opts.org, apiUrl);
    client = new KnowhowSimpleClient(apiUrl, jwt);
  } else {
    client = new KnowhowSimpleClient(apiUrl);
    await client.checkJwt();
  }
  const me: any = (await client.me()).data;
  const orgId = me?.orgId || opts.org || jwtClaims((client as any).jwt || "").orgId;
  if (opts.org && orgId && orgId !== opts.org) throw new Error(`Token is for org ${orgId}, not ${opts.org}`);
  const stateFile =
    opts.stateFile || path.join(os.homedir(), ".knowhow", "secrets", `audit-remote-${orgId || "default"}.json`);
  log(`• Remote audit of org ${orgId} (${apiUrl}); progress in ${stateFile}${fix ? "; FIX mode" : "; dry run"}`);

  const summary = await auditRemote(client as any, {
    redactor,
    orgId,
    stateFile,
    restart: !!opts.restart,
    fix,
    concurrency: Math.max(1, Math.min(8, Number(opts.concurrency) || 3)),
    since: opts.since ? new Date(opts.since) : undefined,
    limit: opts.limit ? Number(opts.limit) : undefined,
    orgMessages: !!opts.orgMessages,
    onProgress: (p) => process.stderr.write(`\r  sessions ${p.done}/${p.total}   `),
  });
  process.stderr.write("\n");

  const coverage = {
    sessionsListed: summary.sessionsListed,
    sessionsScanned: Object.keys(summary.doneSessions).length,
    capped: summary.capped,
    oldestSessionUpdatedAt: summary.oldestSessionUpdatedAt,
    note: summary.capped
      ? "The server returned its 200-session cap: older sessions were not reachable through the API"
      : undefined,
  };
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          orgId,
          coverage,
          tasksScanned: summary.tasksScanned,
          orgMessagesScanned: summary.orgMessagesScanned,
          tasksWithSecrets: summary.tasks.filter((t) => t.count).length,
          chatMessagesWithSecrets: summary.chat.length,
          total: summary.total,
          labels: summary.labels,
          fixable: REMOTE_FIXABLE,
          tasks: summary.tasks,
          chat: summary.chat,
          errors: summary.errors,
          fixed: fix,
        },
        null,
        2
      )
    );
    if (summary.total && !fix) process.exitCode = 2;
    return;
  }

  const leaking = summary.tasks.filter((t) => t.count);
  console.log(
    `\nOrg ${orgId}: ${coverage.sessionsScanned}/${coverage.sessionsListed} session(s) scanned${
      coverage.capped ? " (server cap of 200 reached: older sessions not covered)" : ""
    }, ${summary.tasksScanned} task(s); ${leaking.length} task(s) and ${summary.chat.length} chat message(s) contain secret values (${summary.total} occurrence(s)).`
  );
  const rows = Object.entries(summary.labels).sort((a, b) => b[1].occurrences - a[1].occurrences);
  for (const [label, c] of rows) {
    console.log(`  ${label}: ${c.occurrences} occurrence(s) in ${c.tasks} task(s), ${c.chatMessages} chat message(s)`);
  }
  for (const t of leaking.sort((a, b) => b.count - a.count).slice(0, 25)) {
    const kinds = Object.entries(t.kinds).map(([k, n]) => `${k}×${n}`).join(", ");
    console.log(
      `  ${t.fixed ? "✓ fixed" : "✗"} task ${t.taskId} "${t.title || ""}" ${kinds}${t.threadStorage && t.threadStorage !== "rows" ? " [inline]" : ""}${
        t.error ? ` ! ${t.error}` : ""
      }`
    );
  }
  if (summary.orgMessagesScanned !== undefined) console.log(`  ${summary.orgMessagesScanned} org message(s) scanned.`);
  const byKind: Record<string, { found: number; fixed: number }> = {};
  for (const c of summary.chat) {
    const k = (byKind[c.kind] ||= { found: 0, fixed: 0 });
    k.found++;
    if (c.fixed) k.fixed++;
  }
  for (const [kind, k] of Object.entries(byKind)) console.log(`  ${kind}: ${k.found} message(s)${fix ? `, ${k.fixed} fixed` : ""}`);
  const unfixable = summary.chat.filter((c) => !c.fixable).length;
  if (unfixable) console.log(`\n  ${unfixable} chat message(s) cannot be rewritten by this server (update the backend).`);
  for (const c of summary.chat.filter((c) => c.error).slice(0, 10)) console.log(`  ! ${c.kind} ${c.messageId}: ${c.error}`);
  for (const e of summary.errors.slice(0, 10)) console.log(`  ! ${e.sessionId || e.taskId}: ${e.error}`);
  if (summary.total && !fix) console.log("\nRe-run with --fix to redact chat messages, task threads and responses remotely (task status is not changed).");
  if (summary.total) console.log("Redaction does not make a leaked key safe again: rotate it.");
  if (summary.total && !fix) process.exitCode = 2;
}

export function addSecretsCommand(program: Command) {
  const cmd = program
    .command("secrets")
    .description("Local encrypted secrets vault (groups, import from env, backup)");

  cmd
    .command("set <ref>")
    .description("Store a secret (group/NAME). Value is read from a hidden prompt or stdin, never from args")
    .option("--unlock <policy>", "Group unlock policy when creating the group: session|always")
    .option("--public", "Not sensitive (an email, username, host): stored, but never redacted")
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
        if (opts.public) vault.setPublic(group, [name], true);
        console.log(`✓ Stored ${group}/${name}  (reference: vault://${group}/${name})${opts.public ? " [public]" : ""}`);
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
          const pub = new Set(meta.public || []);
          console.log(`${g}  (unlock: ${meta.unlock})`);
          for (const n of await vault.list(`${g}/`)) {
            const name = n.slice(g.length + 1);
            console.log(`  ${name}${pub.has(name) ? "  [public: not redacted]" : ""}`);
          }
        }
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("mark <refs...>")
    .description("Mark vault entries (group/NAME) public, i.e. not sensitive (emails, usernames, hosts): never redacted. --sensitive reverts")
    .option("--public", "Mark public (default)")
    .option("--sensitive", "Mark sensitive again (redacted)")
    .action((refs: string[], opts) => {
      try {
        const vault = secrets().vault;
        const isPublic = !opts.sensitive;
        const byGroup: Record<string, string[]> = {};
        for (const ref of refs.flatMap((r) => r.split(",")).map((r) => r.trim()).filter(Boolean)) {
          const { group, name } = VaultProvider.parsePath(toVaultPath(ref));
          (byGroup[group] ||= []).push(name);
        }
        for (const [group, names] of Object.entries(byGroup)) {
          if (!vault.listGroups().includes(group)) throw new Error(`No such group '${group}'`);
          const list = vault.setPublic(group, names, isPublic);
          console.log(`✓ ${group}: ${names.join(", ")} marked ${isPublic ? "public" : "sensitive"} (public: ${list.join(", ") || "none"})`);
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
    .command("audit [paths...]")
    .description(
      "Find local task files (sessions, chat history, process logs) that contain secret values; --fix scrubs them, --push also scrubs synced remote tasks, --remote scans everything stored on the backend instead. Prints names and counts, never values"
    )
    .option("--processes", "Also scan .knowhow/processes/** (process logs)")
    .option("--all", "Sessions, history and processes in ./.knowhow and ~/.knowhow")
    .option("--no-sessions", "Skip .knowhow/chats/sessions and chat history")
    .option("--no-config", "Skip .knowhow config/state files (knowhow.json, backups, tasks/, docs/, prompts/)")
    .option("--groups <groups>", "Vault groups to check, comma-separated (default: every session group; 'always' groups only when named)")
    .option("--no-vault", "Don't load vault groups")
    .option("--from-file <files>", "Also treat values from these env files (export NAME=value) as secrets, comma-separated")
    .option("--all-names", "With --from-file, treat every entry as a secret (default: skip paths, plain URLs, emails, public addresses, shell settings)")
    .option("--no-env", "Don't use sensitive values from the current environment")
    .option("--no-patterns", "Don't match well-known token shapes (sk-ant-, ghp_, AKIA, private keys, ...)")
    .option("--fix", "Rewrite affected files with [REDACTED:<ref>] markers (atomic)")
    .option("--redact", "Alias for --fix")
    .option("--push", "For synced sessions (knowhowTaskId), scrub the remote task threads too (dry run unless --fix)")
    .option("--backup", "Keep <file>.bak-<ts> copies (they still contain the secrets!)")
    .option("--max-bytes <n>", "Skip files larger than this many bytes", "536870912")
    .option("--ignore <refs>", "Allowlist: labels/names never treated as secrets, comma-separated (e.g. vault://work/TVM_EMAIL,JIRA_USER); adds to config secrets.redactIgnore")
    .option("--remote", "Audit the backend instead of local files: every chat session, chat message and task thread (opt-in; resumable)")
    .option("--org <orgId>", "With --remote: audit this org (exchanges the CLI public key for a token; default: current login)")
    .option("--jwt-ref <ref>", "With --remote: use the token behind this secret reference (e.g. vault://knowhow/JWT_PERSONAL)")
    .option("--api-url <url>", "With --remote: API base URL")
    .option("--since <date>", "With --remote: only sessions updated since this date")
    .option("--limit <n>", "With --remote: scan at most n sessions this run")
    .option("--concurrency <n>", "With --remote: parallel sessions", "3")
    .option("--state-file <file>", "With --remote: progress file (default ~/.knowhow/secrets/audit-remote-<org>.json)")
    .option("--restart", "With --remote: ignore saved progress and rescan everything")
    .option("--org-messages", "With --remote: also scan org service messages (webhooks, email, ...) and their tasks; fixing needs org admin")
    .option("--json", "Machine-readable output (names and counts only)")
    .action(async (paths: string[], opts) => {
      try {
        const { SecretRedactor } = await import("../services/secrets/Redactor");
        const { parseEnvFile, classifyEnvEntry } = await import("../services/secrets/patterns");
        const audit = await import("../services/secrets/audit");
        const log = (msg: string) => (opts.json ? process.stderr.write(msg + "\n") : console.log(msg));
        const fix = !!(opts.fix || opts.redact);

        // A dedicated redactor: always on (ignores the opt-out) and seeded only with what we ask for.
        const redactor = new SecretRedactor({ env: false, patterns: opts.patterns !== false });
        redactor.setEnabled(true);
        // Allowlist (public / non-sensitive values) first, so later adds skip them.
        try {
          const { getConfig } = await import("../config");
          redactor.ignore((await getConfig()).redactIgnore);
        } catch {
          // no config: fine
        }
        redactor.ignore(String(opts.ignore || "").split(",").map((r: string) => r.trim()).filter(Boolean));
        if (opts.env !== false) redactor.addEnv(process.env);

        for (const file of String(opts.fromFile || "").split(",").map((f: string) => f.trim()).filter(Boolean)) {
          const values = parseEnvFile(fs.readFileSync(file.replace(/^~(?=$|\/)/, require("os").homedir()), "utf8"));
          let n = 0;
          const skipped: string[] = [];
          for (const [name, value] of Object.entries(values)) {
            const c = classifyEnvEntry(name, value);
            if (!opts.allNames && !c.secret) {
              if (c.reason !== "short/placeholder") skipped.push(`${name} (${c.reason})`);
              continue;
            }
            if (redactor.add(`env://${name}`, value)) n++;
          }
          log(`• ${n} value(s) from ${file}`);
          if (skipped.length) log(`  not treated as secrets (use --all-names to include): ${skipped.join(", ")}`);
        }

        if (opts.vault !== false) {
          const vault = secrets().vault;
          const named = String(opts.groups || "").split(",").map((g: string) => g.trim()).filter(Boolean);
          const groups = named.length ? named : vault.listGroups().filter((g) => vault.getGroup(g).unlock !== "always");
          const skipped = named.length ? [] : vault.listGroups().filter((g) => vault.getGroup(g).unlock === "always");
          for (const g of groups) {
            try {
              const values = vault.readGroupIfUnlocked(g) || (await vault.readGroup(g, { reason: "secrets audit" }));
              const pub = vault.getGroup(g).public || [];
              const n = redactor.addGroup(g, values, { public: pub, all: !!opts.allNames });
              log(`• ${n} value(s) from vault group '${g}'${pub.length ? ` (${pub.length} public, not tracked)` : ""}`);
            } catch (e: any) {
              log(`! Could not read vault group '${g}': ${e?.message || e} (skipped)`);
            }
          }
          if (skipped.length) log(`• Skipped 'always' group(s): ${skipped.join(", ")} (name them with --groups to include)`);
        }

        if (!redactor.size && opts.patterns === false) throw new Error("No secret values to look for");

        if (opts.remote) {
          await runRemoteAudit(redactor, opts, fix, log);
          return;
        }

        const files = audit.collectAuditTargets({
          paths,
          sessions: opts.sessions === false ? false : undefined,
          history: opts.sessions === false ? false : undefined,
          processes: !!opts.processes,
          config: opts.config === false ? false : undefined,
          all: !!opts.all,
        });
        const summary = audit.auditFiles(files, redactor, {
          fix,
          backup: !!opts.backup,
          maxBytes: Number(opts.maxBytes) || undefined,
        });

        const remote: any[] = [];
        if (opts.push) {
          const synced = summary.findings.filter((f) => f.knowhowTaskId && f.count);
          if (synced.length) {
            const { getRemoteClient } = await import("./mcp");
            const client = await getRemoteClient();
            for (const f of synced) {
              remote.push(await audit.scrubRemoteTask(client as any, f.knowhowTaskId!, redactor, { apply: fix }));
            }
          }
        }

        const rel = (f: string) => require("path").relative(process.cwd(), f) || f;
        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                scanned: summary.scanned,
                total: summary.total,
                labels: summary.labels,
                findings: summary.findings.map((f) => ({ ...f, file: rel(f.file) })),
                remote,
                fixed: fix,
              },
              null,
              2
            )
          );
          if (summary.findings.some((f) => f.count) && !fix) process.exitCode = 2;
          return;
        }

        const leaks = summary.findings.filter((f) => f.count);
        console.log(`\nScanned ${summary.scanned} file(s): ${leaks.length} contain secret values (${summary.total} occurrence(s)).`);
        for (const f of summary.findings) {
          if (!f.count) {
            console.log(`  ! ${rel(f.file)}: ${f.error}`);
            continue;
          }
          const names = Object.entries(f.labels).map(([l, n]) => `${l}×${n}`).join(", ");
          const synced = f.knowhowTaskId ? ` [synced: ${f.knowhowTaskId}]` : f.kind === "session" ? " [local only]" : "";
          const where = f.locations.length ? `\n      at ${f.locations.slice(0, 8).join(", ")}${f.locations.length > 8 ? ", …" : ""}` : "";
          console.log(`  ${f.fixed ? "✓ fixed" : "✗"} ${rel(f.file)}${synced}\n      ${names}${where}${f.error ? `\n      ! ${f.error}` : ""}`);
        }
        for (const r of remote) {
          const verb = r.applied ? "✓ scrubbed remote" : fix ? "! remote" : "• remote (dry run)";
          console.log(
            `  ${verb} task ${r.taskId}: ${r.count} occurrence(s) in thread(s) [${r.threads.join(", ")}]${r.result ? " + result" : ""}${r.error ? ` — ${r.error}` : ""}`
          );
        }
        if (leaks.length && !fix) console.log(`\nRe-run with --fix to redact these files${leaks.some((f) => f.knowhowTaskId) ? " (and --push for synced tasks)" : ""}.`);
        if (leaks.length || remote.length) {
          console.log(
            "\nNot covered here: copies in the .knowhow/.git timeline (run: knowhow history audit), provider-side request logs, and anything already exfiltrated." +
              "\nRedaction does not make a leaked key safe again: rotate it."
          );
        }
        if (leaks.length && !fix) process.exitCode = 2;
      } catch (e) {
        fail(e);
      }
    });

  cmd
    .command("migrate-jwt")
    .description(
      "Move .knowhow/.jwt* login tokens and grafana.secret into the vault (group 'knowhow'), rewrite knowhow.json to " +
        "vault:// refs and delete the files. Dry run unless --apply. Never prints values."
    )
    .option("--apply", "Write changes (default is a dry run)")
    .option("--global", "Migrate ~/.knowhow instead of ./.knowhow")
    .option("--overwrite", "Replace a vault entry that already holds a different value")
    .action(async (opts) => {
      try {
        const nodePath = await import("path");
        const nodeOs = await import("os");
        const { migrateJwt } = await import("../services/secrets/migrateJwt");
        const knowhowDir = opts.global
          ? process.env.KNOWHOW_GLOBAL_CONFIG_DIR || nodePath.join(nodeOs.homedir(), ".knowhow")
          : nodePath.join(process.cwd(), ".knowhow");
        const res = await migrateJwt({ knowhowDir, apply: !!opts.apply, overwrite: !!opts.overwrite });
        res.lines.forEach((l) => console.log(l));
        if (!res.applied && (res.moves.length > 0 || res.grafana)) process.exitCode = 2;
      } catch (e) {
        fail(e);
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
