#!/usr/bin/env node --no-node-snapshot
// Mark this process as running the Knowhow CLI (not just the SDK)
process.env.KNOWHOW_CLI = "1";

// Determine which warnings to show based on the command being run.
// Commands that don't need AI models or a config file should not spam warnings.
// Individual commands can override by setting KNOWHOW_WARN_NEEDS before parsing.
// Format: comma-separated list of "models" | "config" (or empty string to suppress all).
const _rawArgs = process.argv.slice(2);
const _firstArg = _rawArgs.find((a) => !a.startsWith("-"));
const COMMANDS_NEEDING_MODELS = new Set(["chat", "agent", "ask", "generate", "embed", "replay"]);
const COMMANDS_NEEDING_CONFIG = new Set([
  "chat", "agent", "ask", "generate", "embed", "upload", "download",
  "worker", "workers", "replay", "behaviors", "skills",
]);
const _needsModels = _firstArg && COMMANDS_NEEDING_MODELS.has(_firstArg) ? "models" : "";
const _needsConfig = _firstArg && COMMANDS_NEEDING_CONFIG.has(_firstArg) ? "config" : "";
const _needs = [_needsModels, _needsConfig].filter(Boolean).join(",");
process.env.KNOWHOW_WARN_NEEDS = process.env.KNOWHOW_WARN_NEEDS ?? _needs;

import { Command } from "commander";
import { version } from "../package.json";
import { logger } from "./logger";
import { migrateConfig } from "./config";
import { getConfig, getGlobalConfig } from "./config";
import { getEnabledPlugins } from "./types";
import { CliChatService } from "./chat/CliChatService";
import { ModulesService } from "./services/modules";
import { services as coreServices } from "./services";

// Command registrars
import { addModulesCommand } from "./commands/modules";
import { addMcpCommands } from "./commands/mcp";
import {
  addWorkerCommand,
  addWorkersCommand,
  addTunnelCommand,
  addFilesCommand,
  addCloudWorkerCommand,
} from "./commands/workers";
import {
  addAgentCommand,
  addAskCommand,
  addSetupCommand,
  addSearchCommand,
  addSessionsCommand,
} from "./commands/agent";
import {
  addInitCommand,
  addLoginCommand,
  addLogoutCommand,
  addUpdateCommand,
  addGenerateCommand,
  addEmbedCommands,
  addUploadCommand,
  addDownloadCommand,
  addChatCommand,
  addGithubCredentialsCommand,
} from "./commands/misc";
import { addConvertCommand } from "./commands/convert";
import { addReplayCommand } from "./commands/replay";
import { addBehaviorsCommand } from "./commands/behaviors";
import { addSkillsCommand } from "./commands/skills";
import { addAgentsCommand } from "./commands/agents";
import { addHashCommand } from "./commands/hash";
import { addSandboxCommand } from "./commands/sandbox";
import { addProcessesCommand } from "./commands/processes";
import { addRemoteCommand } from "./commands/remote";
import { addOrgCommand } from "./commands/org";
import { addTaskCommand } from "./commands/task";
import { addToolCommand } from "./commands/tool";
import { addRepoCommand } from "./commands/repo";
import { addAppCommand } from "./commands/app";
import { addHistoryCommand } from "./commands/history";
import { addSecretsCommand } from "./commands/secrets";
import { addAuthCommand } from "./commands/auth";
import { addConfigCommand } from "./commands/config";
import { addEnvCommand } from "./commands/env";

// Handle unhandled promise rejections gracefully — particularly from MCP SDK
// which fires errors via event emitters that can bypass Promise.allSettled.
// Without this, a single failing MCP server (e.g. expired Notion token) will
// crash the entire CLI with an unhandled rejection.
process.on("unhandledRejection", (reason: unknown) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  // Only warn — don't exit. The MCP connect errors are recoverable;
  // the server will simply be unavailable but others continue working.
  console.warn(`⚠ Unhandled MCP/async error (non-fatal): ${message}`);
});

async function main() {
  const program = new Command();

  // `knowhow mcp serve` speaks MCP on stdout: every log line must go to stderr,
  // starting before any module/config loading can print. `knowhow acp` (JSON-RPC
  // on stdout) is registered by @tyvm/knowhow-module-acp, which loads too late
  // to redirect itself, so core does it here by name.
  const earlyArgs = process.argv.slice(2);
  if (
    (earlyArgs[0] === "mcp" && earlyArgs[1] === "serve") ||
    earlyArgs[0] === "acp"
  ) {
    logger.redirectStdoutToStderr();
  }

  // Install console overload early so ALL output (including third-party modules)
  // goes through our logger closure — respects silence() for clean-stdout commands.
  logger.installConsoleOverload();

  // Silence immediately if this is a clean-stdout command (e.g. git credential helpers).
  // Module loading happens before parseAsync, so we must silence before that point.
  const rawArgs = process.argv.slice(2);
  const SILENT_COMMANDS = ["github-credentials"];
  if (rawArgs.some((a) => SILENT_COMMANDS.includes(a))) {
    logger.silence();
  }

  await migrateConfig();
  const config = await getConfig();
  const chatService = new CliChatService(getEnabledPlugins(config.plugins));

  // Lazily expose chatService and config to commands that need them
  const getChatService = () => chatService;
  const getConfigFn = () => config;

  program
    .name("knowhow")
    .description("AI CLI with plugins and agents")
    .version(version);

  // Register all commands
  addInitCommand(program);
  addLoginCommand(program);
  addLogoutCommand(program);
  addRemoteCommand(program);
  addSecretsCommand(program);
  addAuthCommand(program);
  addConfigCommand(program);
  addEnvCommand(program);
  addOrgCommand(program);
  addUpdateCommand(program);
  addGenerateCommand(program);
  addEmbedCommands(program);
  addUploadCommand(program);
  addDownloadCommand(program);
  addChatCommand(program);
  addAgentCommand(program, getChatService);
  addAskCommand(program, getChatService, getConfigFn);
  addSetupCommand(program, getChatService);
  addSearchCommand(program);
  addSessionsCommand(program, getChatService);
  addWorkerCommand(program);
  addWorkersCommand(program);
  addTunnelCommand(program);
  addFilesCommand(program);
  addCloudWorkerCommand(program);
  addGithubCredentialsCommand(program);
  addModulesCommand(program);
  addMcpCommands(program);
  addConvertCommand(program);
  addReplayCommand(program);
  addBehaviorsCommand(program);
  addSkillsCommand(program);
  addAgentsCommand(program, getChatService);
  addHashCommand(program);
  addSandboxCommand(program);
  addProcessesCommand(program);
  addTaskCommand(program);
  addToolCommand(program);
  addRepoCommand(program);
  addAppCommand(program);
  addHistoryCommand(program);

  // Load global modules early (before parse) so they can register CLI subcommands.
  // We pass only the Program in context — no services are spun up at this stage.
  // Each module's command action is responsible for calling setupServices() as needed.
  try {
    const globalConfig = await getGlobalConfig();
    const globalModules = [...new Set(globalConfig.modules || [])];
    const localModules = [...new Set(config.modules || [])];
    // Local modules take precedence: if a module appears in both global and
    // local configs, use the local version so it resolves against local
    // node_modules first. This prevents duplicate command registration errors.
    const allModulePaths = [
      ...globalModules.filter((m) => !localModules.includes(m)),
      ...localModules,
    ];
    if (allModulePaths.length) {
      const earlyModulesService = new ModulesService();
      await earlyModulesService.loadModulesFrom(
        { ...config, modules: allModulePaths },
        {
          Program: program,
          // Cheap singletons so register() can use params.context.Extensions /
          // .Tools in the early phase too (no service graph is spun up).
          Extensions: coreServices().Extensions,
          Tools: coreServices().Tools,
          // Lets modules register credential providers / passphrase sources
          // (e.g. keychain://, op://) before any command resolves references.
          // Secrets is a singleton, so setupServices() (MCP + model clients)
          // sees providers registered here.
          Secrets: coreServices().Secrets,
        }
      );
    }
  } catch (e) {
    // Non-fatal: if global modules fail to load for CLI registration, continue
  }

  // Commands provided by optional modules: if the module isn't loaded, register
  // a stub that explains how to enable it instead of "unknown command".
  addModuleHintCommands(program);

  await program.parseAsync(process.argv);
}

const MODULE_HINT_COMMANDS: { name: string; module: string; description: string }[] = [
  {
    name: "acp",
    module: "@tyvm/knowhow-module-acp",
    description: "Run Knowhow as an ACP (Agent Client Protocol) agent over stdio",
  },
];

function addModuleHintCommands(program: Command) {
  for (const hint of MODULE_HINT_COMMANDS) {
    if (program.commands.some((c) => c.name() === hint.name)) continue;
    program
      .command(hint.name, { hidden: true })
      .description(`${hint.description} (requires ${hint.module})`)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        console.error(
          `✗ knowhow ${hint.name} is provided by ${hint.module}, which is not loaded.\n` +
            `  Install it:  knowhow modules install ${hint.module}\n` +
            `  then add "${hint.module}" to "modules" in .knowhow/knowhow.json (or ~/.knowhow/knowhow.json).`
        );
        process.exit(1);
      });
  }
}

export { main };

if (require.main === module) {
  main()
    .catch((e) => {
      console.error(e);
      process.exit(1);
    })
    .then(() => {
      process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
    });
}
