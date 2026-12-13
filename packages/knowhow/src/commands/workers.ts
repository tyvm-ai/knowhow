import { Command } from "commander";
import { worker } from "../worker";
import { TUNNEL_MINIMAL_TOOLS } from "../tunnel";
import { fileSync } from "../fileSync";
import {
  startAllWorkers,
  listWorkerPaths,
  unregisterWorkerPath,
  clearWorkerRegistry,
} from "../workerRegistry";

export function addWorkerCommand(program: Command): void {
  program
    .command("worker")
    .description(
      "Start worker process and optionally register current directory"
    )
    .option("--identity", "Mint a short-lived token from the registered machine identity on every connection (no vault; also KNOWHOW_OWNER_IDENTITY=1)")
    .option("--register", "Register current directory as a worker path")
    .option(
      "--share",
      "Share this worker with your organization (allows other users to use it)"
    )
    .option("--unshare", "Make this worker private (only you can use it)")
    .option("--sandbox", "Run worker in a Docker container for isolation")
    .option(
      "--no-sandbox",
      "Run worker directly on host (disable sandbox mode)"
    )
    .option("--passkey", "Set up passkey authentication for this worker")
    .option("--passkey-reset", "Remove passkey authentication requirement")
    .option(
      "--full-access",
      "Expose ALL tools, including raw shell tools (execCommand, scripts). Without it the default tool list has no shell access"
    )
    .option(
      "--accept-remote-control",
      "Accept the remote-control warning without prompting (required when stdin is not a terminal; also KNOWHOW_ACCEPT_REMOTE_CONTROL=1)"
    )
    .action(async (options) => {
      const { setupServices } = await import("./services");
      await setupServices();
      await worker(options);
    });
}

export function addWorkersCommand(program: Command): void {
  const workersCmd = program
    .command("workers")
    .description(
      "Manage workers: `workers list|exec|tools` act on connected remote workers; `--list` shows locally registered worker paths; with no args starts all registered workers"
    )
    .option("--list", "List all registered worker paths")
    .option("--unregister <path>", "Unregister a worker path")
    .option("--clear", "Clear all registered worker paths")
    .action(async (options) => {
      try {
        if (options.list) {
          const workers = await listWorkerPaths();
          if (workers.length === 0) {
            console.log("No workers registered.");
            console.log(
              "\nTo register a worker, run 'knowhow worker --register' from the worker directory."
            );
          } else {
            console.log(`Registered workers (${workers.length}):`);
            workers.forEach((workerPath, index) => {
              console.log(`  ${index + 1}. ${workerPath}`);
            });
          }
          return;
        }

        if (options.unregister) {
          await unregisterWorkerPath(options.unregister);
          return;
        }

        if (options.clear) {
          await clearWorkerRegistry();
          return;
        }

        // Default action: start all workers
        const { setupServices } = await import("./services");
        await setupServices();
        await startAllWorkers();
      } catch (error) {
        console.error("Error managing workers:", error);
        process.exit(1);
      }
    });

  addRemoteWorkerSubcommands(workersCmd);
}

function fail(error: any): never {
  console.error("Error: " + (error?.message ?? String(error)));
  process.exit(1);
}

export function addRemoteWorkerSubcommands(workersCmd: Command): void {
  workersCmd
    .command("list")
    .description(
      "List workers connected to your org (remote), with OS, host, status"
    )
    .option("--all", "Include offline workers")
    .option(
      "--include-clients",
      "Include browser/extension/desktop client workers"
    )
    .option(
      "--probe",
      "Probe each online worker for its real OS/arch (runs a tiny command; slower)"
    )
    .option(
      "--clients",
      "List your connected CLIENT workers (mobile app, phone-companion, browser, extension, desktop) via /api/worker-tools"
    )
    .option(
      "--kind <kind>",
      "Only client workers of this clientKind, e.g. mobile, phone-companion (implies --clients)"
    )
    .option(
      "--tools",
      "Include each client worker's tools with their consent tier (implies --clients)"
    )
    .option("--json", "Output JSON")
    .action(async (options) => {
      try {
        if (options.clients || options.kind || options.tools) {
          const { listClientWorkers, formatClientWorkerTable } = await import(
            "../services/ClientWorkerTools"
          );
          const { KnowhowSimpleClient } = await import(
            "../services/KnowhowClient"
          );
          const clientWorkers = await listClientWorkers(
            new KnowhowSimpleClient(),
            {
              includeTools: !!options.tools || !!options.json,
              kind: options.kind,
              all: options.all,
            }
          );
          if (options.json) {
            console.log(JSON.stringify(clientWorkers, null, 2));
          } else if (clientWorkers.length === 0) {
            console.log(
              "No connected client workers. Open the Knowhow app / extension and try again (add --all to include offline ones)."
            );
          } else {
            console.log(formatClientWorkerTable(clientWorkers, !!options.tools));
          }
          return;
        }
        const {
          listRemoteWorkers,
          summarizeWorker,
          probeWorkerOs,
          formatWorkerTable,
        } = await import("../services/RemoteWorkers");
        const { KnowhowSimpleClient } = await import(
          "../services/KnowhowClient"
        );
        const client = new KnowhowSimpleClient();
        const workers = await listRemoteWorkers(client, {
          all: options.all,
          includeClients: options.includeClients,
        });
        const probes: Record<string, any> = {};
        if (options.probe) {
          await Promise.all(
            workers
              .filter((w) => w.connected)
              .map(async (w) => {
                probes[w.id] = await probeWorkerOs(client, w);
              })
          );
        }
        if (options.json) {
          console.log(
            JSON.stringify(
              workers.map((w) => ({
                ...summarizeWorker(w),
                ...(probes[w.id] ? { probe: probes[w.id] } : {}),
              })),
              null,
              2
            )
          );
          return;
        }
        if (workers.length === 0) {
          console.log(
            "No connected workers. Start one with: knowhow worker [--share]  (add --all to see offline workers)"
          );
          const local = await listWorkerPaths().catch(() => []);
          if (local.length) {
            console.log(
              `(${local.length} local worker path(s) registered; see: knowhow workers --list)`
            );
          }
          return;
        }
        console.log(formatWorkerTable(workers, probes));
      } catch (error) {
        fail(error);
      }
    });

  workersCmd
    .command("exec <worker> <command...>")
    .description(
      "Run a shell command on a connected worker (uses the worker's execCommand tool; runs via the worker's default shell: sh or cmd.exe). Use `--` before the command if it has flags."
    )
    .option(
      "--timeout <ms>",
      "Command timeout (default 25000; worker RPC limit ~30s)",
      "25000"
    )
    .option(
      "--background",
      "Start in background on the worker (execCommand continueInBackground) and print the log name"
    )
    .option("--json", "Output JSON {stdout,stderr,exitCode}")
    .action(async (workerRef: string, commandParts: string[], options) => {
      try {
        const { resolveWorker, execOnWorker } = await import(
          "../services/RemoteWorkers"
        );
        const { KnowhowSimpleClient } = await import(
          "../services/KnowhowClient"
        );
        const client = new KnowhowSimpleClient();
        const w = await resolveWorker(workerRef, client);
        const timeoutMs = parseInt(options.timeout, 10) || 25000;
        if (timeoutMs > 25000 && !options.background) {
          console.error(
            "Warning: the worker RPC times out at ~30s; use --background for long commands."
          );
        }
        const extra: any = {};
        if (options.background) {
          extra.continueInBackground = true;
          extra.logFileName = `workers-exec-${Date.now()}`;
        }
        const r = await execOnWorker(
          client,
          w,
          commandParts.join(" "),
          timeoutMs,
          extra
        );
        if (options.json) {
          console.log(
            JSON.stringify(
              { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode },
              null,
              2
            )
          );
        } else {
          if (r.stdout) {
            process.stdout.write(
              r.stdout.endsWith("\n") ? r.stdout : r.stdout + "\n"
            );
          }
          if (r.stderr) process.stderr.write(r.stderr);
        }
        if (typeof r.exitCode === "number" && r.exitCode !== 0) {
          process.exit(r.exitCode);
        }
      } catch (error) {
        fail(error);
      }
    });

  const addCheckoutOptions = (cmd: Command) =>
    cmd
      .option(
        "--checkout-task <id|current>",
        "After the worker connects, check out this task's workspace (incl. WIP); 'current' = most recent local task"
      )
      .option("--push", "With --checkout-task: push a fresh workspace snapshot of the cwd first")
      .option("--commit <sha>", "Check out this full commit sha (repository resolved from the cwd git repo)")
      .option("--branch <name>", "Check out this branch (repository resolved from the cwd git repo)")
      .option("--new-branch <name>", "Local branch name to create in the sandbox")
      .option("--install-deps", "Run a background npm ci after the checkout");

  const checkoutInputFromOptions = (options: any) => {
    if (!options.checkoutTask && !options.commit && !options.branch) return undefined;
    return {
      taskId: options.checkoutTask,
      pushSnapshot: options.push ? true : undefined,
      commitSha: options.commit,
      branch: options.branch,
      newBranch: options.newBranch,
      installDeps: options.installDeps ? true : undefined,
    };
  };

  const toInt = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
    return n;
  };

  addCheckoutOptions(
    workersCmd
      .command("fork <snapshotId>")
      .description(
        "COST: fork a NEW sandbox from a snapshot and wait for its worker. --cpu/--memory-mb/--disk-gb resize it, but resizing only works for disk checkpoints, not memory snapshots. Destroy it when done: knowhow workers destroy <sandboxId>."
      )
      .option("--name <name>", "Name for the new sandbox")
      .option("--cpu <n>", "vCPUs (integer >= 1)")
      .option("--memory-mb <n>", "RAM in MB (integer >= 256)")
      .option("--disk-gb <n>", "Disk size in GB (can only grow)")
      .option("--no-wait", "Do not wait for the worker to connect (incompatible with checkout)")
      .option("--json", "Output JSON")
  ).action(async (snapshotId: string, options) => {
    try {
      const { forkFromSnapshot } = await import("../services/WorkerLauncher");
      const r = await forkFromSnapshot({
        snapshotId,
        name: options.name,
        cpuCount: toInt(options.cpu, "--cpu"),
        memoryMb: toInt(options.memoryMb, "--memory-mb"),
        diskGb: toInt(options.diskGb, "--disk-gb"),
        waitForConnect: options.wait === false ? false : true,
        checkout: checkoutInputFromOptions(options),
        onProgress: (m) => console.error(m),
      });
      if (options.json) {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log(`Forked sandbox ${r.sandboxId} (${r.name}) worker=${r.workerId ?? "-"}`);
      if (r.checkout) {
        console.log(
          `Checked out ${r.checkout.commitSha?.slice(0, 8) ?? "?"} on ${r.checkout.branch ?? "?"} in ${r.checkout.cwd ?? r.checkout.repoDir}`
        );
      }
      console.log(`Destroy when done: knowhow workers destroy ${r.sandboxId}`);
    } catch (error) {
      fail(error);
    }
  });

  addCheckoutOptions(
    workersCmd
      .command("checkout <target>")
      .description(
        "Materialize a task workspace / commit / branch inside a RUNNING sandbox. <target> = sandbox id (--sandbox) or cloud worker id/name."
      )
      .option("--sandbox", "Treat <target> as a sandbox id instead of a cloud worker id/name")
      .option("--timeout <ms>", "Max wait in ms (default 10 minutes)")
      .option("--json", "Output JSON")
  ).action(async (target: string, options) => {
    try {
      const input = checkoutInputFromOptions(options);
      if (!input) {
        throw new Error("Provide --checkout-task <id|current>, --commit <sha> or --branch <name>");
      }
      const { checkoutResolved, sandboxIdForCloudWorker } = await import("../services/WorkerLauncher");
      const sandboxId = options.sandbox ? target : await sandboxIdForCloudWorker(target);
      const r = await checkoutResolved(sandboxId, input, {
        timeoutMs: toInt(options.timeout, "--timeout"),
        onProgress: (m) => console.error(m),
      });
      if (options.json) console.log(JSON.stringify(r, null, 2));
      else {
        console.log(
          `Checked out ${r.commitSha?.slice(0, 8) ?? "?"} on ${r.branch ?? "?"} in ${r.cwd ?? r.repoDir} (verified: ${r.verified ?? "n/a"})`
        );
      }
    } catch (error) {
      fail(error);
    }
  });

  workersCmd
    .command("destroy <sandboxId>")
    .description("Destroy a forked sandbox so it stops costing money")
    .action(async (sandboxId: string) => {
      try {
        const { destroyForkedSandbox } = await import("../services/WorkerLauncher");
        await destroyForkedSandbox(sandboxId);
        console.log(`Destroyed sandbox ${sandboxId}`);
      } catch (error) {
        fail(error);
      }
    });

  workersCmd
    .command("attach [worker]")
    .description(
      "Attach a chat to a remote agent on a worker (the CLI version of dashboard/workers/chat). A stopped cloud worker is started first — choose a snapshot interactively or pass --snapshot/--fresh/--fork."
    )
    .option("--snapshot <id>", "Start a stopped cloud worker from this snapshot")
    .option("--fresh", "Start a stopped cloud worker with a clean cold start")
    .option(
      "--fork <snapshotId>",
      "Fork a NEW sandbox from this snapshot instead of resuming the cloud worker (destroyed when you /worker off)"
    )
    .option("--task <remoteTaskId>", "Re-attach to an existing remote task")
    .option("--prompt <text>", "Start a remote agent with this prompt right away")
    .action(
      async (
        workerRef: string | undefined,
        options: {
          snapshot?: string;
          fresh?: boolean;
          fork?: string;
          task?: string;
          prompt?: string;
        }
      ) => {
        try {
          const { setupServices } = await import("./services");
          await setupServices();
          const { startChat } = await import("../chat");
          const parts: string[] = ["/workers"];
          if (workerRef) parts.push(workerRef);
          if (options.snapshot) parts.push("--snapshot", options.snapshot);
          if (options.fresh) parts.push("--fresh");
          if (options.fork) parts.push("--fork", options.fork);
          if (options.task) parts.push("--task", options.task);
          // --prompt consumes the rest of the line, keep it last
          if (options.prompt) parts.push("--prompt", options.prompt);
          await startChat(parts.join(" "));
        } catch (error) {
          fail(error);
        }
      }
    );

  workersCmd
    .command("tools <worker>")
    .description("List tools exposed by a worker")
    .option("--json", "Output JSON")
    .action(async (workerRef: string, options) => {
      try {
        const { resolveWorker } = await import("../services/RemoteWorkers");
        const { KnowhowSimpleClient } = await import(
          "../services/KnowhowClient"
        );
        const client = new KnowhowSimpleClient();
        const w = await resolveWorker(workerRef, client);
        const res = await client.listWorkerTools(w.id);
        const tools = (Array.isArray(res.data) ? res.data : []).map((t) => ({
          name: t.function.name.replace(/^worker_0_/, ""),
          description: t.function.description || "",
        }));
        if (options.json) {
          console.log(JSON.stringify(tools, null, 2));
          return;
        }
        for (const t of tools) {
          const first = t.description.split("\n")[0];
          console.log(first ? `${t.name}  — ${first}` : t.name);
        }
      } catch (error) {
        fail(error);
      }
    });
}

export function addTunnelCommand(program: Command): void {
  program
    .command("tunnel")
    .description(
      "Start a minimal worker with tunnel enabled: exposes local ports to the cloud. " +
      "Registers essential tools (unlock, lock, listAllowedPorts) so the backend is aware of the worker and ports. " +
      "If passkey auth is configured, the tunnel is locked until unlocked via tool call or WebSocket auth protocol."
    )
    .option(
      "--share",
      "Share this tunnel with your organization (allows other users to use it)"
    )
    .option("--unshare", "Make this tunnel private (only you can use it)")
    .option(
      "-p, --port <ports...>",
      "Allow these local ports on the tunnel (e.g. --port 3000 8080, or 5432:tcp). " +
      "Missing ports are added to worker.tunnel.allowedPorts in knowhow.json before starting."
    )
    .action(async (options) => {
      if (options.port?.length) {
        const { ensureTunnelPorts } = await import("../tunnel");
        const added = await ensureTunnelPorts(options.port);
        console.log(
          added.length
            ? `➕ Added tunnel port(s) ${added.join(", ")} to knowhow.json`
            : `✅ Tunnel port(s) ${options.port.join(", ")} already allowed`
        );
      }
      console.log("🌐 Starting tunnel (minimal worker) mode...");
      console.log(`   Tools: ${TUNNEL_MINIMAL_TOOLS.join(", ")}`);
      await worker({
        share: options.share,
        unshare: options.unshare,
        allowedTools: TUNNEL_MINIMAL_TOOLS,
      });
    });
}

export function addFilesCommand(program: Command): void {
  program
    .command("files")
    .description(
      "Sync files between local filesystem and Knowhow FS (uses the `files` config). " +
        "Pass one or more local or remote paths to only sync those entries, e.g. `knowhow files vision/ --upload`."
    )
    .argument(
      "[paths...]",
      "Only sync `files` entries whose localPath or remotePath matches (default: all)"
    )
    .option("--upload", "Force upload direction for the selected mounts")
    .option("--download", "Force download direction for the selected mounts")
    .option(
      "--only <path>",
      "Only sync the entry with this localPath or remotePath (repeatable)",
      (value: string, previous: string[] = []) => [...previous, value]
    )
    .option("--config <path>", "Path to knowhow.json", "./knowhow.json")
    .option("--dry-run", "Print what would be synced without doing it")
    .action(async (paths: string[], options) => {
      try {
        await fileSync({
          ...options,
          paths: [...(paths ?? []), ...(options.only ?? [])],
        });
      } catch (error) {
        console.error("Error syncing files:", error);
        process.exit(1);
      }
    });
}

export function addCloudWorkerCommand(program: Command): void {
  program
    .command("cloudworker")
    .description("Create or sync a cloud worker with your local knowhow config")
    .option(
      "--init",
      "Initialize config.files entries based on what exists in .knowhow/ (run once before --push)"
    )
    .option(
      "--create",
      "Create a new cloud worker with synced config and files"
    )
    .option(
      "--push <uid>",
      "Push/sync local config and files to an existing cloud worker"
    )
    .option(
      "--pull <id>",
      "Pull the latest workerConfigJson from a cloud worker and update local config"
    )
    .option("--name <name>", "Name for the cloud worker (used with --create)")
    .option("--dry-run", "Print what would be synced without doing it")
    .action(async (options) => {
      try {
        const { cloudWorker, pullCloudWorkerConfig, initCloudWorker } = await import(
          "../cloudWorker"
        );
        if (options.init) {
          await initCloudWorker({ dryRun: options.dryRun });
          return;
        }
        if (options.pull) {
          await pullCloudWorkerConfig({ id: options.pull });
        } else {
          await cloudWorker(options);
        }
      } catch (error) {
        console.error("Error running cloudworker:", error);
        process.exit(1);
      }
    });
}
