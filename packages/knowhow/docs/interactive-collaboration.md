# Interactive collaboration

Use normal SDK sessions for interactive participants. A transport owns input assembly and output delivery, not a second agent loop. For example, with a configured AgentService and AgentInput values:

```ts
const parent = await agents.startInteractive("Conversation", {
  initialInput: request,
  inputPending: () => source.isInputPending() || routing,
  stayOpen: true,
});
const worker = await agents.startInteractive("Patcher", {
  initialInput: job,
  parentTaskId: parent.taskId,
});
await agentTasks.sendMessage({ taskId: worker.taskId, from: parent.taskId, message: correction });
// Consume parent.events() for individual replies; done is for task termination.
// At shutdown, stop owned tasks and await their done promises.
```

`agentTasks` and `getAgentTaskService()` expose the same SDK registry. `AgentSession.start` registers a live inbox and unregisters on exit. A local delivery uses that inbox **instead of** writing to disk. Across processes use the normal persisted task input channel or backend sync. `remote:<uuid>` selects the backend; bare UUIDs without local records can also resolve remotely. A memory-only ID is not a cross-process address. `getStatus` reads local state, `getStatusAsync` can query remote state, and `subscribe` pushes registry updates (dispose with its returned function). Recent terminal snapshots support late joins, not durable history. Use unique task IDs. Registry and workspace are a single trust domain: isolate unrelated tenants in separate workers/workspaces; IDs are not authorization.

## Agent tools

- `listAgents` discovers local peers and family. Use `sendAgentMessage` for corrections and `replyToParent` for blockers or findings the parent cannot infer from status.
- `observeAgent({taskId})` delivers changed states and a final result asynchronously through the observer's pending queue. Set `includeStatusUpdates: false` for just the result. Use `stopObserving` for early cancellation. The default bounds are 20 updates or 30 minutes. Don't also request a completion message if already observing or if an integration delivers it automatically.
- `waitForAgentCompleted` is a blocking join; handle interruptions before joining again. `waitForAgentMessage` can filter by sender. `waitForInput()` waits for any pending input, without consuming it or requesting further model generations. Supply `timeoutMs` if needed. Task cancellation and runtime limits still apply.

## Transport contract

Enable `waitForInput` in the task's tools for persistent BaseAgent sessions. Send a reply and wait only after other actions have finished. With `stayOpen`, a standalone final answer or text reply also parks. Leave it off for finite jobs. Keep `inputPending()` true from onset through recognition and delivery into `handle.send`, including queued chunks. Clear it on rejection, errors and shutdown. It gates new generations and holds generated actions before dispatch; it cannot undo an already running action. Route emergency stops directly rather than waiting for the model.

With `stayOpen`, direct questions and recognized spoken requests or stalled-work corrections must not be parked on silently. A response with no answer text and only `waitForInput`/empty `finalAnswer` is discarded and re-asked up to twice. If still silent, the runtime reports the failure before waiting. Idle waits and background reports do not require speech. Discards, wait entry and wake reasons are logged with a `[stayOpen]` prefix via the agent log event.

Limits and costs accumulate per task, including follow-ups. Parking clears the speculative cache-expiry check, not work already running. Prefix caching can expire and old images can remain until context compaction; monitor usage and compare equivalent sessions before assuming savings.
