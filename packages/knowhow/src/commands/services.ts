import fs from "fs";
import os from "os";
import path from "path";
import { includedTools } from "../agents/tools/list";
import * as allTools from "../agents/tools";
import { LazyToolsService, ToolsService, services, MinimalToolsService, TracingService } from "../services";
import { agents, createAgent } from "../agents";
import { defaultClaudeCodeAgent } from "../agents/external";
import { loadAndRegisterToolRules } from "../services/toolRulesLoader";
import { ModulesService } from "../services/modules";
import { getConfig, getConfigSync } from "../config";
import { authenticateWithKey } from "../auth/keyAuth";
import { getOrgIdForApi } from "../auth/environmentAuth";
import { jwtExpiresWithin, loadKnowhowJwt } from "../services/KnowhowClient";

/** ~/.knowhow/knowhow.json, parsed without the warnings getGlobalConfig() prints (already shown by cli.ts). */
function readGlobalConfigQuiet(): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".knowhow", "knowhow.json"), "utf8"));
  } catch {
    return {};
  }
}

/** Share trusted evaluators with the CLI tools and (re)load tool-policies.json on both. */
function applyToolRules(Tools: LazyToolsService, AllTools: ToolsService) {
  // Modules register evaluators on either instance; make both see all of them.
  for (const [from, to] of [[AllTools, Tools], [Tools, AllTools]] as const) {
    for (const [name, evaluator] of from.getToolRuleEvaluators()) {
      to.registerToolRuleEvaluator(name, evaluator);
    }
  }
  loadAndRegisterToolRules(Tools);
  loadAndRegisterToolRules(AllTools);
}

/**
 * Shared service setup used by commands that need full services (chat, agent, worker, etc.)
 */
export async function setupServices() {
  const {
    Agents,
    Mcp,
    Clients,
    Tools: AllTools,
    Embeddings,
    Plugins,
    Events,
    MediaProcessor,
    Behaviors,
    RuntimeReload,
    Extensions,
    Secrets,
  } = services();

  // Prompt once for the vault passphrase(s) the config needs (login JWT, AI providers, MCPs) before anything reads
  // them; children (MCP servers, workers) inherit the unlock through KNOWHOW_SECRETS_SESSION.
  // Modules register vault passphrase sources (e.g. the OS keychain) first, so keychain-backed groups unlock
  // without a prompt. register() is idempotent (cli.ts may already have run it).
  const modulesService = new ModulesService();
  await modulesService.registerModulesFromConfig({ Secrets, Extensions, Events });
  const { unlockDefaultGroups } = await import("../services/secrets/sessionUnlock");
  // Both configs: provider apiKeys / MCP env usually reference vault://ai/... from ~/.knowhow/knowhow.json.
  await unlockDefaultGroups({ config: { local: getConfigSync(), global: readGlobalConfigQuiet() } });

  await Plugins.refreshConfiguredState();
  // cli uses LazyTools to keep context slim
  const Tools = new LazyToolsService();
  await Behaviors.initFromConfig();

  // Give LazyToolsService the same context that ToolService had
  Tools.setContext({
    ...AllTools.getContext(),
  });

  const agentContext: import("../agents/base/base").AgentContext = {
    ...services(),
    Tools,
  };

  const { Researcher, Developer, Patcher, Setup } = agents({
    ...agentContext,
  });

  // Register each built-in with a factory so every task gets its own instance
  // (Agents.createAgentInstance); the instance passed here is the template.
  Agents.registerAgent(Researcher, (ctx) => createAgent("Researcher", ctx));
  Agents.registerAgent(Patcher, (ctx) => createAgent("Patcher", ctx));
  Agents.registerAgent(Developer, (ctx) => createAgent("Developer", ctx));
  Agents.registerAgent(Setup, (ctx) => createAgent("Setup", ctx));
  // External runtime: Claude Code CLI with the user's own login (see agents/external).
  // Config agents with the same name (agents[].runtime = "claude-code") override it.
  Agents.registerAgent(defaultClaudeCodeAgent(), () => defaultClaudeCodeAgent());
  Agents.loadAgentsFromConfig(agentContext);

  Tools.defineTools(includedTools, allTools);
  // Tool rules (repo + personal tool-policies.json); a bad file fails closed.
  // Loaded before MCP connects / modules run, and again once module evaluators
  // exist (see applyToolRules below and the reload hook).
  applyToolRules(Tools, AllTools);

  Tools.addContext("Mcp", Mcp);

  // The `agentCall` tool + function are registered by AgentService on the
  // global ToolsService (AllTools), not on the LazyToolsService we build here.
  // Copy it across so agents/scripts using this Tools instance can delegate to
  // other agents via agentCall (matching startAgentTask availability).
  try {
    const agentCallDef = AllTools.getTool?.("agentCall");
    const agentCallFn = AllTools.getFunction?.("agentCall");
    if (agentCallDef) Tools.addTool(agentCallDef);
    if (agentCallFn) Tools.setFunction("agentCall", agentCallFn);
  } catch (_) {
    // Non-fatal: if agentCall isn't registered yet, agents can still use
    // startAgentTask for delegation.
  }

  Agents.setAgentContext(agentContext);

  // Refresh authentication before MCP transports, model clients, or remote
  // sync modules can read the project JWT file.
  try {
    const startupConfig = getConfigSync();
    const startupApiUrl = process.env.KNOWHOW_API_URL || "https://api.knowhow.tyvm.ai";
    // orgId is stored per remote after `knowhow login` (top-level orgId is legacy).
    const startupOrgId = getOrgIdForApi(startupConfig, startupApiUrl);
    // A stored, still-valid login JWT (vault or another process) is reused: no rate-limited mint at every start.
    const storedJwt = loadKnowhowJwt(startupApiUrl);
    if (startupOrgId && !process.env.KNOWHOW_JWT && jwtExpiresWithin(storedJwt, 30 * 60 * 1000)) {
      const refreshed = await authenticateWithKey(
        startupOrgId,
        startupApiUrl,
        startupConfig.cliIdentityPath
      );
      if (!refreshed) {
        console.warn(
          `⚠ Could not renew the Knowhow session: no available CLI identity is registered ` +
          `for configured organization ${startupOrgId}. Run \`knowhow login\` to select ` +
          `an organization and register the global identity.`
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`⚠ Could not renew the Knowhow session before startup: ${message}`);
  }

  console.log("🔌 Connecting to MCP...");
  try {
    await Mcp.connectToConfigured(Tools);
  } catch (mcpError) {
    const msg = mcpError instanceof Error ? mcpError.message : String(mcpError);
    console.warn(
      `⚠ Some MCP servers failed to connect (continuing without them): ${msg}`
    );
  }

  console.log("Connecting to clients...");
  await Clients.registerConfiguredModels();
  console.log("✓ Services are set up and ready to go!");

  console.log("📦 Loading modules from config...");
  const moduleContext = {
    Agents,
    Embeddings,
    Plugins,
    Clients,
    Tools,
    MediaProcessor,
    Behaviors,
    Events,
    Tracing: TracingService,
    Extensions,
    Secrets,
  };

  // Call destroy() on all modules when the process is shutting down so they
  // can flush buffers (e.g. OTEL spans), close connections, etc.
  const destroyAll = async () => {
    await modulesService.destroyModules();
  };
  process.on("beforeExit", destroyAll);
  process.on("SIGINT", async () => {
    await destroyAll();
    process.exit(0);
  });
  await modulesService.loadModulesFromConfig(moduleContext);
  // Modules may register tool-rule evaluators: re-resolve the rules files.
  applyToolRules(Tools, AllTools);

  RuntimeReload.configure(async () => {
    await modulesService.destroyModules();
    await Plugins.refreshConfiguredState();
    await Mcp.closeAll();

    Tools.resetTools();
    Tools.defineTools(includedTools, allTools);
    try {
      const agentCallDef = AllTools.getTool?.("agentCall");
      const agentCallFn = AllTools.getFunction?.("agentCall");
      if (agentCallDef) Tools.addTool(agentCallDef);
      if (agentCallFn) Tools.setFunction("agentCall", agentCallFn);
    } catch (_) {}

    await Behaviors.initFromConfig();
    await modulesService.registerModulesFromConfig({ Secrets, Extensions, Events });
    await Mcp.connectToConfigured(Tools);
    await Clients.registerConfiguredModels();
    await modulesService.loadModulesFromConfig(moduleContext);
    applyToolRules(Tools, AllTools);

    const config = await getConfig();
    return {
      tools: Tools.getTools().length,
      mcps: (config.mcps || []).length,
      modules: (config.modules || []).length,
    };
  });
  process.on("SIGTERM", async () => {
    await destroyAll();
    process.exit(0);
  });

  return { Tools, Clients, Agents, Events, MediaProcessor, modulesService };
}
