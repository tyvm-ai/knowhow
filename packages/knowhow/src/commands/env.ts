import { spawn } from "child_process";
import { Command } from "commander";
import { SecretsService } from "../services/secrets/SecretsService";

function secrets(): SecretsService {
  return require("../services").services().Secrets;
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Decrypt one or more groups (comma separated) into a flat env record. */
export async function loadGroupsEnv(groups: string, s = secrets()) {
  const env: Record<string, string> = {};
  for (const group of groups.split(",").map((g) => g.trim()).filter(Boolean)) {
    Object.assign(env, await s.vault.readGroup(group, { reason: "knowhow env" }));
  }
  return env;
}

export function addEnvCommand(program: Command) {
  const cmd = program.command("env").description("Run commands with a secrets group injected as env vars");

  cmd
    .command("run <groups>")
    .description("Run a command with the group's secrets in ITS environment only: knowhow env run api_keys -- npm test")
    .argument("<command...>", "Command and args (after --)")
    .allowUnknownOption()
    .action(async (groups: string, command: string[]) => {
      try {
        const env = await loadGroupsEnv(groups);
        if (!command?.length) throw new Error("No command given. Usage: knowhow env run <group> -- <cmd> [args...]");
        const child = spawn(command[0], command.slice(1), {
          stdio: "inherit",
          env: { ...process.env, ...env },
        });
        child.on("error", (err) => {
          console.error(`✗ ${err.message}`);
          process.exit(127);
        });
        child.on("exit", (code, signal) => {
          if (signal) process.kill(process.pid, signal);
          else process.exit(code ?? 0);
        });
      } catch (e: any) {
        console.error(`✗ ${e?.message || e}`);
        process.exit(1);
      }
    });

  cmd
    .command("load <groups>")
    .description("Print export lines for eval: eval \"$(knowhow env load api_keys)\"")
    .option("--format <fmt>", "sh | fish | dotenv", "sh")
    .action(async (groups: string, opts) => {
      try {
        const env = await loadGroupsEnv(groups);
        if (process.stdout.isTTY) {
          console.error(`(names: ${Object.keys(env).join(", ")}) — pipe into eval; values are not shown on a TTY`);
          return;
        }
        for (const [k, v] of Object.entries(env)) {
          if (opts.format === "fish") console.log(`set -gx ${k} ${shellQuote(v)};`);
          else if (opts.format === "dotenv") console.log(`${k}=${JSON.stringify(v)}`);
          else console.log(`export ${k}=${shellQuote(v)}`);
        }
      } catch (e: any) {
        console.error(`✗ ${e?.message || e}`);
        process.exit(1);
      }
    });
}
