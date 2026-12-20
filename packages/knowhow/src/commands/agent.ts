import { Command } from "commander";
import { readPromptFile } from "../ai";
import { BehaviorsService } from "../services/BehaviorsService";
import { AgentModule } from "../chat/modules/AgentModule";
import { AskModule } from "../chat/modules/AskModule";
import { SearchModule } from "../chat/modules/SearchModule";
import { SessionsModule } from "../chat/modules/SessionsModule";
import { SetupModule } from "../chat/modules/SetupModule";
import { PlainRenderer } from "../chat/renderer/PlainRenderer";
import { loadRenderer } from "../chat/renderer/loadRenderer";
import { isReasoningEffort, REASONING_EFFORTS } from "../clients/types";
import { getConfig } from "../config";
import {
  RUNTIME_IDS,
  isExternalRuntime,
  markPrelinkedTaskFailed,
  validateRuntimeRequest,
  type CliRuntime,
} from "../agents/external/runtimeDispatch";

async function setupRenderer(chatService: any, rendererSpecifier: string): Promise<void> {
  const resolved =
    rendererSpecifier === "basic" && !process.stdout.isTTY ? "plain" : rendererSpecifier;
  try {
    const renderer = await loadRenderer(resolved);
    chatService.setContext({ renderer });
  } catch (err: any) {
    console.warn(`⚠ Could not load renderer "${resolved}": ${err.message}`);
    console.warn("  Falling back to basic renderer.");
    try {
      const fallback = !process.stdout.isTTY ? new PlainRenderer() : await loadRenderer("basic");
      chatService.setContext({ renderer: fallback });
    } catch (_) {}
  }
}

async function runOnRemoteWorker(options: any): Promise<void> {
  const ignored = [
    ["behaviorId", "--behavior-id"],
    ["behaviorFile", "--behavior-file"],
    ["syncFs", "--sync-fs"],
    ["messageId", "--message-id"],
    ["reasoningEffort", "--reasoning-effort"],
  ].filter(([k]) => options[k] !== undefined && options[k] !== false);
  if (ignored.length) {
    console.warn(
      `⚠ Ignored with --worker: ${ignored.map(([, f]) => f).join(", ")}`
    );
  }

  let input: string | undefined = options.input;
  if (!input && !options.promptFile) {
    input = await readStdin();
  }
  input = readPromptFile(options.promptFile, input);
  if (!input) {
    console.error(
      "Error: No input provided. Use --input flag, pipe input via stdin, or provide --prompt-file."
    );
    process.exit(1);
  }

  const { startRemoteAgentTask, waitForRemoteTask } = await import(
    "../services/RemoteWorkers"
  );
  let config: any = {};
  try {
    config = await getConfig();
  } catch (_) {}
  const maxTime = parseInt(options.maxTimeLimit, 10);
  const maxSpend = parseFloat(options.maxSpendLimit);
  const runtime = options.runtime as CliRuntime | undefined;
  const r = await startRemoteAgentTask({
    worker: options.worker,
    prompt: input,
    // An external runtime is the agent: never inject the default (Patcher).
    agentName: isExternalRuntime(runtime)
      ? undefined
      : options.agentName ?? config.chat?.defaultAgent ?? "Patcher",
    provider: options.provider,
    model: options.model,
    ...(runtime ? { runtime } : {}),
    maxTimeLimit: isNaN(maxTime) ? undefined : maxTime,
    maxSpendLimit: isNaN(maxSpend) ? undefined : maxSpend,
  });
  console.log(
    `🛰️  Started remote task ${r.taskId} on ${r.workerName} (${r.workerId.slice(0, 8)})`
  );

  if (options.detach) {
    console.log(`Follow with: knowhow agents attach ${r.taskId}`);
    return;
  }

  if (options.wait) {
    const w = await waitForRemoteTask(r.taskId, {
      timeoutMs: isNaN(maxTime) ? undefined : maxTime * 60_000,
    });
    if (w.finalAnswer) console.log(w.finalAnswer);
    if (w.status !== "completed") {
      console.error(
        `Remote task ended with status ${w.status}${w.error ? ": " + w.error : ""}${w.timedOut ? " (timed out)" : ""}`
      );
      process.exit(1);
    }
    return;
  }

  const { setupServices } = await import("./services");
  await setupServices();
  const { startChat } = await import("../chat");
  await startChat(`/attach ${r.taskId}`);
}

async function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");

    if (process.stdin.isTTY) {
      resolve("");
      return;
    }

    process.stdin.on("readable", () => {
      const chunk = process.stdin.read();
      if (chunk !== null) data += chunk;
    });

    process.stdin.on("end", () => resolve(data.trim()));
  });
}

export function addAgentCommand(program: Command, getChatService: () => any): void {
  program
    .command("agent")
    .description("Spin up agents directly from CLI")
    .option(
      "--provider <provider>",
      "AI provider (openai, anthropic, google, xai)"
    )
    .option("--model <model>", "Specific model for the provider")
    .option("--agent-name <name>", "Which agent to use (default: Patcher)")
    .option(
      "--runtime <runtime>",
      `Explicit runtime: ${RUNTIME_IDS.join(" | ")}. An external runtime is the agent (no --agent-name/--provider/--max-spend-limit); fails closed if unavailable`
    )
    .option(
      "--reasoning-effort <effort>",
      `Reasoning effort: ${REASONING_EFFORTS.join(", ")}. Individual models support different subsets.`
    )
    .option(
      "--max-time-limit <minutes>",
      "Time limit for agent execution (minutes)",
      "30"
    )
    .option(
      "--max-spend-limit <dollars>",
      "Cost limit for agent execution (dollars)",
      "10"
    )
    .option("--message-id <messageId>", "Knowhow message ID for task tracking")
    .option("--sync-fs", "Enable filesystem-based synchronization")
    .option(
      "--sync-remote",
      "Push this agent's work to a remote Knowhow task identified by --task-id (creates one if --message-id is given)"
    )
    .option(
      "--no-sync-remote",
      "Never sync to the backend (overrides inheriting remote sync from a synced parent when config syncRemote is on)"
    )
    .option(
      "--behavior-id <id>",
      "Force a specific behavior by its ID (skips trigger matching)"
    )
    .option(
      "--behavior-file <path>",
      "Force a specific behavior by its file path (skips trigger matching)"
    )
    .option(
      "--task-id <taskId>",
      "Pre-generated task ID (used with --sync-fs for predictable agent directory path)"
    )
    .option(
      "--parent-task-id <taskId>",
      "The taskId of the parent agent that spawned this task (for reporting back)"
    )
    .option(
      "--plugins <plugins>",
      "Comma-separated list of context plugins to run on the initial prompt (subagents with --parent-task-id default to none)"
    )
    .option("--no-plugins", "Disable all context plugins on the initial prompt")
    .option("--prompt-file <path>", "Custom prompt template file with {text}")
    .option("--input <text>", "Task input (fallback to stdin if not provided)")
    .option(
      "--renderer <name>",
      "Renderer to use: basic, compact, fancy, or a path/package (default: from config or basic)"
    )
    .option(
      "--worker <id|name>",
      "Run the agent on a remote connected worker instead of locally (see: knowhow workers list)"
    )
    .option(
      "--detach",
      "With --worker: print the remote task id and exit (do not attach)"
    )
    .option(
      "--wait",
      "With --worker: block until the remote task finishes, print the final answer, exit non-zero on failure (no interactive attach)"
    )
    .action(async (options, cmd) => {
      try {
        // Validate first (fail closed before any service/worker work). The
        // commander default for --max-spend-limit is not an explicit request.
        const spendExplicit =
          cmd?.getOptionValueSource?.("maxSpendLimit") !== "default";
        const runtime = validateRuntimeRequest({
          runtime: options.runtime,
          agentName: options.agentName,
          provider: options.provider,
          model: options.model,
          maxSpendLimit: spendExplicit
            ? parseFloat(options.maxSpendLimit)
            : undefined,
        });
        if (runtime) options.runtime = runtime;
        if (isExternalRuntime(runtime) && !spendExplicit) {
          delete options.maxSpendLimit;
        }
        if (options.worker) {
          await runOnRemoteWorker(options);
          return;
        }
        if (
          options.reasoningEffort !== undefined &&
          !isReasoningEffort(options.reasoningEffort)
        ) {
          throw new Error(
            `Invalid reasoning effort "${options.reasoningEffort}". Expected one of: ${REASONING_EFFORTS.join(", ")}.`
          );
        }
        const { setupServices } = await import("./services");
        await setupServices();
        const chatService = getChatService();

        // Set up renderer: CLI flag > config.chat.renderer > "basic"
        let config: any = {};
        try { config = await getConfig(); } catch (_) {}
        const rendererSpecifier = options.renderer ?? config.chat?.renderer ?? "basic";
        await setupRenderer(chatService, rendererSpecifier);

        const agentModule = new AgentModule();

        let input = options.input;

        if (!input && !options.promptFile) {
          input = await readStdin();
        }

        input = readPromptFile(options.promptFile, input);

        if (!input) {
          console.error(
            "Error: No input provided. Use --input flag, pipe input via stdin, or provide --prompt-file."
          );
          process.exit(1);
        }

        // If this agent was spawned by a parent agent, inject a note into its
        // prompt so it knows it has a parent it can communicate with — regardless
        // of how it was launched. This is idempotent: startAgentTask no longer
        // adds the parent line itself, so this is the single source of truth.
        if (options.parentTaskId) {
          input =
            input +
            `\n\n---\n` +
            `PARENT AGENT: You were spawned by a parent agent (task "${options.parentTaskId}"). ` +
            `Use the \`replyToParent\` tool to report progress, ask questions, or send your final result back to it. ` +
            `The parent may also send you follow-up messages via your input.txt.\n` +
            `---\n`;
        }

        await agentModule.initialize(chatService);

        // Match a behavior from local disk (.knowhow/behaviors/)
        let behaviorSystemPrompt: string | undefined;
        let behaviorModel: string | undefined;
        const behaviorsSvc = new BehaviorsService();

        let matchedBehavior = null;

        if (options.behaviorFile) {
          // Load behavior directly from a file path
          matchedBehavior = behaviorsSvc.loadBehaviorFromFile(options.behaviorFile);
          if (matchedBehavior) {
            console.log(`🎯 Using behavior from file: ${options.behaviorFile}`);
          } else {
            console.error(`❌ Could not load behavior from file: ${options.behaviorFile}`);
            process.exit(1);
          }
        } else if (options.behaviorId) {
          // Load behavior by ID (searches local disk behaviors)
          matchedBehavior = behaviorsSvc.findBehaviorById(options.behaviorId);
          if (matchedBehavior) {
            console.log(`🎯 Using behavior by ID: ${options.behaviorId} (${matchedBehavior.name})`);
          } else {
            console.error(`❌ No behavior found with ID: ${options.behaviorId}`);
            process.exit(1);
          }
        }

        if (matchedBehavior) {
          console.log(`🎯 Matched behavior: ${matchedBehavior.name}`);
          if (matchedBehavior.instructions) {
            behaviorSystemPrompt = matchedBehavior.instructions;
          }
          if (matchedBehavior.model) {
            behaviorModel = matchedBehavior.model;
          }
        }

        // Resolve context plugins:
        // - --no-plugins -> []
        // - --plugins a,b -> ["a", "b"]
        // - spawned subagent (--parent-task-id) -> [] (opt-in only)
        // - top-level agent -> undefined (uses default enabled plugins from config)
        let resolvedPlugins: string[] | undefined;
        if (options.plugins === false) {
          resolvedPlugins = [];
        } else if (typeof options.plugins === "string") {
          resolvedPlugins = options.plugins
            .split(",")
            .map((p: string) => p.trim())
            .filter(Boolean);
        } else if (options.parentTaskId) {
          resolvedPlugins = [];
        }

        const { taskCompleted } = await agentModule.setupAgent({
          ...options,
          // An external runtime is the agent: never inject the default (Patcher).
          agentName: isExternalRuntime(runtime)
            ? undefined
            : options.agentName ?? config.chat?.defaultAgent ?? "Patcher",
          ...(runtime ? { runtime, requestedRuntime: runtime } : {}),
          input,
          plugins: resolvedPlugins,
          maxTimeLimit: parseInt(options.maxTimeLimit, 10),
          maxSpendLimit: isExternalRuntime(runtime)
            ? undefined
            : parseFloat(options.maxSpendLimit),
          ...(options.reasoningEffort
            ? { reasoningEffort: options.reasoningEffort }
            : {}),
          ...(behaviorSystemPrompt ? { systemPrompt: behaviorSystemPrompt } : {}),
          ...(behaviorModel ? { model: behaviorModel } : {}),
          run: true,
        });
        await taskCompleted;
      } catch (error) {
        // Early failures (validation, setup) of a pre-linked task: do not leave
        // the backend row "running". Already-marked errors are skipped.
        await markPrelinkedTaskFailed(
          {
            remoteTaskId: options.remoteTaskId,
            taskId: options.taskId,
            syncRemote: options.syncRemote,
          },
          error
        );
        console.error("Error running agent:", error);
        process.exit(1);
      }
    });
}

export function addAskCommand(program: Command, getChatService: () => any, getConfig: () => any): void {
  program
    .command("ask")
    .description("Direct AI questioning without agent overhead")
    .option("--provider <provider>", "AI provider to use")
    .option("--model <model>", "Specific model")
    .option("--input <text>", "Question (fallback to stdin if not provided)")
    .option("--prompt-file <path>", "Custom prompt template file")
    .action(async (options) => {
      try {
        const { setupServices } = await import("./services");
        await setupServices();
        const chatService = getChatService();
        const config = getConfig();
        let input = options.input;

        if (!input && !options.promptFile) {
          input = await readStdin();
        }

        input = readPromptFile(options.promptFile, input);

        if (!input) {
          console.error(
            "Error: No question provided. Use --input flag, pipe input via stdin, or provide --prompt-file."
          );
          process.exit(1);
        }

        const askModule = new AskModule();
        await askModule.initialize(chatService);
        await askModule.processAIQuery(input, {
          plugins: config?.plugins?.enabled ?? [],
          currentModel: options.model,
          currentProvider: options.provider,
          chatHistory: [],
        });
      } catch (error) {
        console.error("Error asking AI:", error);
        process.exit(1);
      }
    });
}

export function addSetupCommand(program: Command, getChatService: () => any): void {
  program
    .command("setup")
    .description("Ask the agent to configure knowhow")
    .action(async () => {
      try {
        const { setupServices } = await import("./services");
        await setupServices();
        const chatService = getChatService();
        const agentModule = new AgentModule();
        await agentModule.initialize(chatService);
        const setupModule = new SetupModule(agentModule);
        await setupModule.initialize(chatService);
        await setupModule.handleSetupCommand([]);
      } catch (error) {
        console.error("Error running agent:", error);
        process.exit(1);
      }
    });
}

export function addSearchCommand(program: Command): void {
  program
    .command("search")
    .description("Search embeddings directly from CLI")
    .option(
      "--input <text>",
      "Search query (fallback to stdin if not provided)"
    )
    .option(
      "-e, --embedding <path>",
      "Specific embedding path (default: all)",
      "all"
    )
    .action(async (options) => {
      try {
        const { setupServices } = await import("./services");
        await setupServices();
        let input = options.input;
        if (!input) {
          input = await readStdin();
          if (!input) {
            console.error(
              "Error: No search query provided. Use --input flag or pipe input via stdin."
            );
            process.exit(1);
          }
        }

        await new SearchModule().searchEmbeddingsCLI(input, options.embedding);
      } catch (error) {
        console.error("Error searching embeddings:", error);
        process.exit(1);
      }
    });
}

export function addSessionsCommand(program: Command, getChatService: () => any): void {
  program
    .command("sessions")
    .description("Manage agent sessions from CLI")
    .option(
      "--all",
      "Show all historical sessions (default: current process only)"
    )
    .option("--csv", "Output sessions as CSV")
    .action(async (options) => {
      try {
        const chatService = getChatService();
        const agentModule = new AgentModule();
        await agentModule.initialize(chatService);
        const sessionsModule = new SessionsModule(agentModule);
        await sessionsModule.initialize(chatService);
        await sessionsModule.logSessionTable(
          options.all || false,
          options.csv || false,
          true
        );
      } catch (error) {
        console.error("Error listing sessions:", error);
        process.exit(1);
      }
    });
}
