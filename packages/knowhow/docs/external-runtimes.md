# External agent runtimes: Claude Code, ACP (Codex, Gemini, ...) and `knowhow acp`

> **ACP lives in a module.** Everything ACP-specific (the `acp`/`codex`/`gemini`/`claude-code-acp`
> runtimes, `AcpAgent`, the JSON-RPC peer, and the `knowhow acp` server/command) ships in
> [`@tyvm/knowhow-module-acp`](../../knowhow-module-acp/README.md) (`packages/knowhow-module-acp`).
> Core keeps `ExternalCliAgent`, the `claude-code` runtime and a generic runtime registry
> (`registerExternalRuntime`, exported from `@tyvm/knowhow/sdk`).
>
> Enable it:
> ```bash
> knowhow modules install @tyvm/knowhow-module-acp      # add --global for ~/.knowhow
> knowhow modules install @tyvm/knowhow-module-acp@1.2.3   # or pin a version (see docs/modules.md)
> ```
> then add `"@tyvm/knowhow-module-acp"` to `"modules"` in `.knowhow/knowhow.json` (or the global config).
> It is opt-in: `knowhow modules setup` does **not** install it.
> Without the module, `runtime: "codex"` etc. fail with an install hint (the agent is skipped with a
> warning rather than crashing startup) and `knowhow acp` prints the same hint and exits 1.
>
> Paths below that mention `src/acp/*` or `src/agents/external/Acp*` now refer to
> `packages/knowhow-module-acp/src/` (`jsonRpc.ts`, `server.ts`, `command.ts`, `AcpAgent.ts`, `acpMapping.ts`, `runtimes.ts`).

## Goal
Run a vendor's own agent CLI (Claude Code today, Codex next) under the user's
own login/subscription, while Knowhow provides the harness: one CLI/web UI,
event rendering, threads, sync-fs/sync-remote, cost/usage, and **our MCPs**.

## Pieces
| Piece | File | Role |
|---|---|---|
| Stream parser | `src/agents/external/claudeStream.ts` | Pure: CC `stream-json` line -> normalized `ExternalRuntimeEvent[]` (init, text, tool_call, tool_result, usage, result). Builds user/interrupt input lines. |
| Adapter | `src/agents/external/ClaudeCodeAgent.ts` | Duck-types the agent interface `AgentSession`/`AgentModule` use (`agentEvents`, `eventTypes`, `call`, `addPendingUserMessage`, `interrupt`, `pause/unpause/kill`, `getThreads`, `getTotalCostUsd`, `tools.registerOverride` stub...). Spawns `claude -p --input-format stream-json --output-format stream-json --verbose`, keeps stdin open for multi-turn. |
| Registry | `src/agents/external/index.ts` | `registerExternalRuntime(name, factory)` / `unregisterExternalRuntime` / `listExternalRuntimes`; core registers `claude-code`, modules register more (the ACP module adds `acp`, `codex`, `gemini`, `claude-code-acp`). `createExternalAgent(assistant)` for `agents[].runtime`, `defaultClaudeCodeAgent()` ("ClaudeCode"). |
| MCP bridge | `src/commands/mcp.ts` (`knowhow mcp serve`), `src/services/mcpServeSelection.ts`, `McpServerService` | Serves configured MCPs (and optionally Knowhow's own tools) on stdio. Adapter writes a temp `--mcp-config` pointing at it, so CC sees `mcp__knowhow__<server>_<tool>`. Secrets/vault/redaction stay in Knowhow. |

## Event mapping (CC -> Knowhow)
- `system/init` -> log (session id, model, MCP status); store `session_id` for `--resume`.
- `assistant.text` -> `agentSay` + assistant thread message.
- `assistant.tool_use` -> `toolCall` (OpenAI-style `{id,type:"function",function:{name,arguments}}`).
- `user.tool_result` -> `toolUsed` + `role:"tool"` message.
- `usage` -> `tokenUsage`; `result` -> cost, `done(result)`, `call()` resolves.

## Auth
- `auth: "subscription"` (default) strips `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` from the child env so `claude auth login --claudeai` credentials are used.
- `auth: "api-key"` / `"inherit"` keep env.
- Subscription mode is for the user's machine / their own `knowhow worker` only. Hosted sandboxes should use API key or Bedrock/Vertex. Never pool/rotate accounts.

## Layering
```
ExternalCliAgent (src/agents/external/ExternalCliAgent.ts)  shared lifecycle: events, threads,
  |   cost/usage, pending queue, pause/kill/interrupt, call()/done, IAgent duck-typing.
  |   Hooks: startTurn, interruptTurn, stopTransport, isTransportLive, releaseTransport, onNewTask
  +-- ClaudeCodeAgent   transport: `claude -p` stream-json
  +-- AcpAgent          (@tyvm/knowhow-module-acp) transport: Agent Client Protocol (JSON-RPC over stdio) to any ACP agent
```
The module's `src/jsonRpc.ts` is a small hand-rolled ndjson JSON-RPC peer. We don't use the
ESM-only `@agentclientprotocol/sdk`. Its `src/acpMapping.ts` converts
`session/update` into the same `ExternalRuntimeEvent`s that the Claude stream parser produces.

## ACP runtimes (Codex, Gemini, Claude via ACP, anything ACP) — requires `@tyvm/knowhow-module-acp`
| runtime | command | install | env stripped when `auth: "subscription"` |
|---|---|---|---|
| `codex` | `codex-acp` | `npm i -g @agentclientprotocol/codex-acp` (bundles codex), then `codex login` | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_KEY` |
| `gemini` | `gemini --acp` | `npm i -g @google/gemini-cli`, sign in with Google once | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI` |
| `claude-code-acp` | `claude-agent-acp` | `npm i -g @agentclientprotocol/claude-agent-acp` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` |
| `acp` | your `command` + `args` | – | – |

```jsonc
// knowhow.json -> agents[]
{ "name": "Codex", "runtime": "codex", "model": "gpt-5-codex", "instructions": "" },
{ "name": "Gemini", "runtime": "gemini" },
{ "name": "ClaudeACP", "runtime": "claude-code-acp", "model": "haiku" },
{ "name": "MyAcp", "runtime": "acp", "command": "my-agent", "args": ["--acp"],
  "env": { "FOO": "1" }, "permissionMode": "allow", "mode": "auto", "authMethod": "chatgpt" }
```
Behaviour:
- Startup runs `initialize`, then `authenticate` (only when `authMethod` is set), then `session/new`. `session/new` gets the cwd and
  the Knowhow MCP bridge (`knowhow mcp serve --servers "*"`), so the agent sees our MCPs.
- `model` is applied via `session/set_config_option` (category `model`), with `session/set_model` as the fallback.
  `mode` is applied the same way.
- `instructions` are prepended to the first prompt. Each Knowhow turn sends one `session/prompt`, and the
  `stopReason` becomes the run result.
- `permissionMode`: `allow` (default, allow_once), `allow_always`, or `reject`. `fs/read_text_file` and
  `fs/write_text_file` are served locally. We advertise `terminal: false`.
- Between runs the process and its session stay alive (unref'd, with a 30 minute idle timeout). If the process
  is gone and the agent advertises `loadSession`, the session is resumed with `session/load`.
- Tool calls are emitted once their input arrives. Some agents announce a tool with an empty `rawInput`
  and fill it in through `tool_call_update`.
- Debug: `KNOWHOW_ACP_TRACE=1`. Bridge override: `KNOWHOW_MCP_BRIDGE_COMMAND="knowhow"`.

Verified live against `@agentclientprotocol/claude-agent-acp`: tool calls, the MCP bridge, a follow-up
turn on the same session, and cost. Codex and Gemini are covered only by protocol tests against a fake agent.

## Provider vs runtime
- **Runtime** (`agents[].runtime`) decides whose agent loop runs. `knowhow` (default) runs our loop, tools and
  compaction. `claude-code`, `codex`, `gemini` and `acp` run the vendor's loop, and we act as the harness.
- **Provider** (`agents[].provider`) only matters for `runtime: "knowhow"` and decides which model API our loop calls.
- A ChatGPT plan has two paths:
  - `runtime: "codex"`: the Codex loop under `codex login`. This is available now.
  - `runtime: "knowhow"` + `provider: "chatgpt"`: our loop on the plan through `ChatGptPlanClient`
    (`src/clients/chatgptPlan.ts`). **Implemented.**
    - `codex login` does not enable it. Codex keeps its own tokens in `~/.codex/auth.json`, and OpenAI forbids other
      apps from reusing them. Knowhow registers its own "Sign in with ChatGPT" (SIWC) client. It is the same account
      and plan: you approve Knowhow once in the browser, and plan limits are shared with Codex.
    - `knowhow login chatgpt` runs the SIWC OAuth flow: PKCE, a loopback listener at `http://127.0.0.1:1455/auth/callback`
      (`--port <n>`, 0 = random), and RS256 ID-token verification against JWKS.
      - The first sign-in uses `dynamic_agent_client`. Later sign-ins use the issued `oaiapp_…` client id.
      - `--reconsent` shows the consent screen again; `--status` shows who is signed in and whether plan usage is on.
    - `knowhow logout chatgpt` revokes the refresh token and clears the tokens, but keeps the registration.
    - Storage: the access, refresh and id tokens are kept encrypted in the secrets vault group `knowhow`, alongside the knowhow login JWT, as `vault://knowhow/CHATGPT_{ACCESS,REFRESH,ID}_TOKEN_<CLIENTID>` (list them with `knowhow secrets list knowhow`). `~/.knowhow/chatgpt-auth.json` (mode 0600) holds only non-secret metadata: client id, email, scopes, expiry and a `signed_in` flag. The host id is in `~/.knowhow/chatgpt-host.json`. Tokens left in the file by older versions are moved into the vault the next time they are used. `knowhow logout chatgpt` deletes the vault entries.
      - Refresh is serialised with a lock file and happens 5 minutes before expiry. Refresh tokens rotate.
      - Override the directory with `KNOWHOW_CHATGPT_HOME`.
    - Registration: the `chatgpt` provider is registered only when the active profile was granted
      `chatgpt.tokens.use.direct`. Models come from `GET /v1/models` (`.models`, `visibility: "list"`).
    - Requests:
      - `POST https://api.openai.com/v1/responses` with `store:false` and `stream:true` (SSE), sending the full history.
        System messages become `instructions`.
      - Tools are grouped in a `knowhow` namespace, and `function_call` items are sent back with `namespace`.
      - Forbidden fields (`temperature`, `max_output_tokens`, `metadata`, `user`, …) are never sent.
      - Encrypted reasoning items are round-tripped.
      - A 401 refreshes the token once. A 429 is never retried.
      - Cost is reported as $0 (billed to the plan).
    - Not supported on plan usage: embeddings, audio, image generation, hosted tools, and the Files API.
    - Usage: `knowhow login chatgpt`, then `knowhow agent --provider chatgpt --model <slug> --input "..."`.
      Manage limits at https://chatgpt.com/settings/usage.
    - No new dependencies: the implementation uses only Node `crypto`, `http`, `fs` and `fetch`. The official DevKit
      (`@siwc/local`) is under a noncommercial license, so none of its code is used.
- Subscription auth is for the user's own machine or worker. Don't pool or share accounts, and use API keys in hosted sandboxes.

## Known limitations
- Pause only takes effect at turn boundaries (no mid-turn suspend in `claude -p`).
- `McpServerService.toZodSchema` drops enums/descriptions in nested schemas.
- Default `permissionMode: bypassPermissions` (needed for non-interactive use); set `acceptEdits`/`default` per agent if wanted.
- `total_cost_usd` is notional on subscription.
- CC also loads the user's own claude.ai MCPs unless `strictMcpConfig: true`.

## Knowhow as an ACP agent (`knowhow acp`) — requires `@tyvm/knowhow-module-acp`

`knowhow acp` runs Knowhow as an [Agent Client Protocol](https://agentclientprotocol.com) (v1) agent over stdio, so ACP clients such as Zed can drive a Knowhow agent. The server is `packages/knowhow-module-acp/src/server.ts` (`KnowhowAcpServer`) on top of `src/jsonRpc.ts`; the CLI wiring is `src/command.ts`, registered by the module's `register()`. Core still redirects stdout to stderr early for `knowhow acp` (before modules load) so stdout stays pure JSON-RPC.

```json
{
  "agent_servers": {
    "Knowhow": {
      "command": "knowhow",
      "args": ["acp", "--agent", "Patcher"]
    }
  }
}
```

Flags:
- `--agent <name>`: built-in agent (Developer, Patcher, Researcher, Setup) or a config agent from `knowhow.json`. Default is `chat.defaultAgent`, else `Patcher`.
- `--model <model>` / `--provider <provider>`: override the agent's model/provider.
- `KNOWHOW_ACP_TRACE=1` logs every JSON-RPC message to stderr.

Stdout carries only JSON-RPC; all logs go to stderr. The process exits when stdin closes.

Supported methods:
- `initialize` (`loadSession: false`, prompt capabilities `image` and `embeddedContext`, MCP `http`), `authenticate` (no-op, `authMethods: []`).
- `session/new`: creates an agent for the session and connects the `mcpServers` the client passes (stdio, and http with an `Authorization: Bearer` header). Connect failures are logged and do not fail the session.
- `session/prompt`: streams `session/update` (`agent_message_chunk`, `tool_call`, `tool_call_update`, `usage_update`) and returns `end_turn`, `cancelled` or `max_turn_requests`. Follow-up prompts continue the same thread.
- `session/cancel`: interrupts the running agent; the pending prompt resolves `cancelled`.
- Unknown methods return `-32601`.

Limitations:
- No `session/load` or resume (`loadSession: false`).
- One prompt at a time per session; a concurrent prompt is rejected (`-32600`).
- Config agents (`knowhow.json`) are singletons in `AgentService`, so only one active session is supported for them. Built-in agents get a fresh instance per session.
- HTTP MCP headers: only `Authorization: Bearer …` is forwarded (mapped to `authorization_token`); other headers are ignored with a stderr warning. SSE MCP servers are not supported.
- `askHuman` is not routed to `session/request_permission`.
- `usage_update` is best-effort (`used` is the last call's input+output tokens; `size` is 0 if the context limit is unknown). `max_turn_requests` is detected from the "Task terminated due to limits reached" result.
