# @tyvm/knowhow-module-acp

[Agent Client Protocol](https://agentclientprotocol.com) (ACP, v1) support for Knowhow, packaged as a Knowhow module. It provides two things:

1. **`knowhow acp`**: serves a Knowhow agent over stdio to ACP clients such as Zed.
2. **ACP agent runtimes** for `agents[].runtime`: `codex`, `gemini`, `claude-code-acp` and a generic `acp`. With these, Knowhow drives a vendor's own agent loop and acts as the harness: events, threads, cost, and the Knowhow MCP bridge.

Before this module existed, this code was part of `@tyvm/knowhow` core. Core now keeps only `ExternalCliAgent`, the `claude-code` runtime and a generic runtime registry (`registerExternalRuntime` in `@tyvm/knowhow/sdk`). This module plugs into that registry.

## Install / enable

```bash
knowhow modules install @tyvm/knowhow-module-acp          # project (.knowhow/)
knowhow modules install @tyvm/knowhow-module-acp --global # or ~/.knowhow/
```

It is opt-in (not a built-in module), so `knowhow modules setup` does not install it. Then list it in `modules`:

```jsonc
// .knowhow/knowhow.json (or ~/.knowhow/knowhow.json)
{
  "modules": ["@tyvm/knowhow-module-acp"]
}
```

The module's `register()` runs during the CLI's early module pass, before commands are parsed and before agents are built from config. It does two things:

- adds the `acp` command to the CLI. This is idempotent.
- registers the `acp`, `codex`, `gemini` and `claude-code-acp` runtimes in core's external-runtime registry. This is also idempotent.

When the module isn't loaded:

- `knowhow acp` prints an install/enable hint and exits with status 1.
- An agent with `runtime: "codex"` (or another ACP runtime) is skipped with a warning that names this module.

## `knowhow acp` (Zed and other ACP clients)

Zed `settings.json`:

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

- `--agent <name>`: a built-in agent (Developer, Patcher, Researcher, Setup) or a config agent. The default is `chat.defaultAgent`, falling back to `Patcher`.
- `--model <model>`, `--provider <provider>`: override the agent's model or provider.
- `KNOWHOW_ACP_TRACE=1` logs every JSON-RPC message to stderr.

Stdout carries only JSON-RPC, and all logs go to stderr. Core redirects stdout early for `acp`, before modules load. The process exits when stdin closes.

Supported methods: `initialize`, `authenticate` (a no-op), `session/new` (with the client's `mcpServers`), `session/prompt` (streams `session/update`), and `session/cancel`.

Quick check:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' | knowhow acp
```

## ACP runtimes

| runtime | command | install |
|---|---|---|
| `codex` | `codex-acp` | `npm i -g @agentclientprotocol/codex-acp`, then `codex login` |
| `gemini` | `gemini --acp` | `npm i -g @google/gemini-cli` |
| `claude-code-acp` | `claude-agent-acp` | `npm i -g @agentclientprotocol/claude-agent-acp` |
| `acp` | your `command` + `args` | – |

```jsonc
// knowhow.json -> agents[]
{ "name": "Codex", "runtime": "codex", "model": "gpt-5-codex" },
{ "name": "Gemini", "runtime": "gemini" },
{ "name": "ClaudeACP", "runtime": "claude-code-acp", "model": "haiku" },
{ "name": "MyAcp", "runtime": "acp", "command": "my-agent", "args": ["--acp"],
  "env": { "FOO": "1" }, "permissionMode": "allow", "mode": "auto", "authMethod": "chatgpt" }
```

[`packages/knowhow/docs/external-runtimes.md`](../knowhow/docs/external-runtimes.md) has more on behaviour, auth and env stripping.

## Programmatic use

```ts
import { AcpAgent, KnowhowAcpServer, JsonRpcPeer, registerAcpRuntimes } from "@tyvm/knowhow-module-acp";
```

## Layout

| File | Contents |
|---|---|
| `src/jsonRpc.ts` | ndjson JSON-RPC 2.0 peer (`JsonRpcPeer`) |
| `src/server.ts` | `KnowhowAcpServer` (Knowhow as an ACP agent) |
| `src/command.ts` | the `knowhow acp` command (`addAcpCommand`, `serveAcp`) |
| `src/AcpAgent.ts`, `src/acpMapping.ts` | `ExternalCliAgent` transport for ACP agents |
| `src/runtimes.ts` | presets and `registerAcpRuntimes()` |
| `src/index.ts` | the `KnowhowModule` default export |
