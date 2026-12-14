import { Command } from "commander";
import { getConfig, getGlobalConfig, updateConfig, updateGlobalConfig } from "../config";
import { McpConfig } from "../types";
import * as fs from "fs";
import { KnowhowSimpleClient, KNOWHOW_API_URL } from "../services/KnowhowClient";
import { McpService } from "../services/Mcp";
import http from "../utils/http";
import { getJwtRef, getActiveRemoteSync } from "../remotes";
import {
  applyUpdates,
  pinEntryIfUnpinned,
  planInstall,
  planUpdates,
} from "../services/mcpInstall";

// ──────────────────────────────────────────────────────────────────────────────
// Transport inference helper
// ──────────────────────────────────────────────────────────────────────────────

function inferTransport(opts: {
  url?: string;
  command?: string;
  transport?: string;
}): "http" | "sse" | "stdio" {
  if (opts.transport) return opts.transport as "http" | "sse" | "stdio";
  if (opts.url) {
    if (opts.url.endsWith("/sse") || opts.url.includes("/sse?")) return "sse";
    return "http";
  }
  return "stdio";
}

// ──────────────────────────────────────────────────────────────────────────────
// Formatting helpers
// ──────────────────────────────────────────────────────────────────────────────

function formatLocalMcpList(mcps: McpConfig[], statusMap: Record<string, { connected: boolean; toolCount: number; error?: string }> = {}) {
  if (!mcps || mcps.length === 0) {
    console.log("No MCP servers configured locally.");
    return;
  }
  console.log(`\n${"─".repeat(60)}`);
  console.log("  Local MCP Servers");
  console.log(`${"─".repeat(60)}`);
  for (const mcp of mcps) {
    const status = statusMap[mcp.name];
    const transport = inferTransport(mcp);
    const endpoint = mcp.url ? mcp.url : mcp.command ? `${mcp.command} ${(mcp.args || []).join(" ")}`.trim() : "(none)";
    let statusIcon = "○";
    let statusText = "not tested";
    if (status) {
      if (status.connected) {
        statusIcon = "✓";
        statusText = `connected (${status.toolCount} tools)`;
      } else {
        statusIcon = "✗";
        statusText = `failed: ${status.error || "unknown error"}`;
      }
    }
    console.log(`\n  ${statusIcon} ${mcp.name}`);
    console.log(`    transport : ${transport}`);
    console.log(`    endpoint  : ${endpoint}`);
    if (mcp.authorization_token_file) {
      console.log(`    auth file : ${mcp.authorization_token_file}`);
    }
    if (mcp.autoConnect === false) {
      console.log(`    auto-connect: false`);
    }
    if (status) {
      console.log(`    status    : ${statusText}`);
    }
  }
  console.log(`${"─".repeat(60)}\n`);
}

function formatRemoteMcpList(servers: any[]) {
  if (!servers || servers.length === 0) {
    console.log("No remote MCP servers configured for this organisation.");
    return;
  }
  console.log(`\n${"─".repeat(60)}`);
  console.log("  Remote MCP Servers (backend)");
  console.log(`${"─".repeat(60)}`);
  for (const s of servers) {
    const transport = s.url ? (s.url.endsWith("/sse") ? "sse" : "http") : "stdio";
    const endpoint = s.url ? s.url : s.command ? `${s.command} ${(s.args || []).join(" ")}`.trim() : "(none)";
    const enabledIcon = s.enabled !== false ? "✓" : "○";
    console.log(`\n  ${enabledIcon} ${s.name}  (${s.uniqueName})`);
    console.log(`    id        : ${s.id}`);
    console.log(`    transport : ${transport}`);
    console.log(`    endpoint  : ${endpoint}`);
    if (s.url) {
      const proxyUrl = `${KNOWHOW_API_URL}/api/mcp-proxy/${s.id}/mcp`;
      console.log(`    proxy url : ${proxyUrl}`);
    }
    if (s.enabled === false) {
      console.log(`    enabled   : false`);
    }
    if (s.authConfig && typeof s.authConfig === "object") {
      const ac = s.authConfig as Record<string, any>;
      console.log(`    auth type : ${ac.type || "unknown"}`);
      if (ac.type === "basic") {
        console.log(`    username  : secret:${ac.usernameSecretKey || "(not set)"}`);
        console.log(`    password  : secret:${ac.passwordSecretKey || "(not set)"}`);
      } else if (ac.type === "api_key") {
        console.log(`    api key   : secret:${ac.keySecretKey || "(not set)"} (${ac.location || "header"}:${ac.keyName || "?"})`);
      } else if (ac.type === "oauth2_static" || ac.type === "oauth2_dynamic") {
        console.log(`    oauth     : ${ac.tokenUrl || ac.discoveryUrl || "(url not set)"}`);
      }
    }
  }
  console.log(`${"─".repeat(60)}\n`);
}

// ──────────────────────────────────────────────────────────────────────────────
// Test connectivity of local servers
// ──────────────────────────────────────────────────────────────────────────────

async function testLocalConnections(mcps: McpConfig[]): Promise<Record<string, { connected: boolean; toolCount: number; error?: string }>> {
  const results: Record<string, { connected: boolean; toolCount: number; error?: string }> = {};
  const mcpService = new McpService();

  for (const mcp of mcps) {
    try {
      await mcpService.createStdioClients([mcp]);
      await mcpService.connectAutoServers();
      const tools = await mcpService.getTools();
      results[mcp.name] = { connected: true, toolCount: tools.length };
      await mcpService.closeTransports();
      // Reset for next iteration
      (mcpService as any).clients = [];
      (mcpService as any).transports = [];
      (mcpService as any).config = [];
      (mcpService as any).connected = [];
      (mcpService as any).tools = [];
    } catch (err: any) {
      results[mcp.name] = { connected: false, toolCount: 0, error: err.message };
    }
  }
  return results;
}

// ──────────────────────────────────────────────────────────────────────────────
// Direct tool access (mcp tools / mcp call)
// ──────────────────────────────────────────────────────────────────────────────

/** Connect to one configured local server (regardless of autoConnect). */
async function withLocalServer<T>(
  name: string,
  timeoutMs: number,
  fn: (client: any) => Promise<T>
): Promise<T> {
  const config = await getConfig();
  const mcpConfig = (config.mcps || []).find((m) => m.name === name);
  if (!mcpConfig) {
    const names = (config.mcps || []).map((m) => m.name).join(", ") || "(none)";
    throw new Error(`MCP server '${name}' not found in local config. Configured: ${names}`);
  }
  const service = new McpService();
  try {
    await service.createStdioClients([{ ...mcpConfig, autoConnect: false }]);
    const result = await service.connectSingle(name, timeoutMs);
    if (!result.success) {
      throw new Error(`Could not connect to '${name}': ${result.error}`);
    }
    return await fn(service.clients[0]);
  } finally {
    await service.closeAll().catch(() => undefined);
  }
}

function parseToolArgs(raw?: string, file?: string): Record<string, unknown> {
  const text = file ? fs.readFileSync(file, "utf8") : raw;
  if (!text || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("arguments must be a JSON object");
    }
    return parsed;
  } catch (err: any) {
    throw new Error(`Invalid tool arguments JSON: ${err.message}`);
  }
}

function summariseSchema(schema: any): string {
  const props = schema?.properties || {};
  const required = new Set<string>(schema?.required || []);
  return Object.entries(props)
    .map(([key, p]: [string, any]) => {
      const type = p?.enum ? p.enum.join("|") : p?.type || "any";
      return `${key}${required.has(key) ? "" : "?"}: ${type}`;
    })
    .join(", ");
}

async function listServerTools(name: string, opts: any) {
  const timeout = Number(opts.timeout) || 30000;
  const tools = await withLocalServer(name, timeout, async (client) => {
    const res = await client.listTools();
    return res.tools as any[];
  });
  const filter = opts.filter ? String(opts.filter).toLowerCase() : "";
  const shown = filter
    ? tools.filter((t) => `${t.name} ${t.description || ""}`.toLowerCase().includes(filter))
    : tools;
  if (opts.json) {
    console.log(JSON.stringify(shown, null, 2));
    return;
  }
  console.log(`\n${name}: ${shown.length} tool(s)${filter ? ` matching "${opts.filter}"` : ""}\n`);
  for (const t of shown) {
    console.log(`  ${t.name}(${summariseSchema(t.inputSchema)})`);
    if (t.description) {
      const desc = String(t.description).replace(/\s+/g, " ").trim();
      console.log(`      ${desc.length > 200 ? desc.slice(0, 197) + "..." : desc}`);
    }
    if (opts.schema) {
      console.log(
        JSON.stringify(t.inputSchema, null, 2)
          .split("\n")
          .map((l) => `      ${l}`)
          .join("\n")
      );
    }
  }
  console.log("");
}

async function callServerTool(name: string, tool: string, rawArgs: string | undefined, opts: any) {
  const args = parseToolArgs(rawArgs, opts.argsFile);
  const timeout = Number(opts.timeout) || 60000;
  const result = await withLocalServer(name, timeout, (client) =>
    client.callTool({ name: tool, arguments: args }, undefined, {
      timeout,
      maxTotalTimeout: timeout,
    })
  );
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const item of (result as any)?.content || []) {
      if (item.type === "text") console.log(item.text);
      else if (item.type === "image") console.log(`[image ${item.mimeType}, ${String(item.data || "").length} base64 chars]`);
      else console.log(JSON.stringify(item, null, 2));
    }
  }
  if ((result as { isError?: boolean } | undefined)?.isError) process.exitCode = 1;
}

// ──────────────────────────────────────────────────────────────────────────────
// Main command registrar
// ──────────────────────────────────────────────────────────────────────────────

// ──────────────────────────────────────────────────────────────────────────────
// mcp serve: stdio MCP bridge for external agent runtimes (Claude Code, ...)
// ──────────────────────────────────────────────────────────────────────────────

async function serveMcp(opts: {
  tools?: string;
  servers?: string;
  knowhowTools?: boolean;
  list?: boolean;
}) {
  // stdout is the MCP channel: make sure nothing else is printed there
  // (cli.ts already does this before loading anything; this is a safety net).
  const { logger } = await import("../logger");
  const out = logger.redirectStdoutToStderr();

  const { setupServices } = await import("./services");
  const { McpServerService } = await import("../services/McpServer");
  const { selectBridgeTools, splitList } = await import("../services/mcpServeSelection");
  const { PassThrough } = await import("stream");
  const { version } = require("../../package.json");

  const { services } = await import("../services");
  const { Tools } = await setupServices();
  const { Mcp } = services();

  // Servers named explicitly with --servers are an explicit opt-in: connect
  // them on demand even if the auto-connect policy skipped them (same as the
  // connectMcpServer tool).
  let requested = splitList(opts.servers);
  const allServers = requested.includes("*");
  if (allServers) requested = Mcp.config.map((c) => c.name).filter(Boolean);
  let added = false;
  for (const name of requested) {
    const idx = Mcp.getClientIndex(name);
    if (idx < 0) {
      console.error(`[knowhow mcp serve] unknown MCP server '${name}' (not in knowhow.json mcps)`);
      continue;
    }
    if (Mcp.connected[idx]) continue;
    const r = await Mcp.connectSingle(name);
    if (r.success) added = true;
    else console.error(`[knowhow mcp serve] could not connect '${name}': ${r.error}`);
  }
  if (added) await Mcp.addTools(Tools);

  const servers = Mcp.config
    .map((c, i) => ({ prefix: Mcp.getToolPrefix(i), name: c.name, connected: !!Mcp.connected[i] }))
    .filter((s) => s.name);
  const selected = selectBridgeTools(Tools.getCatalogTools(), servers, {
    tools: splitList(opts.tools),
    servers: allServers ? [] : requested,
    includeKnowhowTools: !!opts.knowhowTools,
  });

  for (const s of servers) {
    console.error(`[knowhow mcp serve] ${s.connected ? "✓" : "✗"} ${s.name}`);
  }
  console.error(`[knowhow mcp serve] serving ${selected.length} tools`);
  if (opts.list) {
    for (const s of selected) console.error(`  ${s.publicName}  (${s.tool.function.name})`);
    return;
  }

  const rename = new Map(selected.map((s) => [s.tool.function.name, s.publicName]));
  const server = new McpServerService(Tools)
    .createServer("knowhow", version)
    .withTools(selected.map((s) => s.tool), {
      rename: (n) => rename.get(n) || n,
      allowNoProps: true,
    });

  // Writable that bypasses the diverted process.stdout.
  const stdout = new PassThrough();
  stdout.on("data", (chunk) => out.write(chunk));
  await server.runStdioServer(process.stdin, stdout);

  // Stay alive until the client closes stdin (bin/knowhow exits after main()).
  await new Promise<void>((resolve) => {
    process.stdin.on("end", resolve);
    process.stdin.on("close", resolve);
  });
  await Mcp.closeAll().catch(() => undefined);
  process.exit(0);
}

export function addMcpCommands(program: Command): void {
  const mcp = program
    .command("mcp")
    .description("Manage MCP (Model Context Protocol) servers");

  // ── mcp add ────────────────────────────────────────────────────────────────
  mcp
    .command("add <name> [endpoint]")
    .description(
      "Add an MCP server.\n" +
      "  For HTTP/SSE servers:  knowhow mcp add myserver https://example.com/mcp\n" +
      "  For stdio servers:     knowhow mcp add myserver --command npx --args '-y,some-mcp-server'\n" +
      "  Remote (backend):      knowhow mcp add myserver https://example.com/mcp --remote"
    )
    .option("--transport <transport>", "Transport type: http, sse, stdio (auto-detected if omitted)")
    .option("--command <cmd>", "Command to run for stdio servers (e.g. npx)")
    .option("--args <args>", "Comma-separated args for stdio command (e.g. '-y,some-mcp-server')")
    .option("--env <KEY=VALUE...>", "Environment variables for stdio servers (repeatable)", collect, [])
    .option("--header <Header: Value...>", "HTTP headers (stored as authorization_token_file hint)", collect, [])
    .option("--auth-token-file <path>", "Path to file containing the bearer/basic auth token")
    .option("--auth-scheme <scheme>", "Auth scheme: bearer or basic (default: bearer)", "bearer")
    .option("--no-auto-connect", "Do not auto-connect to this server on startup")
    .option("--remote", "Add to the knowhow backend instead of the local config")
    .option("--unique-name <uniqueName>", "Unique name for remote MCP server (defaults to <name>)")
    .option("--secret-mapping <json>", "Secret mapping JSON for remote MCP (e.g. '{\"MY_ENV\": \"secret.name.field\"}')")
    .option("--auth-config <json>", "Auth config JSON for remote MCP (e.g. '{\"type\":\"basic\",\"usernameSecretKey\":\"grafana.username\",\"passwordSecretKey\":\"grafana.password\"}')")
    .action(async (name: string, endpoint: string | undefined, opts: any) => {
      // Build stdioArgs from --command / --args options
      const stdioArgs: string[] = [];
      if (opts.command) {
        stdioArgs.push(opts.command);
        if (opts.args) {
          // Support both comma-separated and space-separated args
          const parsedArgs = opts.args.includes(",")
            ? opts.args.split(",").map((a: string) => a.trim())
            : opts.args.split(" ").map((a: string) => a.trim()).filter(Boolean);
          stdioArgs.push(...parsedArgs);
        }
      }

      const transport = inferTransport({ url: endpoint, command: stdioArgs[0], transport: opts.transport });

      if (opts.remote) {
        await addRemoteMcp(name, endpoint, transport, opts, stdioArgs);
      } else {
        await addLocalMcp(name, endpoint, transport, opts, stdioArgs);
      }
    });

  // ── mcp list ───────────────────────────────────────────────────────────────
  mcp
    .command("list")
    .description("List configured MCP servers")
    .option("--remote", "List MCP servers from the knowhow backend")
    .option("--test", "Test connectivity and show tool counts (local only)")
    .action(async (opts: any) => {
      if (opts.remote) {
        await listRemoteMcps();
      } else {
        await listLocalMcps(opts.test);
      }
    });

  // ── mcp remove ─────────────────────────────────────────────────────────────
  mcp
    .command("remove <name>")
    .description("Remove an MCP server from the local config")
    .option("--remote", "Remove from the knowhow backend instead")
    .action(async (name: string, opts: any) => {
      if (opts.remote) {
        await removeRemoteMcp(name);
      } else {
        await removeLocalMcp(name);
      }
    });

  // ── mcp get ────────────────────────────────────────────────────────────────
  mcp
    .command("get <name>")
    .description("Show details for a specific MCP server")
    .option("--remote", "Look up from the knowhow backend")
    .action(async (name: string, opts: any) => {
      if (opts.remote) {
        await getRemoteMcp(name);
      } else {
        await getLocalMcp(name);
      }
    });

  // ── mcp serve ──────────────────────────────────────────────────────────────
  mcp
    .command("serve")
    .description(
      "Serve Knowhow's MCP servers (and optionally its own tools) as ONE stdio MCP server. " +
        "Used to give Claude Code / other agent CLIs your knowhow.json MCPs: " +
        `claude --mcp-config '{"mcpServers":{"knowhow":{"command":"knowhow","args":["mcp","serve"]}}}'`
    )
    .option("--tools <globs>", "Comma-separated globs on tool names (e.g. 'browser_*,grafana*')")
    .option("--servers <names>", "Comma-separated MCP server names from knowhow.json to expose ('*' = all). Named servers are connected even if auto-connect skipped them")
    .option("--knowhow-tools", "Also expose Knowhow's built-in tools (kh_*, agentCall, ...)")
    .option("--list", "Print the tools that would be served (to stderr) and exit")
    .action(async (opts: any) => {
      try {
        await serveMcp(opts);
      } catch (err: any) {
        console.error(`✗ knowhow mcp serve: ${err?.stack || err?.message || err}`);
        process.exit(1);
      }
      if (opts.list) process.exit(0);
    });

  // ── mcp tools ──────────────────────────────────────────────────────────────
  mcp
    .command("tools <name>")
    .description("Connect to a local MCP server and list its tools")
    .option("--json", "Print the raw tool list (names, descriptions, input schemas) as JSON")
    .option("--schema", "Include each tool's full input schema")
    .option("--filter <text>", "Only show tools whose name/description contains <text>")
    .option("--timeout <ms>", "Connection timeout in ms", "30000")
    .action(async (name: string, opts: any) => {
      try {
        await listServerTools(name, opts);
      } catch (err: any) {
        console.error(`✗ ${err.message}`);
        process.exitCode = 1;
      }
      process.exit(process.exitCode ?? 0);
    });

  // ── mcp call ───────────────────────────────────────────────────────────────
  mcp
    .command("call <name> <tool> [args]")
    .description(
      "Call a tool on a local MCP server. [args] is a JSON object, e.g. " +
        `knowhow mcp call browser browser_tabs '{"action":"list"}'`
    )
    .option("--args-file <path>", "Read the JSON arguments from a file")
    .option("--json", "Print the raw MCP result as JSON instead of the text content")
    .option("--timeout <ms>", "Connect + call timeout in ms", "60000")
    .action(async (name: string, tool: string, rawArgs: string | undefined, opts: any) => {
      try {
        await callServerTool(name, tool, rawArgs, opts);
      } catch (err: any) {
        console.error(`✗ ${err.message}`);
        process.exitCode = 1;
      }
      process.exit(process.exitCode ?? 0);
    });

  // ── mcp install ────────────────────────────────────────────────────────────
  mcp
    .command("install <package>")
    .description(
      "Install an npm-distributed MCP server pinned to an EXACT version (never @latest in config).\n" +
      "  knowhow mcp install @playwright/mcp@0.0.86     pin that exact version\n" +
      "  knowhow mcp install @playwright/mcp@latest     resolve to the current exact version, then pin it\n" +
      "  knowhow mcp install @playwright/mcp --update   re-resolve an existing entry to the newest version\n" +
      "Writes `npx -y <pkg>@<exact>` plus the registry integrity to .knowhow/knowhow.json."
    )
    .option("--name <name>", "MCP server name (default: derived from the package)")
    .option("--update", "Bump an existing entry to the newest published version and re-pin it")
    .option("--arg <arg...>", "Extra argument passed to the server (repeatable)", collect, [])
    .option("--env <KEY=VALUE...>", "Environment variables for the server (repeatable)", collect, [])
    .option("--no-auto-connect", "Do not auto-connect to this server on startup")
    .option("-y, --yes", "Do not ask for confirmation")
    .option("--dry-run", "Show what would be written without changing the config")
    .action(async (pkg: string, opts: any) => {
      await installLocalMcp(pkg, opts);
    });

  mcp
    .command("pin [name]")
    .description("Resolve floating npm tags/ranges to exact versions, leaving existing pins alone. Use mcp update to upgrade pins.")
    .option("--global", "Edit ~/.knowhow/knowhow.json instead of project config")
    .option("-y, --yes", "Apply without asking for confirmation")
    .option("--dry-run", "Show planned pins without writing")
    .action((name, opts) => updateLocalMcps(name, { ...opts, pinOnly: true }));

  // ── mcp update ─────────────────────────────────────────────────────────────
  mcp
    .command("update [name]")
    .description(
      "Local: bump pinned npx MCP servers to the newest published version (pins unpinned @latest entries too).\n" +
      "Remote (--remote): update a backend MCP server configuration."
    )
    .option("--remote", "Update a server in the knowhow backend instead of the local config")
    .option("--to <version>", "Local: pin this version/tag/range instead of the newest (requires <name>)")
    .option("-y, --yes", "Local: apply without asking for confirmation")
    .option("--dry-run", "Local: show planned changes without writing")
    .option("--url <url>", "Remote: new URL for the server")
    .option("--auth-config <json>", "Remote: new auth config JSON")
    .option("--secret-mapping <json>", "Remote: new secret mapping JSON")
    .option("--env <KEY=VALUE...>", "Remote: environment variables (repeatable)", collect, [])
    .option("--enabled <bool>", "Remote: enable or disable (true/false)")
    .action(async (name: string | undefined, opts: any) => {
      if (opts.remote) {
        if (!name) {
          console.error("✗ mcp update --remote requires a server name.");
          process.exit(1);
        }
        await updateRemoteMcp(name, opts);
        return;
      }
      await updateLocalMcps(name, opts);
    });

  mcp
    .command("secrets")
    .description("Manage remote secrets for MCP servers (requires --remote)")
    .option("--list", "List all org secrets")
    .option("--create <name>", "Create a secret with the given name")
    .option("--value <value>", "Value for the secret (used with --create)")
    .option("--value-file <path>", "Read secret value from file (used with --create)")
    .option("--delete <nameOrId>", "Delete a secret by name or id")
    .action(async (opts: any) => {
      if (opts.list) {
        await listRemoteSecrets();
      } else if (opts.create) {
        let value = opts.value;
        if (!value && opts.valueFile) {
          value = fs.readFileSync(opts.valueFile, "utf-8").trim();
        }
        if (!value) {
          console.error("✗ --value or --value-file is required with --create");
          process.exit(1);
        }
        await createRemoteSecret(opts.create, value);
      } else if (opts.delete) {
        await deleteRemoteSecret(opts.delete);
      } else {
        // Default: list
        await listRemoteSecrets();
      }
    });

}

// ──────────────────────────────────────────────────────────────────────────────
// Local operations
// ──────────────────────────────────────────────────────────────────────────────

async function addLocalMcp(
  name: string,
  endpoint: string | undefined,
  transport: "http" | "sse" | "stdio",
  opts: any,
  stdioArgs: string[]
) {
  const config = await getConfig();
  const mcps: McpConfig[] = config.mcps || [];

  if (mcps.find((m) => m.name === name)) {
    console.error(`✗ MCP server '${name}' already exists. Use 'mcp remove ${name}' first.`);
    process.exit(1);
  }

  const entry: McpConfig = { name };

  if (transport === "stdio") {
    if (!stdioArgs.length) {
      console.error("✗ Stdio transport requires a command. Use: knowhow mcp add <name> -- <command> [args...]");
      process.exit(1);
    }
    entry.command = stdioArgs[0];
    entry.args = stdioArgs.slice(1);
    if (opts.env && opts.env.length) {
      entry.env = parseEnvList(opts.env);
    }
  } else {
    // http or sse
    if (!endpoint) {
      console.error("✗ HTTP/SSE transport requires a URL.");
      process.exit(1);
    }
    entry.url = endpoint;

    // Auth token file
    if (opts.authTokenFile) {
      entry.authorization_token_file = opts.authTokenFile;
      // Store the auth scheme (bearer or basic) - only needed for non-default
      if (opts.authScheme && opts.authScheme !== "bearer") {
        entry.authorization_scheme = opts.authScheme as "bearer" | "basic";
      }
    }

    // Inline headers (e.g. --header "Authorization: Bearer token")
    if (opts.header && opts.header.length) {
      const authHeader = (opts.header as string[]).find((h) =>
        h.toLowerCase().startsWith("authorization:")
      );
      if (authHeader) {
        const tokenMatch = authHeader.match(/:\s*(?:Bearer|Basic)\s+(.+)/i);
        if (tokenMatch) {
          entry.authorization_token = tokenMatch[1].trim();
        }
      }
    }
  }

  if (opts.autoConnect === false) {
    entry.autoConnect = false;
  }

  // CLI-2: never persist an unpinned package (`npx -y pkg`, `pkg@latest`, ranges).
  try {
    const pinned = pinEntryIfUnpinned(entry);
    if (pinned) {
      console.log(`  Pinned ${pinned.name} to exact version ${pinned.version}`);
    }
  } catch (e) {
    console.error(
      `✗ Could not pin the MCP package to an exact version: ${e instanceof Error ? e.message : e}\n` +
        `  Re-run with an exact version (e.g. pkg@1.2.3) or use 'knowhow mcp install <pkg>'.`
    );
    process.exit(1);
  }

  mcps.push(entry);
  config.mcps = mcps;
  await updateConfig(config);

  console.log(`✓ Added MCP server '${name}' (transport: ${transport}) to .knowhow/knowhow.json`);
  if (entry.url) console.log(`  URL: ${entry.url}`);
  if (entry.command) console.log(`  Command: ${entry.command} ${(entry.args || []).join(" ")}`);
}

async function confirmPrompt(question: string): Promise<boolean> {
  const readline = await import("readline");
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question} (y/N) `, (a) => {
      rl.close();
      resolve(/^y(es)?$/i.test(a.trim()));
    });
  });
}

/** Non-interactive sessions fail closed unless --yes was passed. */
async function confirmOrExit(question: string, yes?: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    console.error("✗ Refusing to change MCP config non-interactively without --yes.");
    process.exit(1);
  }
  return confirmPrompt(question);
}

async function installLocalMcp(pkg: string, opts: any) {
  let plan;
  const config = await getConfig();
  const mcps: McpConfig[] = config.mcps || [];
  try {
    plan = planInstall(mcps, pkg, {
      name: opts.name,
      update: opts.update,
      extraArgs: opts.arg,
      env: opts.env && opts.env.length ? parseEnvList(opts.env) : undefined,
      autoConnect: opts.autoConnect,
    });
  } catch (e) {
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }

  const spec = `${plan.to.name}@${plan.to.version}`;
  if (plan.integrityChanged) {
    console.error(
      `✗ ${spec} is already pinned for '${plan.entry.name}', but the registry now serves different content ` +
        `(integrity changed).\n  recorded: ${mcps.find((m) => m.name === plan.entry.name)?.integrity}\n  registry: ${plan.to.integrity}\n` +
        `  Not changing anything. Investigate before re-pinning (remove the entry and install again to accept).`
    );
    process.exit(1);
  }
  if (plan.action === "unchanged") {
    console.log(`✓ '${plan.entry.name}' is already pinned to ${spec}. Nothing to do.`);
    return;
  }

  console.log(
    plan.action === "add"
      ? `Will add MCP server '${plan.entry.name}': npx -y ${spec}`
      : `Will update MCP server '${plan.entry.name}': ${plan.from} -> ${plan.to.version}`
  );
  if (plan.to.integrity) console.log(`  integrity: ${plan.to.integrity}`);
  console.log("  This package runs on your machine as your user every time the server starts. Only continue if you trust it.");

  if (opts.dryRun) {
    console.log("(dry run: config not changed)");
    return;
  }
  if (!(await confirmOrExit("Write this to .knowhow/knowhow.json?", opts.yes))) {
    console.log("Aborted.");
    return;
  }

  const idx = mcps.findIndex((m) => m.name === plan.entry.name);
  if (idx >= 0) mcps[idx] = plan.entry;
  else mcps.push(plan.entry);
  config.mcps = mcps;
  await updateConfig(config);
  console.log(`✓ ${plan.action === "add" ? "Added" : "Updated"} '${plan.entry.name}' pinned to ${spec}`);
}

async function updateLocalMcps(name: string | undefined, opts: any) {
  const config = opts.global ? await getGlobalConfig() : await getConfig();
  const mcps: McpConfig[] = config.mcps || [];
  if (opts.to && !name) {
    console.error("✗ --to needs a server name: knowhow mcp update <name> --to <version>");
    process.exit(1);
  }
  let items;
  try {
    items = planUpdates(mcps, { name, to: opts.to, pinOnly: opts.pinOnly });
  } catch (e) {
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
  if (items.length === 0) {
    console.log(opts.pinOnly ? "No unpinned MCP packages found." : "No npx-launched MCP servers found in local config.");
    return;
  }
  for (const i of items) {
    const line =
      i.status === "update" ? `${i.from} -> ${i.to!.version}`
      : i.status === "pin" ? `unpinned -> ${i.to!.version}`
      : i.status === "current" ? `${i.from} (up to date)`
      : i.status === "integrity-changed" ? `${i.from} registry content CHANGED for the same version (not touched)`
      : `error: ${i.error}`;
    console.log(`  ${i.name} (${i.package}): ${line}`);
  }
  const actionable = items.filter((i) => i.status === "update" || i.status === "pin");
  if (actionable.length === 0 || opts.dryRun) {
    if (opts.dryRun) console.log("(dry run: config not changed)");
    return;
  }
  if (!(await confirmOrExit(`Apply ${actionable.length} change(s)? These packages run on your machine.`, opts.yes))) {
    console.log("Aborted.");
    return;
  }
  const changed = applyUpdates(mcps, items);
  config.mcps = mcps;
  if (opts.global) await updateGlobalConfig(config);
  else await updateConfig(config);
  console.log(`✓ Updated ${changed.length} MCP server(s): ${changed.join(", ")}`);
}

async function listLocalMcps(test = false) {
  const config = await getConfig();
  const mcps: McpConfig[] = config.mcps || [];

  let statusMap: Record<string, { connected: boolean; toolCount: number; error?: string }> = {};
  if (test && mcps.length > 0) {
    console.log("Testing connections…");
    statusMap = await testLocalConnections(mcps);
  }

  formatLocalMcpList(mcps, statusMap);
}

async function removeLocalMcp(name: string) {
  const config = await getConfig();
  const mcps: McpConfig[] = config.mcps || [];
  const idx = mcps.findIndex((m) => m.name === name);
  if (idx < 0) {
    console.error(`✗ MCP server '${name}' not found in local config.`);
    process.exit(1);
  }
  mcps.splice(idx, 1);
  config.mcps = mcps;
  await updateConfig(config);
  console.log(`✓ Removed MCP server '${name}' from .knowhow/knowhow.json`);
}

async function getLocalMcp(name: string) {
  const config = await getConfig();
  const mcps: McpConfig[] = config.mcps || [];
  const mcp = mcps.find((m) => m.name === name);
  if (!mcp) {
    console.error(`✗ MCP server '${name}' not found in local config.`);
    process.exit(1);
  }
  console.log(JSON.stringify(mcp, null, 2));
}

// ──────────────────────────────────────────────────────────────────────────────
// Remote (backend) operations
// ──────────────────────────────────────────────────────────────────────────────

export async function getRemoteClient() {
  const client = new KnowhowSimpleClient();
  await client.checkJwt();
  return client;
}

async function addRemoteMcp(
  name: string,
  endpoint: string | undefined,
  transport: "http" | "sse" | "stdio",
  opts: any,
  stdioArgs: string[]
) {
  const client = await getRemoteClient();
  const uniqueName = opts.uniqueName || name;

  const body: Record<string, any> = {
    name,
    uniqueName,
    command: "url",
    args: [],
  };

  if (transport === "stdio") {
    if (!stdioArgs.length) {
      console.error("✗ Stdio transport requires a command. Use: knowhow mcp add --remote <name> -- <command> [args...]");
      process.exit(1);
    }
    body.command = stdioArgs[0];
    body.args = stdioArgs.slice(1);
    if (opts.env && opts.env.length) {
      body.env = parseEnvList(opts.env);
    }
  } else {
    if (!endpoint) {
      console.error("✗ HTTP/SSE transport requires a URL.");
      process.exit(1);
    }
    body.url = endpoint;
    body.command = "url";
    body.args = [];
    if (opts.env && opts.env.length) {
      body.env = parseEnvList(opts.env);
    }
  }

  // Optional secretMapping (JSON string or object)
  if (opts.secretMapping) {
    try {
      body.secretMapping = typeof opts.secretMapping === "string" ? JSON.parse(opts.secretMapping) : opts.secretMapping;
    } catch {
      console.error("✗ --secret-mapping must be valid JSON.");
      process.exit(1);
    }
  }

  // Optional authConfig (JSON string or object)
  if (opts.authConfig) {
    try {
      body.authConfig = typeof opts.authConfig === "string" ? JSON.parse(opts.authConfig) : opts.authConfig;
    } catch {
      console.error("✗ --auth-config must be valid JSON.");
      process.exit(1);
    }
  }

  try {
    const response = await http.post(
      `${KNOWHOW_API_URL}/api/org-mcp-servers`,
      body,
      { headers: (client as any).headers }
    );
    const server = (response as any).data || response;
    console.log(`✓ Created remote MCP server '${name}' (id: ${server.id})`);
    const proxyUrl = `${KNOWHOW_API_URL}/api/mcp-proxy/${server.id}/mcp`;
    console.log(`  Proxy URL: ${proxyUrl}`);
    console.log(`\nTo use this MCP locally via the backend proxy, add to your config:`);
    console.log(`  knowhow mcp add ${name}-remote ${proxyUrl} --auth-token-file ${getJwtRef(getActiveRemoteSync())}`);

    // Remind users to create secrets if authConfig references secret keys
    if (body.authConfig) {
      const ac = body.authConfig;
      const secretsNeeded: string[] = [];
      if (ac.type === "basic") {
        if (ac.usernameSecretKey) secretsNeeded.push(ac.usernameSecretKey);
        if (ac.passwordSecretKey) secretsNeeded.push(ac.passwordSecretKey);
      } else if (ac.type === "api_key" && ac.keySecretKey) {
        secretsNeeded.push(ac.keySecretKey);
      } else if (ac.type === "oauth2_static") {
        if (ac.clientIdSecretKey) secretsNeeded.push(ac.clientIdSecretKey);
        if (ac.clientSecretSecretKey) secretsNeeded.push(ac.clientSecretSecretKey);
      }
      if (secretsNeeded.length > 0) {
        console.log(`\n⚠  This server uses auth secrets. Ensure the following org secrets exist:`);
        for (const key of secretsNeeded) {
          console.log(`     knowhow mcp secrets --create ${key} --value <YOUR_VALUE>`);
        }
      }
    }
  } catch (err: any) {
    const msg = err?.response?.data?.message || err.message;
    console.error(`✗ Failed to create remote MCP server: ${msg}`);
    process.exit(1);
  }
}

async function listRemoteMcps() {
  const client = await getRemoteClient();

  try {
    const response = await http.get(
      `${KNOWHOW_API_URL}/api/org-mcp-servers`,
      { headers: (client as any).headers }
    );
    const servers: any[] = (response as any).data || response;
    formatRemoteMcpList(Array.isArray(servers) ? servers : []);
  } catch (err: any) {
    const msg = err?.response?.data?.message || err.message;
    console.error(`✗ Failed to list remote MCP servers: ${msg}`);
    process.exit(1);
  }
}

async function removeRemoteMcp(nameOrId: string) {
  const client = await getRemoteClient();

  // First fetch the list to resolve name → id
  let servers: any[] = [];
  try {
    const response = await http.get(
      `${KNOWHOW_API_URL}/api/org-mcp-servers`,
      { headers: (client as any).headers }
    );
    servers = (response as any).data || response;
    if (!Array.isArray(servers)) servers = [];
  } catch (err: any) {
    console.error(`✗ Failed to fetch remote MCP servers: ${err.message}`);
    process.exit(1);
  }

  const server = servers.find((s) => s.id === nameOrId || s.name === nameOrId || s.uniqueName === nameOrId);
  if (!server) {
    console.error(`✗ Remote MCP server '${nameOrId}' not found.`);
    process.exit(1);
  }

  try {
    await http.delete(
      `${KNOWHOW_API_URL}/api/org-mcp-servers/${server.id}`,
      { headers: (client as any).headers }
    );
    console.log(`✓ Removed remote MCP server '${server.name}' (id: ${server.id})`);
  } catch (err: any) {
    const msg = err?.response?.data?.message || err.message;
    console.error(`✗ Failed to remove remote MCP server: ${msg}`);
    process.exit(1);
  }
}

async function getRemoteMcp(nameOrId: string) {
  const client = await getRemoteClient();

  let servers: any[] = [];
  try {
    const response = await http.get(
      `${KNOWHOW_API_URL}/api/org-mcp-servers`,
      { headers: (client as any).headers }
    );
    servers = (response as any).data || response;
    if (!Array.isArray(servers)) servers = [];
  } catch (err: any) {
    console.error(`✗ Failed to fetch remote MCP servers: ${err.message}`);
    process.exit(1);
  }

  const server = servers.find((s) => s.id === nameOrId || s.name === nameOrId || s.uniqueName === nameOrId);
  if (!server) {
    console.error(`✗ Remote MCP server '${nameOrId}' not found.`);
    process.exit(1);
  }

  console.log(JSON.stringify(server, null, 2));
  const proxyUrl = `${KNOWHOW_API_URL}/api/mcp-proxy/${server.id}/mcp`;
  console.log(`\n  Proxy URL: ${proxyUrl}`);
}

async function updateRemoteMcp(nameOrId: string, opts: any) {
  const client = await getRemoteClient();

  // First list to resolve name → id
  let servers: any[] = [];
  try {
    const response = await http.get(
      `${KNOWHOW_API_URL}/api/org-mcp-servers`,
      { headers: (client as any).headers }
    );
    servers = (response as any).data || response;
    if (!Array.isArray(servers)) servers = [];
  } catch (err: any) {
    console.error(`✗ Failed to fetch remote MCP servers: ${err.message}`);
    process.exit(1);
  }

  const server = servers.find((s) => s.id === nameOrId || s.name === nameOrId || s.uniqueName === nameOrId);
  if (!server) {
    console.error(`✗ Remote MCP server '${nameOrId}' not found.`);
    process.exit(1);
  }

  const body: Record<string, any> = {};
  if (opts.url) body.url = opts.url;
  if (opts.enabled !== undefined) body.enabled = opts.enabled === "true";
  if (opts.env && opts.env.length) body.env = parseEnvList(opts.env);
  if (opts.secretMapping) {
    try { body.secretMapping = JSON.parse(opts.secretMapping); } catch { console.error("✗ --secret-mapping must be valid JSON."); process.exit(1); }
  }
  if (opts.authConfig) {
    try { body.authConfig = JSON.parse(opts.authConfig); } catch { console.error("✗ --auth-config must be valid JSON."); process.exit(1); }
  }

  try {
    const response = await http.put(
      `${KNOWHOW_API_URL}/api/org-mcp-servers/${server.id}`,
      body,
      { headers: (client as any).headers }
    );
    const updated = (response as any).data || response;
    console.log(`✓ Updated remote MCP server '${updated.name}' (id: ${updated.id})`);
    console.log(JSON.stringify(updated, null, 2));
  } catch (err: any) {
    const msg = err?.response?.data?.message || err.message;
    console.error(`✗ Failed to update remote MCP server: ${msg}`);
    process.exit(1);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Utility
// ──────────────────────────────────────────────────────────────────────────────

function collect(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

function parseEnvList(envList: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const item of envList) {
    const eqIdx = item.indexOf("=");
    if (eqIdx > 0) {
      env[item.slice(0, eqIdx)] = item.slice(eqIdx + 1);
    }
  }
  return env;
}

// ──────────────────────────────────────────────────────────────────────────────
// Remote secrets operations
// ──────────────────────────────────────────────────────────────────────────────

/** HTTP implementation of the remote secrets API, used by `knowhow secrets push`. */
export function createRemoteSecretsApi(): import("../services/secrets/remote").RemoteSecretsApi {
  let clientPromise: Promise<KnowhowSimpleClient> | undefined;
  const headers = async () => ((await (clientPromise ??= getRemoteClient())) as any).headers;
  const base = `${KNOWHOW_API_URL}/api/secrets`;
  return {
    async list(scope) {
      const response = await http.get(`${base}/${scope}`, { headers: await headers() });
      const list = (response as any).data || response;
      return Array.isArray(list) ? list : [];
    },
    async create(scope, name, value) {
      const response = await http.post(`${base}/${scope}`, { name, value }, { headers: await headers() });
      return (response as any).data || response || {};
    },
    async update(scope, id, value) {
      await http.put(`${base}/${scope}/${encodeURIComponent(id)}`, { value }, { headers: await headers() });
    },
  };
}

async function listRemoteSecrets() {
  const client = await getRemoteClient();

  try {
    const response = await http.get(
      `${KNOWHOW_API_URL}/api/secrets/org`,
      { headers: (client as any).headers }
    );
    const secrets: any[] = (response as any).data || response;
    const list = Array.isArray(secrets) ? secrets : [];

    if (list.length === 0) {
      console.log("No org secrets found.");
      return;
    }

    console.log(`\n${"─".repeat(60)}`);
    console.log("  Remote Org Secrets");
    console.log(`${"─".repeat(60)}`);
    for (const s of list) {
      console.log(`\n  • ${s.name}`);
      console.log(`    id         : ${s.id}`);
      console.log(`    created    : ${s.createdAt}`);
      console.log(`    secret path: secret.${s.name}`);
    }
    console.log(`${"─".repeat(60)}\n`);
  } catch (err: any) {
    const msg = err?.response?.data?.message || err.message;
    console.error(`✗ Failed to list remote secrets: ${msg}`);
    process.exit(1);
  }
}

async function createRemoteSecret(name: string, value: string) {
  const client = await getRemoteClient();

  try {
    const response = await http.post(
      `${KNOWHOW_API_URL}/api/secrets/org`,
      { name, value },
      { headers: (client as any).headers }
    );
    const secret = (response as any).data || response;
    console.log(`✓ Created org secret '${name}' (id: ${secret.id})`);
    console.log(`  Secret path: secret.${name}`);
    console.log(`  Use in secretMapping: { "MY_ENV_VAR": "secret.${name}" }`);
    console.log(`  Use in authConfig usernameSecretKey: "${name}"`);
  } catch (err: any) {
    const msg = err?.response?.data?.message || err.message;
    console.error(`✗ Failed to create remote secret: ${msg}`);
    process.exit(1);
  }
}

async function deleteRemoteSecret(nameOrId: string) {
  const client = await getRemoteClient();

  // First list to resolve name → id
  let secrets: any[] = [];
  try {
    const response = await http.get(
      `${KNOWHOW_API_URL}/api/secrets/org`,
      { headers: (client as any).headers }
    );
    secrets = (response as any).data || response;
    if (!Array.isArray(secrets)) secrets = [];
  } catch (err: any) {
    console.error(`✗ Failed to fetch remote secrets: ${err.message}`);
    process.exit(1);
  }

  const secret = secrets.find((s) => s.id === nameOrId || s.name === nameOrId);
  if (!secret) {
    console.error(`✗ Remote secret '${nameOrId}' not found.`);
    process.exit(1);
  }

  try {
    await http.delete(
      `${KNOWHOW_API_URL}/api/secrets/org/${secret.id}`,
      { headers: (client as any).headers }
    );
    console.log(`✓ Deleted org secret '${secret.name}' (id: ${secret.id})`);
  } catch (err: any) {
    const msg = err?.response?.data?.message || err.message;
    console.error(`✗ Failed to delete remote secret: ${msg}`);
    process.exit(1);
  }
}
