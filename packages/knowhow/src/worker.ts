import { buildKnowhowMounts, isForbiddenVolume, normalizeWorkerSecrets } from "./workers/sandboxContainer";
import os from "os";
import path from "path";
import { WebSocket } from "ws";
import { TunnelHandler } from "@tyvm/knowhow-tunnel";
import { includedTools } from "./agents/tools/list";
import { loadJwt } from "./login";
import { workerIdentityTokenSource } from "./workers/identityToken";
import { services } from "./services";
import {
  resolveWorkerToolNames,
  shellNotice,
} from "./workers/toolAccess";
export {
  WORKER_RAW_SHELL_TOOLS,
  withoutRawShellTools,
  resolveWorkerToolNames,
  shellNotice,
} from "./workers/toolAccess";
import { PasskeySetupService } from "./workers/auth/PasskeySetup";
import { WorkerPasskeyAuthService } from "./workers/auth/WorkerPasskeyAuth";
import { authenticateWithKey, hasKeyPair } from "./auth/keyAuth";
import { getOrgIdForApi } from "./auth/environmentAuth";
import {
  makeUnlockTool,
  makeLockTool,
  makeReloadConfigTool,
} from "./workers/tools";
import { McpServerService } from "./services/Mcp";
import * as allTools from "./agents/tools";
import workerTools from "./workers/tools";
import { typedTools, typedToolDefinitions, TYPED_TOOL_NAMES } from "./workers/typed";
import { ensureWorkerConsent } from "./workers/consent";
import { legacyAllowedToolsWarning, sandboxMountsWarning, warnOnce } from "./workers/warnings";
import { CallGuard } from "./workers/callGuard";
import { loadWorkerToolPolicy, WORKER_CAPABILITIES } from "./workers/toolPolicy";
import { evaluatePolicy } from "./services/toolPolicy";
import { wait } from "./utils";
import { getConfig, updateConfig } from "./config";
import { KNOWHOW_API_URL } from "./services/KnowhowClient";
import { registerWorkerPath } from "./workerRegistry";
import {
  extractTunnelDomain,
  resolveTunnelConfig,
  connectTunnelWebSocket,
} from "./tunnel";

const API_URL = KNOWHOW_API_URL;

export const WORKER_MEDIA_TOOLS = [
  "createAudioGeneration",
  "createImageGeneration",
  "createImageEdit",
  "createVideoGeneration",
  "getVideoStatus",
  "downloadVideo",
  "listVoicesForProvider",
  "listModelsByModality",
];

/** Append the media tools to an allowedTools list that already allows createAiCompletion. */
export function withMediaTools(allowed: string[], available: string[]) {
  if (!allowed.includes("createAiCompletion")) return allowed;
  const missing = WORKER_MEDIA_TOOLS.filter(
    (t) => !allowed.includes(t) && available.includes(t)
  );
  return missing.length ? [...allowed, ...missing] : allowed;
}

/**
 * Append the typed kh_* tools to an allowedTools list that predates them (they are the safe, no-shell way
 * for the website to use a worker). Only added when the list already allows other tools; an empty list stays empty.
 */
export function withTypedTools(allowed: string[], available: string[]) {
  if (allowed.length === 0) return allowed;
  const missing = TYPED_TOOL_NAMES.filter(
    (t) => !allowed.includes(t) && available.includes(t)
  );
  return missing.length ? [...allowed, ...missing] : allowed;
}

/** Informed consent gate: exits the process (fail closed) when the user has not accepted remote control. */
async function requireConsent(options?: { fullAccess?: boolean; acceptRemoteControl?: boolean }) {
  const result = await ensureWorkerConsent({
    fullAccess: options?.fullAccess,
    acceptFlag: options?.acceptRemoteControl,
  });
  if (!result.accepted) {
    console.error(`❌ ${result.message ?? "Remote-control consent not given."}`);
    process.exit(1);
  }
  return result;
}

/**
 * Run the worker in a Docker sandbox
 */
async function runWorkerInSandbox(
  options: { share?: boolean; unshare?: boolean; sandbox?: boolean; fullAccess?: boolean; acceptRemoteControl?: boolean },
  config: any
) {
  const { Docker } = services();

  console.log("🐳 Starting knowhow worker in Docker sandbox mode...\n");

  // Check if Docker is available
  const dockerAvailable = await Docker.checkDockerAvailable();

  if (!dockerAvailable) {
    console.error("❌ Docker is not installed or not running.");
    console.error("\nTo use --sandbox mode, you need to:");
    console.error("  1. Install Docker: https://docs.docker.com/get-docker/");
    console.error("  2. Start the Docker daemon");
    console.error("  3. Run this command again with --sandbox\n");
    process.exit(1);
  }

  console.log("✓ Docker is available");

  // Always rebuild the image to ensure it's up to date with any Dockerfile changes
  console.log("🔄 Building Docker image (ensuring latest version)...");
  try {
    await Docker.buildWorkerImage();
  } catch (error) {
    console.error("❌ Failed to build Docker image:", error.message);
    console.error("\nPlease check the .knowhow/Dockerfile.worker for errors");
    console.error("  You can edit this file to customize the worker image\n");
    process.exit(1);
  }

  // Get JWT token
  const jwt = await loadJwt();

  // Run the container
  let containerId: string;

  console.log("🚀 Starting Docker container...");
  try {
    containerId = await Docker.runWorkerContainer({
      workspaceDir: process.cwd(),
      jwt,
      apiUrl: API_URL,
      config,
      share: options?.share,
      unshare: options?.unshare,
      fullAccess: options?.fullAccess,
      // consent was given on the host (see worker()); the container itself is non-interactive
      acceptRemoteControl: true,
    });
  } catch (error) {
    console.error("❌ Failed to start Docker container:", error.message);
    process.exit(1);
  }

  // Follow logs and handle cleanup
  try {
    await Docker.followContainerLogs(containerId);
  } finally {
    await Docker.stopContainer(containerId);
  }
}

export async function worker(options?: {
  register?: boolean;
  identity?: boolean;
  share?: boolean;
  unshare?: boolean;
  sandbox?: boolean;
  noSandbox?: boolean;
  passkey?: boolean;
  passkeyReset?: boolean;
  allowedTools?: string[];
  /** Expose every tool, including raw shell tools (execCommand, scripts). Default: shell tools are withheld. */
  fullAccess?: boolean;
  /** Accept the remote-control warning non-interactively (also KNOWHOW_ACCEPT_REMOTE_CONTROL=1). */
  acceptRemoteControl?: boolean;
}) {
  const config = await getConfig();
  const identityMode = options?.identity || process.env.KNOWHOW_OWNER_IDENTITY === "1";
  if (identityMode && (options?.passkey || options?.register || options?.sandbox)) {
    throw new Error("Worker identity mode requires a direct, non-registration worker");
  }

  // Handle --passkey-reset: remove passkey from config
  if (options?.passkeyReset) {
    const passkeySetup = new PasskeySetupService();
    await passkeySetup.reset();
    return;
  }

  // Handle --passkey: run browser-based passkey registration flow
  if (options?.passkey) {
    let jwt: string;
    try {
      jwt = await loadJwt();
    } catch {
      console.error("❌ You must be logged in to set up a passkey.");
      console.error("   Run 'knowhow login' first.");
      process.exit(1);
    }
    const passkeySetup = new PasskeySetupService();
    await passkeySetup.setup(jwt);
    return;
  }

  // Check if we're already running inside a Docker container
  const isInsideDocker = process.env.KNOWHOW_DOCKER === "true";

  if (isInsideDocker) {
    console.log(
      "🐳 Already running inside Docker container, skipping sandbox mode"
    );
    // Force sandbox mode off when inside Docker to prevent nested containers
    if (options) {
      options.sandbox = false;
      options.noSandbox = true;
    }
  }

  // Determine sandbox mode with priority: command line flags > config > default (false)
  let shouldUseSandbox = false;
  let sandboxSource = "";

  if (options?.sandbox) {
    shouldUseSandbox = true;
    sandboxSource = "command line (--sandbox)";

    // Save sandbox preference to config
    const updatedConfig = {
      ...config,
      worker: {
        ...config.worker,
        sandbox: true,
      },
    };
    await updateConfig(updatedConfig);
    console.log("💾 Sandbox mode preference saved to config");
  } else if (options?.noSandbox) {
    shouldUseSandbox = false;
    sandboxSource = "command line (--no-sandbox)";

    // Save no-sandbox preference to config
    const updatedConfig = {
      ...config,
      worker: {
        ...config.worker,
        sandbox: false,
      },
    };
    await updateConfig(updatedConfig);
    console.log("💾 No-sandbox mode preference saved to config");
  } else {
    // Use config preference or default to false
    shouldUseSandbox = config.worker?.sandbox ?? false;
    sandboxSource =
      config.worker?.sandbox !== undefined
        ? `config (${shouldUseSandbox ? "sandbox" : "no-sandbox"})`
        : "default (no-sandbox)";
  }

  if (shouldUseSandbox) {
    if (identityMode) throw new Error("Worker identity mode requires --no-sandbox");
    console.log(`🐳 Using sandbox mode (${sandboxSource})`);
    // --sandbox keeps automatic consent (the container is the isolation), but host mounts are listed every time.
    const home = os.homedir();
    const knowhowDir = path.join(home, ".knowhow");
    // Only a read-only allow-list of ~/.knowhow goes in (never keys/keystores/secrets/run/chats/...); see workers/sandboxContainer.ts
    const defaultMounts = [
      `${process.cwd()}:/workspace`,
      ...buildKnowhowMounts(knowhowDir),
    ];
    const userMounts = (config.worker?.volumes ?? []).filter(
      (v) => !isForbiddenVolume(v, knowhowDir, home)
    );
    const mountWarning = sandboxMountsWarning([...defaultMounts, ...userMounts]);
    const secretEnvNames = normalizeWorkerSecrets(config.worker?.secrets).map((s) => s.env);
    if (secretEnvNames.length) {
      console.warn(`🔐 Secrets passed into the sandbox as env vars (from your vault): ${secretEnvNames.join(", ")}`);
    }
    if (mountWarning) console.warn(mountWarning);
    await requireConsent({ ...options, acceptRemoteControl: true });
    return runWorkerInSandbox(options, config);
  }

  const { Tools, Mcp } = services();
  // Combine agent tools and worker-specific tools
  const combinedTools = { ...allTools, ...workerTools.tools };
  Tools.defineTools(includedTools, combinedTools);
  Tools.defineTools(workerTools.definitions, workerTools.tools);
  // Typed kh_* tools (no shell, root-confined): part of the default list, no --full-access needed.
  Tools.defineTools(typedToolDefinitions, typedTools);

  await Mcp.addTools(Tools);

  // Optional worker tool policy (worker.toolPolicy / worker.toolPolicyFile):
  // an argument-aware allowlist enforced on every call this worker serves.
  const workerPolicy = loadWorkerToolPolicy(config.worker);
  if (workerPolicy) {
    const exempt = new Set(["unlock", "lock"]);
    Tools.registerPolicy(
      (name, args) =>
        exempt.has(name) ? true : evaluatePolicy(workerPolicy, name, args),
      { id: "worker-tool-policy" }
    );
    console.log(
      `🛡️  Worker tool policy loaded (${workerPolicy.rules.length} rule(s)); other tool calls are denied`
    );
  }

  const mcpServer = new McpServerService(Tools);
  const clientName = "knowhow-worker";
  const clientVersion: string = require("../package.json").version;

  // ---------------------------------------------------------------------------
  // Passkey auth gating
  // ---------------------------------------------------------------------------
  let authService: WorkerPasskeyAuthService | null = null;
  const passkeyConfig = config.worker?.auth?.passkey;

  if (passkeyConfig?.publicKey && passkeyConfig?.credentialId) {
    authService = new WorkerPasskeyAuthService(
      {
        publicKey: passkeyConfig.publicKey,
        credentialId: passkeyConfig.credentialId,
        algorithm: -7, // ES256
      },
      config.worker?.auth?.sessionDurationHours ?? 3
    );
    console.log("🔒 Passkey auth enabled — worker starts locked");
  }

  if (!shouldUseSandbox) {
    console.log(`🖥️  Using host mode (${sandboxSource})`);
  }

  // If a tool list override was passed (e.g. from tunnel mode), skip the
  // first-run config write and use it directly.
  if (!options?.allowedTools && (!config.worker || !config.worker.allowedTools)) {
    console.log(
      "Worker tools configured! Update knowhow.json to adjust which tools are allowed by the worker."
    );
    console.log(
      "Tunnel is disabled by default. Set worker.tunnel.enabled = true in knowhow.json to enable it."
    );
    config.worker = {
      ...config.worker,
      // Never persist the raw shell tools into the config by default: --full-access is a per-run flag.
      allowedTools: resolveWorkerToolNames(undefined, Tools.getToolNames(), false),
      tunnel: {
        enabled: false,
        ...config.worker?.tunnel,
      },
    };
    await updateConfig(config);
    return;
  }

  // Handle registration flag
  if (options?.register) {
    // startAllWorkers launches registered paths with --accept-remote-control, so the user accepts HERE.
    await requireConsent(options);
    await registerWorkerPath(process.cwd());
    return;
  }

  // Informed consent before this machine becomes remotely controllable.
  await requireConsent(options);

  // Old allowedTools configs that still name the raw shell tools: warn once, never migrate.
  warnOnce(
    "legacy-allowed-tools-shell",
    legacyAllowedToolsWarning(options?.allowedTools ?? config.worker?.allowedTools, options?.fullAccess)
  );

  // Workers whose allowedTools predate the media tools (0.0.171) would silently refuse backend calls for
  // worker-served image / audio / video models: add the new tools whenever completions are allowed.
  const resolvedToolNames = withTypedTools(
    withMediaTools(
      resolveWorkerToolNames(
        options?.allowedTools ?? config.worker!.allowedTools,
        Tools.getToolNames(),
        options?.fullAccess
      ),
      Tools.getToolNames()
    ),
    Tools.getToolNames()
  );
  let toolsToUse = Tools.getToolsByNames(resolvedToolNames);

  const notice = shellNotice(resolvedToolNames, options?.fullAccess);
  if (notice) console.log(notice);

  // If passkey auth is enabled, wrap all tool functions to check locked state
  // and register the unlock/lock auth tools
  if (authService) {
    const _authService = authService;

    // Wrap every configured tool to gate on locked state
    for (const tool of toolsToUse) {
      const toolName = tool.function.name;
      const originalFn = Tools.getFunction(toolName);
      Tools.addFunctions({
        [toolName]: async (...args: any[]) => {
          if (_authService.isLocked()) {
            return {
              error: "WORKER_LOCKED",
              message:
                "Worker is locked. Call the `unlock` tool with your passkey assertion to unlock it first.",
            };
          }
          return originalFn(...args);
        },
      });
    }

    // Build and register the auth tools
    const { unlock, unlockDefinition } = makeUnlockTool(_authService);
    const { lock, lockDefinition } = makeLockTool(_authService);

    Tools.addFunctions({ unlock, lock });
    toolsToUse = [unlockDefinition, lockDefinition, ...toolsToUse];

    console.log("🔑 Auth tools registered: unlock, lock");
  }

  // Register the reloadConfig tool so agents can hot-reload MCPs/config
  // without restarting the worker process.
  // Uses a closure over `toolsToUse` so the tool can update it in-place.
  const { reloadConfig, reloadConfigDefinition } = makeReloadConfigTool(
    Mcp,
    Tools,
    mcpServer,
    (newTools) => {
      toolsToUse = newTools;
    },
    options?.fullAccess
  );
  Tools.addFunctions({ reloadConfig });
  toolsToUse = [...toolsToUse, reloadConfigDefinition];

  console.log("🔄 reloadConfig tool registered");

  mcpServer.createServer(clientName, clientVersion).withTools(toolsToUse);

  // Evaluated per call against the CURRENT toolsToUse (reloadConfig / passkey wrapping reassign it).
  const callGuard = new CallGuard({
    allowedTools: () => toolsToUse.map((t) => t.function.name),
    audit: (line) => console.log(`🔎 ${line}`),
  });

  let connected = false;
  let tunnelHandler: TunnelHandler | null = null;
  let tunnelWs: WebSocket | null = null;
  let unauthorizedJwt: string | null = null;
  let refreshAttemptedJwt: string | null = null;

  // ---------------------------------------------------------------------------
  // Liveness watchdog state
  // ---------------------------------------------------------------------------
  // After a full snapshot (mem + disk) the VM is paused and later resumed,
  // potentially on a different host. The guest kernel resumes believing its
  // TCP socket to the backend is still ESTABLISHED, but the server tore that
  // connection down long ago. This produces a "zombie" half-open socket:
  //   - ws.on("close") never fires (guest never saw a FIN/RST)
  //   - ws.ping() does NOT throw (kernel still thinks the socket is open)
  // so `connected` would stay true forever and we'd never reconnect.
  //
  // The fix is an active heartbeat with a pong DEADLINE: we send a ping every
  // loop tick and require a pong before the next tick. If the pong never
  // arrives, we treat the socket as dead, terminate() it (frees the zombie
  // immediately and fires "close"), and let the reconnect loop take over.
  const PONG_TIMEOUT_MS = 15000;
  let awaitingPong = false;
  let lastPongAt = Date.now();
  let tunnelAwaitingPong = false;
  let tunnelLastPongAt = Date.now();
  // Check if tunnel is enabled.
  // When allowedTools is passed as an override (e.g. from `knowhow tunnel`),
  // the tunnel is always forced on — that's the whole point of tunnel mode.
  const tunnelEnabled = options?.allowedTools
    ? true
    : (config.worker?.tunnel?.enabled ?? false);

  const { tunnelLocalHost, portMapping } = resolveTunnelConfig(config, isInsideDocker);

  if (tunnelEnabled) {
    const tunnelPorts = config.worker?.tunnel?.allowedPorts || [];
    if (tunnelPorts.length === 0) {
      console.warn(
        "⚠️  Tunnel enabled but no allowedPorts configured. Add tunnel.allowedPorts to knowhow.json"
      );
    } else {
      const descriptions = tunnelPorts.map((entry) => typeof entry === "number"
        ? String(entry)
        : `${entry.port} (${entry.transport || "http"}${entry.application ? `/${entry.application}` : ""})`
      );
      console.log(`🌐 Tunnel enabled for ports: ${descriptions.join(", ")}`);
    }
  } else {
    console.log(
      "🚫 Tunnel disabled (enable in knowhow.json: worker.tunnel.enabled = true)"
    );
  }

  const mintToken = identityMode ? workerIdentityTokenSource(config, API_URL) : undefined;

  async function connectWebSocket(jwt: string) {
    console.log(`Connecting to ${API_URL}`);

    // Reset the MCP server to avoid "Already connected to a transport" error on reconnects
    await mcpServer.reset();
    // Re-register tools after reset (registeredTools set was cleared)
    mcpServer.withTools(toolsToUse);

    const dir = process.cwd();
    const homedir = os.homedir();

    // Use environment variables if available (set by Docker), otherwise compute defaults
    const hostname = process.env.WORKER_HOSTNAME || os.hostname();
    const root =
      process.env.WORKER_ROOT ||
      (dir === homedir ? "~" : dir.replace(homedir, "~"));

    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
      // Platform suffix lets `knowhow workers list` / the web UI know the
      // worker's OS without probing: "knowhow/1.2.3/HOST (win32; x64)".
      "User-Agent": `${clientName}/${clientVersion}/${hostname} (${process.platform}; ${process.arch})`,
      Root: root,
      // Lets the backend know this worker enforces per-call tool policies
      // (executeScript / agentCall `policy`); older workers never get one.
      "X-Knowhow-Capabilities": WORKER_CAPABILITIES.join(","),
    };

    // Add shared header based on flags
    if (options?.share) {
      headers.Shared = "true";
      console.log("🔓 Worker shared with organization");
    } else if (options?.unshare) {
      headers.Shared = "false";
      console.log("🔒 Worker is now private (unshared)");
    } else {
      console.log("🔒 Worker is private (only you can use it)");
    }

    const { domain: tunnelDomain, useHttps: tunnelUseHttps } =
      extractTunnelDomain(API_URL);

    const ws = new WebSocket(`${API_URL}/ws/worker`, {
      headers,
    });

    // Listen for workerRegistered message from the backend before MCP transport takes over.
    // The MCP transport will swallow non-JSONRPC messages silently, but we attach a raw
    // listener here first to capture the workerId sent back by the backend after upsert.
    const workerRegisteredHandler = async (data: any) => {
      try {
        const parsed = JSON.parse(
          typeof data === "string" ? data : data.toString()
        );
        if (parsed?.type === "workerRegistered" && parsed?.workerId) {
          const currentConfig = await getConfig();
          const currentWorkerId = currentConfig.worker?.workerId;
          if (currentWorkerId !== parsed.workerId) {
            await updateConfig({
              ...currentConfig,
              worker: {
                ...currentConfig.worker,
                workerId: parsed.workerId,
              },
            });
            console.log(`✅ Worker ID recorded: ${parsed.workerId}`);
          }
        }

        // Hot-reload: re-read config, reconnect MCPs, and rebuild the tool list
        // without restarting the worker process.
        if (parsed?.type === "reloadConfig") {
          console.log(
            "🔄 Received reloadConfig — reloading MCPs, modules and tools..."
          );
          try {
            // Re-read fresh config from disk
            const freshConfig = await getConfig();

            // Close all existing MCP connections
            await Mcp.closeAll();

            // Reconnect from fresh config and re-register tools
            await Mcp.connectToConfigured(Tools);

            // Rebuild the allowed tools list from fresh config
            const allowedToolNames = withTypedTools(
              withMediaTools(
                resolveWorkerToolNames(
                  freshConfig.worker?.allowedTools,
                  Tools.getToolNames(),
                  options?.fullAccess
                ),
                Tools.getToolNames()
              ),
              Tools.getToolNames()
            );
            toolsToUse = Tools.getToolsByNames(allowedToolNames);

            // Update the MCP server with new tool list
            mcpServer.withTools(toolsToUse);

            console.log(
              `✅ Config reloaded: ${toolsToUse.length} tools active`
            );
          } catch (err) {
            console.error("❌ Failed to reload config:", err);
          }
        }
      } catch {
        // Not our message — ignore parse errors
      }
    };
    ws.on("message", workerRegisteredHandler);

    // Create separate WebSocket connection for tunnel if enabled
    let tunnelConnection: WebSocket | null = null;
    if (tunnelEnabled) {
      tunnelConnection = connectTunnelWebSocket({
        tunnelDomain,
        tunnelUseHttps,
        tunnelLocalHost,
        portMapping,
        config,
        headers,
        authService,
        onOpen: (handler) => {
          tunnelHandler = handler;
          // Reset tunnel heartbeat state for the fresh connection
          tunnelAwaitingPong = false;
          tunnelLastPongAt = Date.now();
        },
        onPong: () => {
          tunnelAwaitingPong = false;
          tunnelLastPongAt = Date.now();
        },
        onClose: (code, _reason) => {
          if (code === 1008) {
            unauthorizedJwt = jwt;
            // The worker and tunnel sockets share a JWT and must be renewed as
            // one connection cycle. Ensure a later worker "open" event cannot
            // leave us connected with a permanently closed tunnel.
            if (ws.readyState !== WebSocket.CLOSED) {
              ws.terminate();
            }
            console.error(
              "❌ Tunnel received Unauthorized (1008). The JWT may be expired."
            );
            console.error("   Attempting to refresh the JWT with the CLI identity...");
          } else {
            console.log(
              "Tunnel connection will reconnect on next connection cycle..."
            );
          }
          if (tunnelHandler) {
            tunnelHandler.cleanup();
            tunnelHandler = null;
          }
          tunnelWs = null;
          // The tunnel websocket is separate but we should reconnect both
          connected = false;
        },
        onError: (_error) => {
          connected = false;
        },
      });

      tunnelWs = tunnelConnection;
    }

    ws.on("open", () => {
      console.log("Worker WebSocket connected");
      connected = true;
      // Reset heartbeat state for the fresh connection
      awaitingPong = false;
      lastPongAt = Date.now();
    });

    // Pong watchdog: the server responds to our ws.ping() with a pong frame.
    // Receiving it proves the socket is genuinely alive (not a snapshot zombie).
    ws.on("pong", () => {
      awaitingPong = false;
      lastPongAt = Date.now();
    });

    ws.on("close", async (code, reason) => {
      console.log(
        `WebSocket closed. Code: ${code}, Reason: ${reason.toString()}`
      );

      // Cleanup tunnel handler
      if (tunnelHandler) {
        tunnelHandler = null;
      }

      connected = false;

      // If we got an Unauthorized (1008) close, record the JWT that failed
      // so we don't keep hammering the server with the same expired token
      if (code === 1008) {
        unauthorizedJwt = jwt;
        if (tunnelConnection?.readyState !== WebSocket.CLOSED) {
          tunnelConnection?.terminate();
        }
        console.error(
          "❌ Worker received Unauthorized (1008). The JWT may be expired."
        );
        console.error(
          "   Attempting to refresh the JWT with the CLI identity..."
        );
      } else {
        console.log("Attempting to reconnect...");
      }
    });

    ws.on("error", (error) => {
      console.error("WebSocket error:", error);
    });

    // Message-chain hardening: call-time allowlist, replay (duplicate id) rejection, audit log (arg keys only).
    callGuard.reset();
    mcpServer.runWsServer(ws, async (message) => {
      const verdict = callGuard.inspect(message);
      if (verdict.ok) return false;
      console.warn(`🛑 Rejected MCP message: ${verdict.message}`);
      try {
        ws.send(JSON.stringify(CallGuard.errorResponse(verdict)));
      } catch {
        /* socket closing */
      }
      return true;
    });

    return { ws, mcpServer, tunnelWs };
  }

  // Keep the active connection reference OUTSIDE the loop so it persists across
  // heartbeat ticks. (Previously this was declared inside the loop and reset to
  // null every iteration, so the heartbeat only ever ran on the tick right after
  // a (re)connect — meaning a live connection was never actively pinged.)
  let connection: {
    ws: WebSocket;
    mcpServer: McpServerService;
    tunnelWs: WebSocket | null;
  } | null = null;

  while (true) {
    if (!connected) {
      // A registered CLI identity can renew an expired JWT without requiring an
      // interactive login. Attempt this once per rejected token; if it fails,
      // continue watching the JWT file so `knowhow login` in another shell works.
      if (!mintToken && unauthorizedJwt !== null) {
        let currentJwt = await loadJwt().catch(() => null);
        if (currentJwt === unauthorizedJwt) {
          let attemptedRefreshNow = false;
          if (refreshAttemptedJwt !== currentJwt) {
            refreshAttemptedJwt = currentJwt;
            attemptedRefreshNow = true;
            const freshConfig = await getConfig();
            const identityPath = freshConfig.cliIdentityPath;
            // orgId lives on the remote (config.remotes[*].orgId) after
            // `knowhow login`; the legacy top-level config.orgId is deleted, so
            // resolve it the same way login does. Likewise fall back to the
            // default identity when the configured one is missing.
            const orgId = getOrgIdForApi(freshConfig, API_URL);
            if (orgId && (hasKeyPair(identityPath) || hasKeyPair())) {
              try {
                const refreshed = await authenticateWithKey(
                  orgId,
                  API_URL,
                  identityPath
                );
                if (refreshed) {
                  currentJwt = await loadJwt();
                  console.log("✅ JWT refreshed automatically; reconnecting...");
                } else {
                  console.error(
                    "❌ CLI identity was rejected and could not refresh the JWT."
                  );
                }
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : String(error);
                console.error(`❌ Automatic JWT refresh failed: ${message}`);
              }
            } else {
              console.error(
                orgId
                  ? "❌ No CLI identity key pair found for automatic JWT refresh."
                  : "❌ No organization is configured for this API; cannot refresh the JWT automatically."
              );
            }
          }

          if (currentJwt === unauthorizedJwt) {
            if (attemptedRefreshNow) {
              console.error(
                "   Run 'knowhow login' in another shell; reconnection will resume when the JWT changes."
              );
            }
            await wait(5000);
            continue;
          }
        }
        // JWT changed - clear the unauthorized state and reconnect
        console.log("🔄 JWT has changed, attempting to reconnect...");
        unauthorizedJwt = null;
        refreshAttemptedJwt = null;
      }

      console.log("Attempting to connect...");
      let token: string;
      if (mintToken) {
        // Never enter the login refresh path: it persists tokens in the vault.
        try {
          token = await mintToken();
        } catch {
          console.error("Worker identity exchange failed; check API, organization and registered key. Retrying in 30s.");
          await wait(30000);
          continue;
        }
        if (token === unauthorizedJwt) {
          await wait(5000);
          continue;
        }
        unauthorizedJwt = null;
      } else {
        token = await loadJwt();
      }
      connection = await connectWebSocket(token);
    }

    if (connection && connected) {
      // -----------------------------------------------------------------------
      // Worker socket liveness: active ping + pong DEADLINE.
      //
      // On the previous tick we sent a ping and set awaitingPong=true. If the
      // "pong" handler fired, it cleared awaitingPong. If it's still set here
      // AND the deadline has elapsed, the socket is a zombie (e.g. after a full
      // snapshot resume where the guest's TCP connection is dead but the kernel
      // still thinks it's open, so ws.ping() won't throw and "close" won't fire).
      // Terminate it to free the socket immediately and drive a reconnect.
      // -----------------------------------------------------------------------
      if (awaitingPong && Date.now() - lastPongAt > PONG_TIMEOUT_MS) {
        console.error(
          `WebSocket pong timeout (${PONG_TIMEOUT_MS}ms) — connection is dead (likely a snapshot-resume zombie). Forcing reconnect...`
        );
        try {
          connection.ws.terminate();
        } catch {
          // ignore
        }
        connected = false;
      } else {
        try {
          awaitingPong = true;
          connection.ws.ping();
        } catch (error) {
          console.error("WebSocket ping failed:", error);
          connected = false;
        }
      }

      // -----------------------------------------------------------------------
      // Tunnel socket liveness: same pong-deadline watchdog on the separate
      // tunnel WebSocket, which has the identical zombie problem after resume.
      // -----------------------------------------------------------------------
      if (connected && tunnelWs && tunnelWs.readyState === WebSocket.OPEN) {
        if (tunnelAwaitingPong && Date.now() - tunnelLastPongAt > PONG_TIMEOUT_MS) {
          console.error(
            `Tunnel WebSocket pong timeout (${PONG_TIMEOUT_MS}ms) — tunnel connection is dead. Forcing reconnect...`
          );
          try {
            tunnelWs.terminate();
          } catch {
            // ignore
          }
          // Dropping the tunnel forces the whole connection cycle to re-establish.
          connected = false;
        } else {
          try {
            tunnelAwaitingPong = true;
            tunnelWs.ping();
          } catch (error) {
            console.error("Tunnel WebSocket ping failed:", error);
            connected = false;
          }
        }
      }
    }
    await wait(5000);
  }
}
