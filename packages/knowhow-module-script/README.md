# @tyvm/knowhow-module-script

Provides the `knowhow script` CLI command and the `executeScript` tool for running sandboxed JavaScript scripts with access to knowhow tools.

## Usage

```bash
knowhow script --input-file ./my-script.js
knowhow script --input-file ./my-script.js --allow-network
knowhow script --input-file ./my-script.js --artifact-dir .knowhow/artifacts/my-script
```

Scripts run in an isolated-vm sandbox with access to `callTool`, `llm`, decision primitives, `sleep`, `createArtifact`, and `console`.

### Durable local artifacts

`createArtifact()` always adds the artifact to the in-memory execution result,
which preserves existing tool/API/web behavior. The local CLI persists those
artifacts only when `--artifact-dir` is supplied. It creates a unique timestamped
subdirectory, sanitizes every filename, resolves duplicate sanitized names,
writes `manifest.json`, and prints each absolute output path and byte size.

For example:

```bash
knowhow script \
  --input-file .knowhow/scripts/report.script.js \
  --artifact-dir .knowhow/artifacts/report
```

The layout is:

```text
.knowhow/artifacts/report/<UTC-timestamp>/
├── <artifact files>
└── manifest.json
```

Omitting `--artifact-dir` does not write local files; merely returning artifact
names from a script does not make their contents durable after process exit.

---

## Installation

This module depends on [`isolated-vm`](https://www.npmjs.com/package/isolated-vm), a **native (node-gyp) addon**. `isolated-vm` ships prebuilt binaries for common platforms/ABIs, and its `install` script (`node-gyp-build || node-gyp rebuild`) is what selects the correct prebuilt binary (or compiles from source if no prebuild matches your platform).


```bash
npm install --allow-scripts
```

The equivalent Knowhow module-management commands are:
> **⚠️ npm 11 and some org/CI policies block package install scripts by default.** If the `install` script doesn't run, `isolated-vm` can be left in a broken/mismatched state that later **aborts the whole process** at require-time (e.g. `Assertion 'key <= detail::IsolateSpecificSize' failed`). Because of this, you should install this module with install scripts **allowed**.

Install (or update) with the `--allow-scripts` flag so the native build/prebuild-selection step runs:

```bash
# Set up the default built-in modules (script + terminal)
knowhow modules setup --allow-scripts

# Or install this module specifically
knowhow modules install @tyvm/knowhow-module-script --allow-scripts

# Global install (into ~/.knowhow/node_modules)
knowhow modules setup --global --allow-scripts

# When updating modules later
knowhow modules update --allow-scripts
```

`--allow-scripts` passes `--foreground-scripts --ignore-scripts=false` to npm under the hood, forcing `isolated-vm`'s install lifecycle to run even under npm 11 / restrictive script policies.

### Supported platforms / ABIs

`isolated-vm` ships prebuilds for **Node 22 (abi127)** and **Node 24 (abi137)** on `linux-x64`/`linux-arm64` (glibc + musl), `darwin-arm64`, and `win32-x64`. On those platforms no compiler is needed — the matching prebuild is used. On any other platform/ABI (e.g. **Node 20 / abi115**, **Intel macOS / darwin-x64**) there is no prebuild, so a from-source build runs and you'll need a C++ toolchain (`make`, `g++`/clang, `python3`). Node **22+** is recommended.

### Graceful degradation

Loading this module no longer requires `isolated-vm` to be importable — the native module is loaded **lazily**, only when you actually run a script (`knowhow script` or the `executeScript` tool). This means a broken/missing `isolated-vm` install won't crash `knowhow` at startup; you'll only see the error when you try to run a script. If that happens, reinstall with `--allow-scripts` as shown above.

### Fixing a broken install on a running host

If you hit the `IsolateSpecificSize` (or `Cannot find module 'isolated-vm'`) crash, clear the stale copy and reinstall with scripts allowed:

```bash
rm -rf ~/.knowhow/node_modules ~/.knowhow/package-lock.json
knowhow modules setup --global --allow-scripts

# Or, on the affected host, approve/rebuild directly:
npm rebuild --prefix ~/.knowhow isolated-vm --foreground-scripts
```

---

## ⚠️ Important: Dynamic Module Loading & Local Development

### The Two-Copy Problem

When running `knowhow script`, there are **two separate copies of `@tyvm/knowhow`** in play:

1. **The `knowhow` CLI binary** (`~/.nvm/.../bin/knowhow`) → symlinked to `~/dev/knowhow/packages/knowhow` (the local dev version)
2. **The dynamic import inside `knowhow-module-script`** → resolves `@tyvm/knowhow` relative to the module's location

The `knowhow script` command action does:
```js
const { LazyToolsService, services } = await import("@tyvm/knowhow/ts_build/src/services");
```

This `import()` resolves `@tyvm/knowhow` from `knowhow-module-script`'s location in `node_modules`. If you're running `knowhow script` from a project like `knowhow-web`, it resolves to:
```
<project>/node_modules/@tyvm/knowhow   ← STALE PUBLISHED VERSION
```
...NOT your local dev symlink.

### Symptoms

- Changes to `~/dev/knowhow/packages/knowhow/src/services/Mcp.ts` (or any service) don't take effect in `knowhow script`
- Console.log debug statements you add to the local `ts_build` don't appear
- Bugs you've fixed locally still reproduce

### How to Diagnose Which `@tyvm/knowhow` is Being Used

Run this snippet to find the actual path:

```bash
node --no-node-snapshot -e "
const Module = require('module');
const orig = Module._resolveFilename.bind(Module);
Module._resolveFilename = function(req, parent, isMain, opts) {
  const resolved = orig(req, parent, isMain, opts);
  if (req === '@tyvm/knowhow/ts_build/src/services' || req.startsWith('@tyvm/knowhow/ts_build/src/services/')) {
    console.log('RESOLVED:', req, '->', resolved);
  }
  return resolved;
};
// Load the script module to trigger its dynamic imports
require('<project>/node_modules/@tyvm/knowhow-module-script/ts_build/index.js');
" 2>/dev/null
```

Or more simply, add a unique marker to the compiled `ts_build/src/services/Mcp.js` in your local dev copy and check if it appears in output.

### The Fix: Symlink the Local Dev Copy

If `knowhow-web` (or any project) has a stale `node_modules/@tyvm/knowhow`, replace it with a symlink to your local dev version:

```bash
# In the project that's running knowhow script (e.g. knowhow-web)
rm -rf node_modules/@tyvm/knowhow
ln -s ~/dev/knowhow/packages/knowhow node_modules/@tyvm/knowhow
```

Now any changes you build locally (`npm run build` in `~/dev/knowhow/packages/knowhow`) are immediately picked up.

### Alternative: Copy Built Files

If you can't symlink (e.g. CI), copy the built files after each change:

```bash
cp ~/dev/knowhow/packages/knowhow/ts_build/src/services/Mcp.js \
   <project>/node_modules/@tyvm/knowhow/ts_build/src/services/Mcp.js
```

---

## Runs are stateful: watch, pause, message, resume

Every run (`knowhow script --input-file ...` and the `startScript*` tools) is a
`StatefulProcess` persisted to `.knowhow/processes/scripts/<runId>/`:

| File | Written by | Holds |
|---|---|---|
| `state.json` | the run | status, events, result, `scriptState`, resume count |
| `control.json` | anyone | `{ "desired": "paused" \| "running" \| "cancelled" }` |
| `input.txt` | anyone (append) | messages for `waitForMessage` / `onMessage` |
| `script.js` | the run | the source, used to resume |

```bash
knowhow scripts                       # active + last hour (-a for all)
knowhow scripts show <id|#>           # status, scriptState, result, recent events
knowhow scripts events <id> -f        # follow events until it ends
knowhow scripts workflow <id> -w      # live /workflow graph
knowhow scripts pause <id>            # stops at the next safe point
knowhow scripts resume <id>           # unpause, or restart a dead run (see below)
knowhow scripts cancel <id>
knowhow scripts send <id> go '{"n":1}'
knowhow processes                     # everything: exec'd commands, agents, scripts
```

Safe points (where a pause takes effect, and a cancel throws) are every tool /
`llm` / `agent` call, `setState()` and `checkpoint()`.

### Writing a resumable script

Resuming does not replay anything: it starts the **same script fresh**, with the
same `scriptArgs`, and the last value saved with `setState()` in the read-only
`scriptState` global. A script is resumable when it reads its progress back from
`scriptState`:

```ts
const { done = [] } = scriptState;        // {} on a fresh run
const finished = [...done];
for (const item of scriptArgs.items) {
  if (finished.includes(item)) continue;  // skip work saved by an earlier attempt
  await processItem(item);
  finished.push(item);
  await setState({ done: finished });     // shallow merge; resolves once on disk
}
({ finished, resumed: runInfo.resumed })  // runInfo: { runId, resumed, resumeCount }
```

`knowhow scripts resume <id>` (or the `resumeScript` tool) restarts a failed,
cancelled or **orphaned** run (its owner process exited, e.g. Ctrl-C or a crash)
under the same runId. Completed runs need `--force`.

## Script API

Scripts have access to these globals:

```js
// Call any registered knowhow tool
const result = await callTool('toolName', { param: 'value' });

// Call an LLM
const response = await llm([{ role: 'user', content: 'Hello' }]);

// Ask one or more typed decision questions (defaults to jev/jev-latest)
const decisions = await decide(
  { message: 'Help! My payouts have failed for 3 days.' },
  {
    urgent: { type: 'noul', instructions: 'Is this urgent?' },
    department: {
      type: 'choice',
      instructions: 'Which team should handle this?',
      criteria: { billing: 'Payments', technical: 'Bugs' }
    },
    frustration: {
      type: 'score',
      instructions: 'How frustrated is the customer?',
      criteria: ['Calm', 'Frustrated', 'Very angry']
    }
  }
);

// Convenience forms return the single typed answer directly
const urgency = await noul('Fix this now!', 'Is this urgent?');
const team = await choice('My card was charged twice', 'Which team?', {
  billing: 'Payment issues',
  technical: 'Product bugs'
});
const sentiment = await score('This keeps breaking!', 'Rate frustration', [
  'Calm', 'Frustrated', 'Very angry'
]);

// Sleep (max 2000ms)
await sleep(500);

// Create an artifact (saved to script result)
await createArtifact('output.json', JSON.stringify(data), 'json');

// Get current quota usage
const usage = getQuotaUsage();

// Console (output captured in result.consoleOutput)
console.log('Hello');
console.error('Error');
```

## Remote workers & cloud sandboxes

Scripts can drive other machines (connected `knowhow worker`s and cloud sandboxes) through
typed convenience helpers built on `callTool`. Errors (`{ error }` tool results) are thrown.

```js
const snaps = await workers.snapshots('Knowhow-web');            // newest first, isDefault = resume target
const fork = await workers.fork(snaps[0].id, { name: 'demo' });  // COST: new sandbox from a snapshot, waits for its worker
try {
  const r = await workers.exec(fork.workerId, 'pwd && wc -l README.md'); // { worker, stdout, stderr?, exitCode? }
  const { taskId, finalAnswer } = await remoteAgent({           // full agent ON the worker
    worker: fork.workerId,
    prompt: 'Summarize README.md in 5 bullets',
  });
  const reply = await agent('coder', `Given this summary: ${finalAnswer} ...`); // LOCAL agent
} finally {
  await workers.destroy(fork.sandboxId);                         // always clean up
}
```

### Resized fork + checkout of the current work

Fork a **disk checkpoint** with more resources (4 GB RAM / 2 vCPU), check out the current
task's work-in-progress (or a branch) inside it, run an agent there and always destroy the fork:

```js
const snaps = await workers.snapshots('Knowhow-web');
const diskSnap = snaps.find((s) => s.name?.includes('checkpoint')) ?? snaps[0];

// Resizing (cpuCount / memoryMb / diskGb) only works for disk checkpoints, NOT memory snapshots.
const fork = await workers.fork(diskSnap.id, { name: 'big-build', memoryMb: 4096, cpuCount: 2 });
try {
  // Check out this task's WIP. pushSnapshot uploads a fresh workspace snapshot of the local cwd first.
  const co = await workers.checkout(fork, { taskId: 'current', pushSnapshot: true, installDeps: true });
  //   -> { checkoutId, sandboxId, repoDir, cwd, commitSha, branch, verified }
  // or a plain branch/commit of the local repo (repository resolved from the local git cwd):
  //   await workers.checkout(fork, { branch: 'main' });   // { commitSha: '<full sha>' } also works

  const { finalAnswer, status } = await remoteAgent({
    worker: fork.workerId,
    cwd: co.cwd,                       // the agent is told to work in the checkout
    prompt: 'Run the test suite and fix failures',
  });
  emit('done', { status, finalAnswer, branch: co.branch });
} finally {
  await workers.destroy(fork.sandboxId);
}

// One-call variant: fork/startCloud accept `checkout` and return { ...worker, checkout }
// const fork = await workers.fork(diskSnap.id, { memoryMb: 4096, checkout: { taskId: 'current' } });
// fork.checkout.cwd
```

`startAgentTask` has no working-directory parameter, so `remoteAgent({ cwd })` prepends an
instruction to the prompt ("work in `<cwd>`"). A worker ref of `host:folder` only matches the
folder the worker was registered with, not a checkout directory.

Return shapes (also in the script type definitions): `fork` -> `{ sandboxId, cloudWorkerId?,
workerId?, name, cpuCount?, memoryMb?, diskGb?, checkout? }`; `startCloud` -> `{ cloudWorkerId,
workerId?, name, sandboxId?, checkout? }`; `stopCloud` -> `{ stopped, cloudWorker }`; `destroy` ->
`{ destroyed, sandboxId }`; `remoteAgent` -> `{ taskId, status: 'started'|'completed'|'failed',
success?, finalAnswer?, workerName?, error? }` (a failed agent resolves with `status: 'failed'`
rather than throwing; tool `{ error }` results from the other helpers throw).

| helper | wraps tool | notes |
|---|---|---|
| `workers.list(opts?)` | `listWorkers` | connected workers (`WorkerSummary[]`) |
| `workers.exec(worker, cmd, timeoutMs?)` | `workerExec` | short commands (~25s) |
| `workers.snapshots(cloudWorker)` | `listCloudWorkerSnapshots` | read-only |
| `workers.startCloud(cloudWorker, { snapshotId?, fresh?, waitForConnect?, checkout? })` | `startCloudWorker` | **costs money** |
| `workers.fork(snapshotId, { name?, cpuCount?, memoryMb?, diskGb?, waitForConnect?, checkout? })` | `forkCloudWorker` | **costs money**; resize only for disk checkpoints |
| `workers.checkout(target, { taskId \| repositoryId \| commitSha \| branch, newBranch?, installDeps?, registerTask?, pushSnapshot?, workspaceSnapshotId? })` | `checkoutCloudWorker` | target = fork/startCloud result, `{ sandboxId }`, `{ cloudWorker }` or a cloud worker id/name |
| `workers.stopCloud(cloudWorker, { snapshot? })` | `stopCloudWorker` | |
| `workers.destroy(sandboxId)` | `destroyForkedSandbox` | |
| `remoteAgent({ worker, prompt, cwd?, agentName?, model?, ... })` | `startAgentTask {worker, waitForCompletion}` | resolves `{ taskId, status, finalAnswer }` |

The same tools are also callable via `callTool('forkCloudWorker', {...})` or as top-level
functions (`forkCloudWorker({...})`). No allowlist change is required (the default policy only
denies `executeScript`).
See `scripts/demos/remote-worker-demo.script.js` in knowhow-web for a full example.

## Return Value

The last expression in the script is returned as `result.result`. Avoid using bare `return` statements or object literals as the last expression (use a variable instead):

```js
// ✅ Good - use a variable for the final value
const result = { success: true, data };
result

// ❌ Bad - bare return or object literal causes parse errors
return { success: true };  // SyntaxError: Unexpected token 'return'
{ success: true }          // Treated as block, not object
```

## Policy & Quotas

By default scripts:
- Cannot call `executeScript` (nested scripts). Every other tool, including `execCommand`,
  `writeFileChunk` and `patchFile`, is callable. Restrict a run with an explicit
  `policy.denylistedTools` / `policy.allowlistedTools`.
- Every registered tool (even prompt-hidden ones) is a top-level function AND `tools["name"]`;
  use `tools[...]` for names that aren't JS identifiers (MCP `server.tool`) or that collide with
  a reserved global/builtin. The `tool_globals_registered` trace event lists skipped names.
- A failing tool throws instead of returning `null`.
- Have no wall-clock deadline
- Have no tool-call, token, or cost limit
- No network access (use `--allow-network` to enable)

Resource limits are opt-in. Only pass `maxExecutionTimeMs` when a known
completion deadline exists, and only pass `maxToolCalls`, `maxTokens`, or
`maxCostUsd` when the run is intentionally bounded. This avoids guessing limits
for multi-agent workflows and training runs whose required usage is unknown.

