import fs from "fs";
import os from "os";
import path from "path";
import { Command } from "commander";
import { writeConfigFileSecure } from "../config";
import {
  applyPlanToConfig,
  describePlan,
  findLiteralSecrets,
  findTokenFileSecrets,
  planMigration,
  vaultEntriesForPlan,
  LiteralSecretFinding,
} from "../services/secrets/migrateConfigSecrets";
import { enforceOwnerOnly } from "../services/secrets/tokenFiles";
import { VaultProvider } from "../services/secrets/providers/VaultProvider";

export interface MigrateSecretsOptions {
  /** Path of the config file to migrate */
  configPath: string;
  /** Write changes. Default false = dry run (nothing is written). */
  apply?: boolean;
  group?: string;
  includeModelProviders?: boolean;
  /** Base dir for relative authorization_token_file paths. Defaults to cwd. */
  baseDir?: string;
  /** Vault used to store values. Defaults to the services() singleton vault. */
  vault?: Pick<VaultProvider, "readGroup" | "setMany">;
  /** Reference detector. Defaults to the services() SecretsService. */
  isRef?: (value: unknown) => boolean;
}

export interface MigrateSecretsResult {
  configPath: string;
  applied: boolean;
  group: string;
  /** Paths and target refs only - never values. */
  moves: { path: string; reason: string; ref: string }[];
  /** Lines safe to print. */
  lines: string[];
}

function loadSecretsService() {
  return require("../services").services().Secrets;
}

/**
 * Move literal credentials from a config file into the secrets vault and
 * rewrite the config to `vault://` references.
 *
 * - Dry run by default: reports what would move, writes nothing.
 * - With `apply`: ALL values are written to the vault first; only after that
 *   succeeds is the config backed up (.bak, 0600) and rewritten (0600). A vault
 *   failure therefore never leaves a half-migrated config.
 * - Idempotent: references are skipped, so a second run finds nothing.
 * - Never returns or prints secret values.
 */
export async function migrateSecrets(opts: MigrateSecretsOptions): Promise<MigrateSecretsResult> {
  const group = opts.group || "mcp";
  VaultProvider.validateGroup(group);

  const result: MigrateSecretsResult = {
    configPath: opts.configPath,
    applied: false,
    group,
    moves: [],
    lines: [],
  };

  if (!fs.existsSync(opts.configPath)) {
    result.lines.push(`No config at ${opts.configPath}`);
    return result;
  }
  const config = JSON.parse(fs.readFileSync(opts.configPath, "utf8"));

  let secretsService: any;
  const isRef =
    opts.isRef ||
    ((v: unknown) => {
      secretsService = secretsService || loadSecretsService();
      return secretsService.isRef(v);
    });

  const tokenFiles = findTokenFileSecrets(config, { isRef, baseDir: opts.baseDir });
  const findings: LiteralSecretFinding[] = [
    ...findLiteralSecrets(config, {
      isRef,
      includeModelProviders: opts.includeModelProviders,
    }),
    ...tokenFiles.findings,
  ];
  const skippedLines = tokenFiles.skipped.map((s) => `  skipped ${s.path} (${s.file}): ${s.reason}`);

  if (findings.length === 0) {
    result.lines.push(`No literal credentials found in ${opts.configPath}.`, ...skippedLines);
    return result;
  }

  // Dry run never touches the vault (reading an existing group would prompt for a passphrase).
  if (!opts.apply) {
    const plan = planMigration(findings, { group });
    result.moves = plan.moves.map((m) => ({ path: m.finding.path, reason: m.finding.reason, ref: m.ref }));
    result.lines.push(
      `Found ${findings.length} literal credential(s) in ${opts.configPath} (values not shown):`,
      ...describePlan(plan).map((l) => `  ${l}`),
      ...skippedLines,
      `Dry run - nothing written. Re-run with --apply to store them in vault group '${group}' and rewrite the config.`
    );
    return result;
  }

  const vault = opts.vault || (loadSecretsService().vault as VaultProvider);
  const existing = await vault.readGroup(group);
  const plan = planMigration(findings, { group, existing });
  const entries = vaultEntriesForPlan(plan);

  // 1. Store everything. If this throws, the config is untouched.
  await vault.setMany(group, entries);

  // 2. Verify the vault returns what we stored before dropping the literals.
  const check = await vault.readGroup(group);
  for (const [name, value] of Object.entries(entries)) {
    if (check[name] !== value) {
      throw new Error(`Vault verification failed for ${group}/${name}; config left unchanged.`);
    }
  }

  // 3. Rewrite the config (backs up to .bak, both 0600).
  await writeConfigFileSecure(opts.configPath, applyPlanToConfig(config, plan));

  result.applied = true;
  result.moves = plan.moves.map((m) => ({ path: m.finding.path, reason: m.finding.reason, ref: m.ref }));
  result.lines.push(
    `Migrated ${plan.moves.length} credential(s) to vault group '${group}' and rewrote ${opts.configPath} (backup: ${opts.configPath}.bak, mode 0600).`,
    ...describePlan(plan).map((l) => `  ${l}`),
    `Note: ${opts.configPath}.bak still contains the old literal values - delete it once you have verified the migration.`,
    ...skippedLines
  );
  const leftovers = plan.moves.map((m) => m.finding.sourceFile).filter((f): f is string => !!f);
  for (const f of leftovers) {
    enforceOwnerOnly(f, () => undefined);
    result.lines.push(`Note: plaintext token file ${f} is no longer referenced - delete it (e.g. shred/rm) once verified.`);
  }
  return result;
}

export function addConfigCommand(program: Command) {
  const cmd = program.command("config").description("Inspect and maintain knowhow config files");

  cmd
    .command("migrate-secrets")
    .description(
      "Move literal MCP env / token / header credentials into the secrets vault and rewrite the config to vault:// references. Dry run unless --apply is given."
    )
    .option("--apply", "Write changes (default is a dry run that writes nothing)")
    .option("--global", "Migrate ~/.knowhow/knowhow.json instead of ./.knowhow/knowhow.json")
    .option("--group <name>", "Vault group to store the secrets in", "mcp")
    .option("--include-model-providers", "Also migrate modelProviders[].apiKey / headers")
    .option("--json", "Machine readable output (never contains values)")
    .action(async (opts) => {
      try {
        const configPath = opts.global
          ? path.join(process.env.KNOWHOW_GLOBAL_CONFIG_DIR || path.join(os.homedir(), ".knowhow"), "knowhow.json")
          : path.join(process.cwd(), ".knowhow", "knowhow.json");
        const res = await migrateSecrets({
          configPath,
          apply: !!opts.apply,
          group: opts.group,
          includeModelProviders: !!opts.includeModelProviders,
        });
        if (opts.json) {
          console.log(JSON.stringify({ ...res, lines: undefined }, null, 2));
        } else {
          res.lines.forEach((l) => console.log(l));
        }
        // Like `secrets audit`: non-zero when literals remain (dry run).
        if (!res.applied && res.moves.length > 0) process.exitCode = 2;
      } catch (err: any) {
        console.error(`✗ ${err?.message || err}`);
        process.exit(1);
      }
    });
}
