import { Command } from "commander";
import type { AcpAgentLike, AcpMcpServer } from "../acp/server";

type AcpOptions = { agent?: string; model?: string; provider?: string };

const log = (msg: string) => process.stderr.write(msg + "\n");

/** Convert an ACP McpServer entry to a knowhow McpConfig. */
export function acpServerToMcpConfig(s: AcpMcpServer): any {
  if (s.type === "http" || (s.url && !s.command)) {
    const cfg: any = { name: s.name, url: s.url, autoConnect: false };
    for (const h of s.headers ?? []) {
      const m = /^Bearer\s+(.+)$/i.exec(h.value ?? "");
      if (h.name.toLowerCase() === "authorization" && m) {
        cfg.authorization_token = m[1];
        cfg.authorization_scheme = "bearer";
      } else {
        log(`[acp] MCP server '${s.name}': header '${h.name}' is not supported and was ignored`);
      }
    }
    return cfg;
  }
  const env: Record<string, string> = {};
  for (const e of s.env ?? []) env[e.name] = e.value;
  return {
    name: s.name,
    command: s.command,
    args: s.args ?? [],
    env,
    autoConnect: false,
  };
}

async function serveAcp(opts: AcpOptions) {
  // stdout is the JSON-RPC channel (cli.ts already redirects early; safety net).
  const { logger } = await import("../logger");
  const out = logger.redirectStdoutToStderr();

  const { setupServices } = await import("./services");
  const { services } = await import("../services");
  const { JsonRpcPeer } = await import("../acp/jsonRpc");
  const { KnowhowAcpServer } = await import("../acp/server");
  const { createAgent, agentConstructors } = await import("../agents");
  const { applyDefaultMessageProcessors } = await import("../processors/defaultProcessors");
  const { getConfig } = await import("../config");
  const { version } = require("../../package.json");

  const { Tools } = await setupServices();
  const { Mcp, Agents, Clients } = services();
  const config: any = await getConfig();
  const agentName: string = opts.agent ?? config?.chat?.defaultAgent ?? "Patcher";

  const peer = new JsonRpcPeer(
    process.stdin,
    { write: (chunk: string) => out.write(chunk) },
    {
      onError: (e) => log(`[acp] ${e.message}`),
      trace: process.env.KNOWHOW_ACP_TRACE
        ? (dir, msg) => log(`[acp ${dir}] ${JSON.stringify(msg).slice(0, 500)}`)
        : undefined,
    }
  );

  const server = new KnowhowAcpServer(peer, {
    version,
    log,
    createAgent: ({ sessionId }) => {
      const ctx = Agents.getAgentContext();
      let agent: any;
      if ((agentConstructors as any)[agentName]) {
        agent = createAgent(agentName as any, ctx);
      } else {
        // Config agents / external runtimes: a fresh instance per session.
        agent = Agents.createAgentInstance(agentName, ctx);
      }
      if (agent.messageProcessor && agent.tools) applyDefaultMessageProcessors(agent);
      if (opts.model) {
        agent.setModel(opts.model);
        agent.setModelPreferences([{ model: opts.model, provider: opts.provider as any }]);
      }
      if (opts.provider) agent.setProvider(opts.provider as any);
      agent.newTask(sessionId);
      return agent as AcpAgentLike;
    },
    connectMcpServers: async (servers) => {
      let added = false;
      for (const s of servers) {
        try {
          if (Mcp.getClientIndex(s.name) >= 0) continue;
          const cfg = acpServerToMcpConfig(s);
          Mcp.createClient(cfg, await Mcp.createTransport(cfg));
          const r = await Mcp.connectSingle(s.name);
          if (r.success) added = true;
          else log(`[acp] could not connect MCP server '${s.name}': ${r.error}`);
        } catch (e: any) {
          log(`[acp] could not connect MCP server '${s.name}': ${e?.message ?? e}`);
        }
      }
      if (added) await Mcp.addTools(Tools);
    },
    contextSize: (agent: any) => {
      try {
        const model = opts.model ?? agent.getModel?.();
        const provider = opts.provider ?? agent.getProvider?.();
        return Clients.getContextLimit(provider, model)?.contextLimit ?? 0;
      } catch {
        return 0;
      }
    },
  });

  const shutdown = async () => {
    // Let responses to already-received requests get written before tearing down
    // (stdin may end in the same tick as the last request).
    await new Promise((r) => setTimeout(r, 50));
    await server.dispose().catch(() => undefined);
    await Mcp.closeAll().catch(() => undefined);
    await new Promise<void>((r) => out.write("", () => r()));
    process.exit(0);
  };
  process.stdin.resume();
  log(`[knowhow acp] ready (agent=${agentName})`);
  // Stay alive until the client closes stdin (bin/knowhow exits after main()).
  await new Promise<void>((resolve) => peer.on("close", () => resolve()));
  await shutdown();
}

export function addAcpCommand(program: Command) {
  program
    .command("acp")
    .description("Run Knowhow as an ACP (Agent Client Protocol) agent over stdio")
    .option("--agent <name>", "Agent to run (default: chat.defaultAgent or Patcher)")
    .option("--model <model>", "Model override")
    .option("--provider <provider>", "Provider override")
    .action(async (opts: AcpOptions) => {
      try {
        await serveAcp(opts);
      } catch (err: any) {
        console.error(`✗ knowhow acp: ${err?.stack || err?.message || err}`);
        process.exit(1);
      }
    });
}
