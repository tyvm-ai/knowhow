# External agent runtimes: Claude Code (and the pattern for Codex, etc.)

Branch: `feature/claude-code-runtime`

## Goal
Run a vendor's own agent CLI (Claude Code today, Codex next) under the user's
own login/subscription, while Knowhow provides the harness: one CLI/web UI,
event rendering, threads, sync-fs/sync-remote, cost/usage, and **our MCPs**.

## Pieces
| Piece | File | Role |
|---|---|---|
| Stream parser | `src/agents/external/claudeStream.ts` | Pure: CC `stream-json` line -> normalized `ExternalRuntimeEvent[]` (init, text, tool_call, tool_result, usage, result). Builds user/interrupt input lines. |
| Adapter | `src/agents/external/ClaudeCodeAgent.ts` | Duck-types the agent interface `AgentSession`/`AgentModule` use (`agentEvents`, `eventTypes`, `call`, `addPendingUserMessage`, `interrupt`, `pause/unpause/kill`, `getThreads`, `getTotalCostUsd`, `tools.registerOverride` stub...). Spawns `claude -p --input-format stream-json --output-format stream-json --verbose`, keeps stdin open for multi-turn. |
| Registry | `src/agents/external/index.ts` | `externalRuntimes["claude-code"]`, `createExternalAgent(assistant)` for `agents[].runtime`, `defaultClaudeCodeAgent()` ("ClaudeCode"). |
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

## Adding Codex (sketch)
1. `codexStream.ts`: parse `codex exec --json` JSONL (`thread.started`, `item.started/completed` with `agent_message`, `command_execution`, `mcp_tool_call`, `turn.completed` usage) into the same `ExternalRuntimeEvent`.
2. `CodexAgent.ts`: copy the ClaudeCodeAgent lifecycle; Codex `exec` is one turn per process, so follow-ups use `codex exec resume <thread_id>`.
3. MCP: pass `-c mcp_servers.knowhow.command=knowhow -c 'mcp_servers.knowhow.args=["mcp","serve","--servers","*"]'` (or a temp `CODEX_HOME/config.toml`).
4. Auth: `codex login` (ChatGPT plan); strip `OPENAI_API_KEY` in subscription mode.
5. Register `externalRuntimes.codex` and the `runtime: "codex"` type.

## Known limitations
- Pause only takes effect at turn boundaries (no mid-turn suspend in `claude -p`).
- `McpServerService.toZodSchema` drops enums/descriptions in nested schemas.
- Default `permissionMode: bypassPermissions` (needed for non-interactive use); set `acceptEdits`/`default` per agent if wanted.
- `total_cost_usd` is notional on subscription.
- CC also loads the user's own claude.ai MCPs unless `strictMcpConfig: true`.
